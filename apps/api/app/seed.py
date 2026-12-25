"""Idempotent demo seed: python -m app.seed

Creates the demo org/user (demo@benchforge.dev / benchforge-demo), a project,
3 benches, 2 firmware releases, a suite, one historical rollback run
(bench quarantined) and one passing run, plus a free subscription.
Safe to run repeatedly — existing rows are reused.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
import random
from datetime import datetime, timedelta, timezone

import yaml
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.db import SessionLocal
from app.engine import bundles
from app.engine.sla import DEFAULT_SLA
from app.security import hash_password
from app.utils import audit

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger("benchforge.seed")

DEMO_EMAIL = "demo@benchforge.dev"
DEMO_PASSWORD = "benchforge-demo"
ORG_SLUG = "benchforge-demo"

PLAN = {
    "name": "motor-controller-regression",
    "steps": [
        {"name": "boot-voltage-stable", "type": "assert", "metric": "voltage_v",
         "op": "between", "threshold": [3.1, 3.5], "duration_s": 5},
        {"name": "loop-latency-p99", "type": "assert", "metric": "loop_latency_ms",
         "op": "lt", "threshold": 50, "duration_s": 30},
        {"name": "bus-error-rate", "type": "assert", "metric": "bus_error_rate",
         "op": "lt", "threshold": 0.05, "duration_s": 30},
        {"name": "thermal-headroom", "type": "measure", "metric": "temp_c",
         "op": "lt", "threshold": 85, "duration_s": 10},
        {"name": "watchdog-kick", "type": "assert", "metric": "watchdog_age_ms",
         "op": "lt", "threshold": 500, "duration_s": 15},
    ],
    "sla": dict(DEFAULT_SLA),
}


def _frames(
    *, bench_id: str, run_id: str, start: datetime, seconds: int, fault: bool
) -> list[dict]:
    rng = random.Random(42 if fault else 7)
    frames = []
    base_ts = start.timestamp()
    for i in range(seconds * 5):  # 5Hz stored sample of the 20Hz stream
        t = i / 5.0
        degraded = fault and t > seconds * 0.55
        frames.append(
            {
                "ts": base_ts + t,
                "bench_id": bench_id,
                "run_id": run_id,
                "loop_latency_ms": round(
                    (95 + rng.uniform(0, 60)) if degraded else (8 + rng.uniform(0, 6)), 2
                ),
                "bus_error_rate": round(
                    rng.uniform(0.09, 0.18) if degraded else rng.uniform(0.0, 0.008), 4
                ),
                "temp_c": round(52 + 6 * math.sin(t / 20) + rng.uniform(-1, 1), 1),
                "current_a": round(1.15 + rng.uniform(-0.08, 0.08), 3),
                "watchdog_age_ms": round(
                    rng.uniform(620, 900) if degraded else rng.uniform(40, 120), 1
                ),
                "voltage_v": round(3.3 + rng.uniform(-0.04, 0.04), 3),
                "fault": "latency_spike" if degraded else None,
                "metrics": {"rpm": round(2950 + rng.uniform(-40, 40), 1)},
            }
        )
    return frames


async def _get_or_create(session: AsyncSession, model: type, defaults: dict, **where):
    result = await session.execute(
        select(model).where(*[getattr(model, k) == v for k, v in where.items()])
    )
    obj = result.scalar_one_or_none()
    if obj is not None:
        return obj, False
    obj = model(**where, **defaults)
    session.add(obj)
    await session.flush()
    return obj, True


async def seed(session: AsyncSession) -> dict:
    org, _ = await _get_or_create(
        session, models.Org, {"name": "BenchForge Demo", "plan": "free"}, slug=ORG_SLUG
    )
    user, user_created = await _get_or_create(
        session, models.User,
        {"name": "Demo Engineer", "password_hash": hash_password(DEMO_PASSWORD)},
        email=DEMO_EMAIL,
    )
    if not user_created:
        pass  # never reset an existing demo user's password silently
    await _get_or_create(
        session, models.Membership, {"role": "owner"}, org_id=org.id, user_id=user.id
    )
    await _get_or_create(
        session, models.Subscription,
        {"plan": "free", "status": "active"}, org_id=org.id,
    )
    project, _ = await _get_or_create(
        session, models.Project,
        {"name": "Motor Controller HIL",
         "description": "BLDC motor controller regression benches"},
        org_id=org.id, slug="motor-controller",
    )

    firmware_good, _ = await _get_or_create(
        session, models.FirmwareRelease,
        {
            "project_id": project.id, "slot": "A",
            "sha256": hashlib.sha256(b"benchforge-fw-v2.4.0").hexdigest(),
            "artifact_uri": "s3://benchforge-firmware/motor-controller/v2.4.0.bin",
            "notes": "Last known good release",
        },
        org_id=org.id, version="v2.4.0",
    )
    firmware_candidate, _ = await _get_or_create(
        session, models.FirmwareRelease,
        {
            "project_id": project.id, "slot": "B",
            "sha256": hashlib.sha256(b"benchforge-fw-v2.4.1-rc1").hexdigest(),
            "artifact_uri": "s3://benchforge-firmware/motor-controller/v2.4.1-rc1.bin",
            "notes": "Candidate: new FOC current loop tuning",
        },
        org_id=org.id, version="v2.4.1-rc1",
    )

    bench_specs = [
        ("HIL Bench 01", "online", "Lab A / Rack 1"),
        ("HIL Bench 02", "online", "Lab A / Rack 1"),
        ("HIL Bench 03", "quarantined", "Lab A / Rack 2"),
    ]
    benches: dict[str, models.Bench] = {}
    now = datetime.now(timezone.utc)
    for name, status, location in bench_specs:
        bench, created = await _get_or_create(
            session, models.Bench,
            {
                "project_id": project.id,
                "adapter_type": "virtual",
                "capabilities": {"adapter": "virtual", "channels": 8,
                                 "can": True, "uart": True},
                "location": location,
                "status": status,
                "last_heartbeat_at": now,
                "active_firmware_id": firmware_good.id,
                "last_known_good_firmware_id": firmware_good.id,
                "quarantine_reason": (
                    "auto-rollback after SLA breach on v2.4.1-rc1; awaiting release"
                    if status == "quarantined" else None
                ),
            },
            org_id=org.id, name=name,
        )
        benches[name] = bench

    suite, _ = await _get_or_create(
        session, models.TestSuite,
        {
            "project_id": project.id,
            "plan_yaml": yaml.safe_dump(PLAN, sort_keys=False),
            "plan_json": PLAN,
            "sla": dict(DEFAULT_SLA),
        },
        org_id=org.id, name="Regression Smoke",
    )
    await session.commit()

    # Historical runs only once.
    existing_runs = await session.execute(
        select(models.TestRun).where(
            models.TestRun.org_id == org.id, models.TestRun.trigger == "seed"
        )
    )
    if existing_runs.scalars().first() is not None:
        log.info("seed data already present for org %s; nothing to do", org.slug)
        return {"org_id": org.id, "org_slug": org.slug, "seeded": False}

    # --- historical rollback run on Bench 03 (candidate breached SLA) ---
    rollback_start = now - timedelta(days=1, hours=3)
    rollback_run = models.TestRun(
        org_id=org.id,
        bench_id=benches["HIL Bench 03"].id,
        firmware_id=firmware_candidate.id,
        suite_id=suite.id,
        trigger="seed",
        status="QUARANTINED",
        created_by=user.id,
        started_at=rollback_start,
        finished_at=rollback_start + timedelta(minutes=9),
        detail={"seed": True, "outcome": "rolled_back"},
    )
    session.add(rollback_run)
    await session.flush()
    timeline = [
        (None, "QUEUED", 0, {}),
        ("QUEUED", "PROVISIONING", 20, {}),
        ("PROVISIONING", "FLASHING_CANDIDATE", 70, {"slot": "B"}),
        ("FLASHING_CANDIDATE", "BASELINE_WARMUP", 150, {}),
        ("BASELINE_WARMUP", "EXECUTING_SUITE", 210, {}),
        ("EXECUTING_SUITE", "FAULT_DETECTED", 330,
         {"reason": "p99 loop latency 132.4ms exceeds 50.0ms; watchdog age 812ms "
                    "exceeds timeout 500ms",
          "breaches": [
              {"metric": "p99_loop_latency_ms", "observed": 132.4, "threshold": 50.0},
              {"metric": "watchdog_age_ms", "observed": 812.0, "threshold": 500.0},
          ]}),
        ("FAULT_DETECTED", "ROLLBACK_INITIATED", 335,
         {"reason": "auto-rollback to v2.4.0"}),
        ("ROLLBACK_INITIATED", "VERIFYING_KNOWN_GOOD", 420, {"slot": "A"}),
        ("VERIFYING_KNOWN_GOOD", "QUARANTINED", 540,
         {"reason": "known-good firmware verified; bench quarantined pending release"}),
    ]
    for from_state, to_state, offset_s, detail in timeline:
        session.add(
            models.RunTransition(
                org_id=org.id, run_id=rollback_run.id,
                from_state=from_state, to_state=to_state,
                at=rollback_start + timedelta(seconds=offset_s), detail=detail,
            )
        )
    step_results = [
        ("boot-voltage-stable", "passed", "voltage_v", "between", [3.1, 3.5], 3.29),
        ("loop-latency-p99", "failed", "loop_latency_ms", "lt", 50, 132.4),
        ("bus-error-rate", "failed", "bus_error_rate", "lt", 0.05, 0.121),
        ("thermal-headroom", "passed", "temp_c", "lt", 85, 57.8),
        ("watchdog-kick", "failed", "watchdog_age_ms", "lt", 500, 812.0),
    ]
    for index, (name, status, metric, op, threshold, measured) in enumerate(step_results):
        session.add(
            models.RunStep(
                org_id=org.id, run_id=rollback_run.id, sequence=index, name=name,
                type="assert", status=status, metric=metric, op=op,
                threshold=threshold, measured_value=measured,
            )
        )
    session.add(
        models.RollbackEvent(
            org_id=org.id, run_id=rollback_run.id, bench_id=benches["HIL Bench 03"].id,
            from_firmware_id=firmware_candidate.id,
            to_firmware_id=firmware_good.id,
            reason="SLA breach: p99 latency + watchdog timeout on v2.4.1-rc1",
            status="verified",
            detail={"verified_at": (rollback_start + timedelta(minutes=9)).isoformat()},
        )
    )
    frames = _frames(
        bench_id=benches["HIL Bench 03"].id, run_id=rollback_run.id,
        start=rollback_start + timedelta(minutes=3), seconds=120, fault=True,
    )
    session.add(
        models.TelemetryChunk(
            org_id=org.id, bench_id=benches["HIL Bench 03"].id, run_id=rollback_run.id,
            window_start=frames[0]["ts"], window_end=frames[-1]["ts"],
            frame_count=len(frames), frames=frames,
        )
    )
    session.add(
        models.UsageRecord(
            org_id=org.id, run_id=rollback_run.id, bench_id=benches["HIL Bench 03"].id,
            kind="runner_minutes", quantity=9.0, unit="minutes",
            period=rollback_start.strftime("%Y-%m"),
            detail={"final_status": "QUARANTINED"},
        )
    )

    # --- passing run on Bench 01 (known-good firmware) ---
    pass_start = now - timedelta(hours=5)
    passing_run = models.TestRun(
        org_id=org.id,
        bench_id=benches["HIL Bench 01"].id,
        firmware_id=firmware_good.id,
        suite_id=suite.id,
        trigger="seed",
        status="PASSED",
        created_by=user.id,
        started_at=pass_start,
        finished_at=pass_start + timedelta(minutes=7),
        detail={"seed": True, "outcome": "passed"},
    )
    session.add(passing_run)
    await session.flush()
    pass_timeline = [
        (None, "QUEUED", 0), ("QUEUED", "PROVISIONING", 15),
        ("PROVISIONING", "FLASHING_CANDIDATE", 60),
        ("FLASHING_CANDIDATE", "BASELINE_WARMUP", 130),
        ("BASELINE_WARMUP", "EXECUTING_SUITE", 190),
        ("EXECUTING_SUITE", "PASSED", 420),
    ]
    for from_state, to_state, offset_s in pass_timeline:
        session.add(
            models.RunTransition(
                org_id=org.id, run_id=passing_run.id,
                from_state=from_state, to_state=to_state,
                at=pass_start + timedelta(seconds=offset_s), detail={},
            )
        )
    for index, step in enumerate(PLAN["steps"]):
        session.add(
            models.RunStep(
                org_id=org.id, run_id=passing_run.id, sequence=index,
                name=step["name"], type=step["type"], status="passed",
                metric=step.get("metric"), op=step.get("op"),
                threshold=step.get("threshold"),
                measured_value={"voltage_v": 3.31, "loop_latency_ms": 13.8,
                                "bus_error_rate": 0.004, "temp_c": 55.2,
                                "watchdog_age_ms": 96.0}.get(step.get("metric")),
            )
        )
    frames = _frames(
        bench_id=benches["HIL Bench 01"].id, run_id=passing_run.id,
        start=pass_start + timedelta(minutes=3), seconds=120, fault=False,
    )
    session.add(
        models.TelemetryChunk(
            org_id=org.id, bench_id=benches["HIL Bench 01"].id, run_id=passing_run.id,
            window_start=frames[0]["ts"], window_end=frames[-1]["ts"],
            frame_count=len(frames), frames=frames,
        )
    )
    session.add(
        models.UsageRecord(
            org_id=org.id, run_id=passing_run.id, bench_id=benches["HIL Bench 01"].id,
            kind="runner_minutes", quantity=7.0, unit="minutes",
            period=pass_start.strftime("%Y-%m"),
            detail={"final_status": "PASSED"},
        )
    )
    await audit(
        session, org_id=org.id, actor="seed", actor_type="system",
        action="seed.completed", entity_type="org", entity_id=org.id,
        detail={"benches": list(benches), "runs": [rollback_run.id, passing_run.id]},
    )
    await session.commit()

    # Signed bundles for both historical runs.
    for run in (rollback_run, passing_run):
        await bundles.build_bundle(session, run, actor="seed", actor_type="system")

    summary = {
        "org_id": org.id,
        "org_slug": org.slug,
        "demo_user": DEMO_EMAIL,
        "project_id": project.id,
        "bench_ids": {name: b.id for name, b in benches.items()},
        "firmware_ids": {"v2.4.0": firmware_good.id, "v2.4.1-rc1": firmware_candidate.id},
        "suite_id": suite.id,
        "rollback_run_id": rollback_run.id,
        "passing_run_id": passing_run.id,
        "seeded": True,
    }
    log.info("seed complete: %s", json.dumps(summary))
    return summary


async def _main() -> None:
    async with SessionLocal() as session:
        summary = await seed(session)
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    asyncio.run(_main())
