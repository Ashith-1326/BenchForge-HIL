"""Run lifecycle orchestration: breach handling, rollback flow, telemetry ingest."""

from __future__ import annotations

import logging
import time
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.engine import sla as sla_engine
from app.engine import state_machine as sm
from app.engine.alerts import queue_alert
from app.redis_bus import bench_commands_channel, bench_telemetry_channel, get_bus
from app.utils import audit

log = logging.getLogger("benchforge.orchestrator")


async def handle_breach(
    session: AsyncSession,
    run: models.TestRun,
    breaches: list[dict[str, Any]],
    *,
    actor: str = "system",
    actor_type: str = "system",
    source: str = "telemetry",
) -> bool:
    """FAULT_DETECTED -> ROLLBACK_INITIATED, then hand rollback to the agent.

    The agent flashes last-known-good, transitions VERIFYING_KNOWN_GOOD, and
    verification completes via complete_rollback_verification() -> QUARANTINED.
    Returns True if the fault flow was triggered.
    """
    if not breaches or run.status not in sm.ACTIVE_STATES:
        return False
    reason = "; ".join(b.get("detail", b.get("metric", "breach")) for b in breaches)
    detail = {"reason": reason, "breaches": breaches, "source": source}
    await sm.transition(
        session, run, sm.FAULT_DETECTED, actor=actor, actor_type=actor_type, detail=detail
    )
    await sm.transition(
        session, run, sm.ROLLBACK_INITIATED, actor=actor, actor_type=actor_type, detail=detail
    )

    bench_result = await session.execute(
        select(models.Bench).where(models.Bench.id == run.bench_id)
    )
    bench = bench_result.scalar_one_or_none()
    try:
        await get_bus().publish(
            bench_commands_channel(run.bench_id),
            {
                "type": "rollback",
                "run_id": run.id,
                "bench_id": run.bench_id,
                "firmware_id": bench.last_known_good_firmware_id if bench else None,
                "reason": reason,
                "breaches": breaches,
            },
        )
    except Exception:
        log.exception("failed to publish rollback command for run %s", run.id)
    await queue_alert(
        org_id=run.org_id,
        kind="run.rollback_initiated",
        title="BenchForge auto-rollback initiated",
        text=f"Run {run.id} breached SLA ({reason}); rolling back bench {run.bench_id} "
        "to last known good.",
        detail={"run_id": run.id, "bench_id": run.bench_id, "breaches": breaches},
    )
    return True


async def complete_rollback_verification(
    session: AsyncSession,
    run: models.TestRun,
    *,
    verified: bool,
    actor: str = "system",
    actor_type: str = "system",
    detail: dict | None = None,
) -> models.TestRun:
    """VERIFYING_KNOWN_GOOD -> QUARANTINED (verified) or ROLLBACK_FAILED."""
    detail = dict(detail or {})
    detail.setdefault(
        "reason",
        "known-good firmware verified; bench quarantined pending release"
        if verified
        else "known-good verification failed",
    )
    target = sm.QUARANTINED if verified else sm.ROLLBACK_FAILED
    await sm.transition(session, run, target, actor=actor, actor_type=actor_type, detail=detail)
    return run


async def persist_telemetry(
    session: AsyncSession,
    *,
    org_id: str,
    bench_id: str,
    run_id: str | None,
    frames: list[dict[str, Any]],
) -> models.TelemetryChunk | None:
    if not frames:
        return None
    timestamps = [float(f["ts"]) for f in frames if isinstance(f.get("ts"), (int, float))]
    now = time.time()
    chunk = models.TelemetryChunk(
        org_id=org_id,
        bench_id=bench_id,
        run_id=run_id,
        window_start=min(timestamps) if timestamps else now,
        window_end=max(timestamps) if timestamps else now,
        frame_count=len(frames),
        frames=frames,
    )
    session.add(chunk)
    await session.commit()
    await session.refresh(chunk)
    return chunk


async def publish_telemetry(bench_id: str, frames: list[dict[str, Any]]) -> None:
    if not frames:
        return
    latest = frames[-1]
    try:
        await get_bus().publish(
            bench_telemetry_channel(bench_id),
            {
                "type": "telemetry",
                "bench_id": bench_id,
                "run_id": latest.get("run_id"),
                "frame": latest,
                "frames": frames,
                **{k: latest.get(k) for k in (
                    "ts", "loop_latency_ms", "bus_error_rate", "temp_c",
                    "current_a", "watchdog_age_ms", "voltage_v", "fault",
                )},
            },
        )
    except Exception:
        log.exception("failed to publish telemetry for bench %s", bench_id)


async def ingest_telemetry(
    session: AsyncSession,
    *,
    org_id: str,
    bench_id: str,
    frames: list[dict[str, Any]],
    actor: str = "system",
    actor_type: str = "agent",
) -> dict[str, Any]:
    """Persist chunk, publish, SLA-check against the active run, fault on breach."""
    run_id = next((f.get("run_id") for f in frames if f.get("run_id")), None)
    run: models.TestRun | None = None
    if run_id:
        result = await session.execute(
            select(models.TestRun).where(
                models.TestRun.id == run_id, models.TestRun.org_id == org_id
            )
        )
        run = result.scalar_one_or_none()
    if run is None:
        # Fall back to the bench's currently active run.
        result = await session.execute(
            select(models.TestRun)
            .where(
                models.TestRun.bench_id == bench_id,
                models.TestRun.org_id == org_id,
                models.TestRun.status.in_(list(sm.ACTIVE_STATES)),
            )
            .order_by(models.TestRun.created_at.desc())
        )
        run = result.scalars().first()
        if run is not None:
            run_id = run.id

    chunk = await persist_telemetry(
        session, org_id=org_id, bench_id=bench_id, run_id=run_id, frames=frames
    )
    await publish_telemetry(bench_id, frames)

    breaches: list[dict[str, Any]] = []
    fault_triggered = False
    if run is not None and run.status in sm.ACTIVE_STATES:
        suite_result = await session.execute(
            select(models.TestSuite).where(models.TestSuite.id == run.suite_id)
        )
        suite = suite_result.scalar_one_or_none()
        steps_result = await session.execute(
            select(models.RunStep).where(
                models.RunStep.run_id == run.id, models.RunStep.status == "failed"
            )
        )
        failed_steps = len(steps_result.scalars().all())
        breaches = sla_engine.evaluate(
            frames, suite.sla if suite else None, assertion_failures=failed_steps
        )
        if breaches:
            fault_triggered = await handle_breach(
                session, run, breaches, actor=actor, actor_type=actor_type
            )
    return {
        "accepted": len(frames),
        "chunk_id": chunk.id if chunk else None,
        "run_id": run_id,
        "breaches": breaches,
        "fault_triggered": fault_triggered,
        "run_status": run.status if run else None,
    }


async def queue_fault_injection(
    session: AsyncSession,
    bench: models.Bench,
    fault: str,
    *,
    actor: str,
    actor_type: str,
) -> dict[str, Any]:
    command = {
        "type": "fault_injection",
        "bench_id": bench.id,
        "fault": fault,
        "at": time.time(),
    }
    subscribers = await get_bus().publish(bench_commands_channel(bench.id), command)
    await audit(
        session,
        org_id=bench.org_id,
        actor=actor,
        actor_type=actor_type,
        action="bench.fault_injection",
        entity_type="bench",
        entity_id=bench.id,
        detail={"fault": fault, "subscribers": subscribers},
    )
    await session.commit()
    return {"bench_id": bench.id, "fault": fault, "published": True, "subscribers": subscribers}
