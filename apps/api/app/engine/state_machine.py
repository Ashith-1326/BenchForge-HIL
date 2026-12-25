"""Explicit run state machine.

Every transition is persisted atomically: run row + run_transitions row +
audit log (+ rollback event / usage record where relevant) in one commit.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.engine.alerts import queue_alert
from app.redis_bus import JOBS_QUEUE, bench_state_channel, get_bus
from app.utils import audit, run_dict

log = logging.getLogger("benchforge.state_machine")

QUEUED = "QUEUED"
PROVISIONING = "PROVISIONING"
FLASHING_CANDIDATE = "FLASHING_CANDIDATE"
BASELINE_WARMUP = "BASELINE_WARMUP"
EXECUTING_SUITE = "EXECUTING_SUITE"
FAULT_DETECTED = "FAULT_DETECTED"
ROLLBACK_INITIATED = "ROLLBACK_INITIATED"
VERIFYING_KNOWN_GOOD = "VERIFYING_KNOWN_GOOD"
QUARANTINED = "QUARANTINED"
PASSED = "PASSED"
ROLLBACK_FAILED = "ROLLBACK_FAILED"
CANCELLED = "CANCELLED"

ALL_STATES = (
    QUEUED,
    PROVISIONING,
    FLASHING_CANDIDATE,
    BASELINE_WARMUP,
    EXECUTING_SUITE,
    FAULT_DETECTED,
    ROLLBACK_INITIATED,
    VERIFYING_KNOWN_GOOD,
    QUARANTINED,
    PASSED,
    ROLLBACK_FAILED,
    CANCELLED,
)

ALLOWED_TRANSITIONS: dict[str, frozenset[str]] = {
    QUEUED: frozenset({PROVISIONING, CANCELLED}),
    PROVISIONING: frozenset({FLASHING_CANDIDATE, FAULT_DETECTED, CANCELLED}),
    FLASHING_CANDIDATE: frozenset({BASELINE_WARMUP, FAULT_DETECTED, CANCELLED}),
    BASELINE_WARMUP: frozenset({EXECUTING_SUITE, FAULT_DETECTED, CANCELLED}),
    EXECUTING_SUITE: frozenset({PASSED, FAULT_DETECTED, CANCELLED}),
    FAULT_DETECTED: frozenset({ROLLBACK_INITIATED, QUARANTINED}),
    ROLLBACK_INITIATED: frozenset({VERIFYING_KNOWN_GOOD, ROLLBACK_FAILED, QUARANTINED}),
    VERIFYING_KNOWN_GOOD: frozenset({QUARANTINED, ROLLBACK_FAILED}),
    ROLLBACK_FAILED: frozenset({QUARANTINED}),
    QUARANTINED: frozenset(),
    PASSED: frozenset(),
    CANCELLED: frozenset(),
}

TERMINAL_STATES = frozenset({QUARANTINED, PASSED, CANCELLED})
ACTIVE_STATES = frozenset(
    {PROVISIONING, FLASHING_CANDIDATE, BASELINE_WARMUP, EXECUTING_SUITE}
)


class InvalidTransitionError(ValueError):
    def __init__(self, from_state: str, to_state: str) -> None:
        super().__init__(f"invalid run transition {from_state} -> {to_state}")
        self.from_state = from_state
        self.to_state = to_state


def _aware(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


async def _meter_usage(session: AsyncSession, run: models.TestRun, now: datetime) -> None:
    existing = await session.execute(
        select(models.UsageRecord).where(
            models.UsageRecord.run_id == run.id,
            models.UsageRecord.kind == "runner_minutes",
        )
    )
    if existing.scalar_one_or_none() is not None:
        return
    started = _aware(run.started_at) or _aware(run.created_at) or now
    minutes = max(0.0, (now - started).total_seconds() / 60.0)
    session.add(
        models.UsageRecord(
            org_id=run.org_id,
            run_id=run.id,
            bench_id=run.bench_id,
            kind="runner_minutes",
            quantity=round(minutes, 4),
            unit="minutes",
            period=now.strftime("%Y-%m"),
            detail={"final_status": run.status},
        )
    )


async def transition(
    session: AsyncSession,
    run: models.TestRun,
    to_state: str,
    *,
    actor: str = "system",
    actor_type: str = "system",
    detail: dict | None = None,
    commit: bool = True,
) -> models.RunTransition:
    """Validate + persist a transition with its side effects, atomically."""
    if to_state not in ALL_STATES:
        raise InvalidTransitionError(run.status, to_state)
    if to_state == run.status:
        # Idempotent replay: claim already moved QUEUED->PROVISIONING and the
        # agent re-sends PROVISIONING; retries must not 409. Return the
        # existing transition record without side effects.
        from sqlalchemy import select as _select
        existing = (await session.execute(
            _select(models.RunTransition)
            .where(models.RunTransition.run_id == run.id,
                   models.RunTransition.to_state == to_state)
            .order_by(models.RunTransition.at.desc()).limit(1)
        )).scalar_one_or_none()
        if existing is not None:
            return existing
        record = models.RunTransition(
            org_id=run.org_id, run_id=run.id, from_state=run.status,
            to_state=to_state, at=datetime.now(timezone.utc),
            detail={"idempotent_replay": True})
        session.add(record)
        if commit:
            await session.commit()
        return record
    if to_state not in ALLOWED_TRANSITIONS.get(run.status, frozenset()):
        raise InvalidTransitionError(run.status, to_state)

    detail = detail or {}
    now = datetime.now(timezone.utc)
    from_state = run.status
    run.status = to_state
    if to_state == PROVISIONING and run.started_at is None:
        run.started_at = now
    if to_state in TERMINAL_STATES or to_state == ROLLBACK_FAILED:
        run.finished_at = now
    merged_detail = dict(run.detail or {})
    if detail:
        merged_detail["last_transition_detail"] = detail
    run.detail = merged_detail

    record = models.RunTransition(
        org_id=run.org_id,
        run_id=run.id,
        from_state=from_state,
        to_state=to_state,
        at=now,
        detail=detail,
    )
    session.add(record)
    await audit(
        session,
        org_id=run.org_id,
        actor=actor,
        actor_type=actor_type,
        action="run.transition",
        entity_type="run",
        entity_id=run.id,
        detail={"from_state": from_state, "to_state": to_state, **detail},
    )

    bench_result = await session.execute(
        select(models.Bench).where(models.Bench.id == run.bench_id)
    )
    bench = bench_result.scalar_one_or_none()

    if to_state == ROLLBACK_INITIATED:
        existing = await session.execute(
            select(models.RollbackEvent).where(
                models.RollbackEvent.run_id == run.id,
                models.RollbackEvent.status == "initiated",
            )
        )
        if existing.scalar_one_or_none() is None:
            session.add(
                models.RollbackEvent(
                    org_id=run.org_id,
                    run_id=run.id,
                    bench_id=run.bench_id,
                    from_firmware_id=run.firmware_id,
                    to_firmware_id=bench.last_known_good_firmware_id if bench else None,
                    reason=str(detail.get("reason") or "SLA breach / fault detected"),
                    status="initiated",
                    detail=detail,
                )
            )

    if bench is not None:
        if to_state in ACTIVE_STATES or to_state in (
            FAULT_DETECTED,
            ROLLBACK_INITIATED,
            VERIFYING_KNOWN_GOOD,
        ):
            if bench.status != "quarantined":
                bench.status = "busy"
        elif to_state == PASSED:
            bench.status = "online"
            bench.active_firmware_id = run.firmware_id
            bench.last_known_good_firmware_id = run.firmware_id
            bench.quarantine_reason = None
        elif to_state == QUARANTINED:
            bench.status = "quarantined"
            bench.quarantine_reason = str(
                detail.get("reason") or bench.quarantine_reason or "run quarantined after fault"
            )
            if bench.last_known_good_firmware_id:
                bench.active_firmware_id = bench.last_known_good_firmware_id
        elif to_state == ROLLBACK_FAILED:
            bench.status = "quarantined"
            bench.quarantine_reason = str(detail.get("reason") or "rollback failed")
        elif to_state == CANCELLED:
            if bench.status == "busy":
                bench.status = "online"

    if to_state in (QUARANTINED, ROLLBACK_FAILED):
        events = await session.execute(
            select(models.RollbackEvent).where(models.RollbackEvent.run_id == run.id)
        )
        for event in events.scalars().all():
            if event.status == "initiated":
                event.status = "verified" if to_state == QUARANTINED else "failed"

    if to_state in TERMINAL_STATES:
        await _meter_usage(session, run, now)

    if commit:
        await session.commit()
        await session.refresh(run)
        await session.refresh(record)

    # Fan out after commit so subscribers never see uncommitted state.
    try:
        await get_bus().publish(
            bench_state_channel(run.bench_id),
            {
                "type": "state",
                "bench_id": run.bench_id,
                "run_id": run.id,
                "from_state": from_state,
                "to_state": to_state,
                "run": run_dict(run),
                "detail": detail,
            },
        )
    except Exception:
        log.exception("failed to publish run state for %s", run.id)

    if to_state in (FAULT_DETECTED, QUARANTINED, ROLLBACK_FAILED):
        await queue_alert(
            org_id=run.org_id,
            kind=f"run.{to_state.lower()}",
            title=f"BenchForge run {to_state}",
            text=(
                f"Run {run.id} on bench {run.bench_id} moved "
                f"{from_state} -> {to_state}. {detail.get('reason', '')}".strip()
            ),
            detail={"run_id": run.id, "bench_id": run.bench_id, **detail},
        )
    if to_state in TERMINAL_STATES:
        try:
            await get_bus().enqueue(
                JOBS_QUEUE, {"kind": "bundle_generate", "run_id": run.id, "org_id": run.org_id}
            )
        except Exception:
            log.exception("failed to enqueue bundle job for run %s", run.id)

    return record


async def resume_scan(session: AsyncSession) -> dict[str, int]:
    """Startup recovery for runs interrupted mid-rollback.

    ROLLBACK_INITIATED -> VERIFYING_KNOWN_GOOD (agent re-verifies known-good).
    VERIFYING_KNOWN_GOOD with a stale bench heartbeat -> QUARANTINED (fail safe);
    otherwise left for the agent to finish verification.
    """
    summary = {"resumed": 0, "quarantined": 0, "awaiting_agent": 0}
    result = await session.execute(
        select(models.TestRun).where(
            models.TestRun.status.in_([ROLLBACK_INITIATED, VERIFYING_KNOWN_GOOD])
        )
    )
    runs = result.scalars().all()
    now = datetime.now(timezone.utc)
    for run in runs:
        if run.status == ROLLBACK_INITIATED:
            await transition(
                session,
                run,
                VERIFYING_KNOWN_GOOD,
                actor="system",
                detail={"reason": "resume scan after restart", "resumed": True},
            )
            summary["resumed"] += 1
            continue
        bench_result = await session.execute(
            select(models.Bench).where(models.Bench.id == run.bench_id)
        )
        bench = bench_result.scalar_one_or_none()
        heartbeat = _aware(bench.last_heartbeat_at) if bench else None
        stale = heartbeat is None or heartbeat < now - timedelta(minutes=5)
        if stale:
            await transition(
                session,
                run,
                QUARANTINED,
                actor="system",
                detail={
                    "reason": "resume scan: bench heartbeat stale during known-good verification",
                    "resumed": True,
                },
            )
            summary["quarantined"] += 1
        else:
            await audit(
                session,
                org_id=run.org_id,
                actor="system",
                actor_type="system",
                action="run.resume_awaiting_agent",
                entity_type="run",
                entity_id=run.id,
                detail={"state": run.status},
            )
            await session.commit()
            summary["awaiting_agent"] += 1
    if runs:
        log.info("resume scan: %s", summary)
    return summary
