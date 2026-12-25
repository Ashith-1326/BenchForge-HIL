"""Background worker: python -m app.worker

Consumes the alerts queue (Slack delivery) and jobs queue (bundle
generation, usage rollup). Same env as the API. With REDIS_URL=memory://
the queues are per-process, so run a real Redis when API and worker are
separate processes.
"""

from __future__ import annotations

import asyncio
import logging
import signal
import time
from datetime import datetime, timezone

import httpx
from sqlalchemy import func, select

from app import models
from app.db import SessionLocal
from app.engine import bundles
from app.redis_bus import ALERTS_QUEUE, JOBS_QUEUE, get_bus

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger("benchforge.worker")

ROLLUP_INTERVAL_S = 300
MAX_ALERT_ATTEMPTS = 3


async def handle_alert(payload: dict) -> None:
    webhook_url = payload.get("slack_webhook_url") or ""
    title = payload.get("title", "BenchForge alert")
    text = payload.get("text", "")
    if not webhook_url:
        log.info("alert (no SLACK_WEBHOOK_URL configured): %s — %s", title, text)
        return
    async with httpx.AsyncClient(timeout=10) as client:
        response = await client.post(
            webhook_url, json={"text": f"*{title}*\n{text}"}
        )
        response.raise_for_status()
    log.info("alert delivered to Slack: %s", title)


async def handle_bundle_job(payload: dict) -> None:
    run_id = payload.get("run_id")
    if not run_id:
        log.warning("bundle job without run_id: %s", payload)
        return
    async with SessionLocal() as session:
        result = await session.execute(
            select(models.TestRun).where(models.TestRun.id == run_id)
        )
        run = result.scalar_one_or_none()
        if run is None:
            log.warning("bundle job for missing run %s", run_id)
            return
        await bundles.build_bundle(session, run, actor="worker", actor_type="system")
    log.info("bundle generated for run %s", run_id)


async def handle_usage_rollup(payload: dict) -> None:
    """Aggregate runner minutes per org for the period into a rollup record."""
    period = payload.get("period") or datetime.now(timezone.utc).strftime("%Y-%m")
    org_filter = payload.get("org_id")
    async with SessionLocal() as session:
        query = (
            select(
                models.UsageRecord.org_id,
                func.sum(models.UsageRecord.quantity),
                func.count(models.UsageRecord.id),
            )
            .where(
                models.UsageRecord.kind == "runner_minutes",
                models.UsageRecord.period == period,
            )
            .group_by(models.UsageRecord.org_id)
        )
        if org_filter:
            query = query.where(models.UsageRecord.org_id == org_filter)
        rows = (await session.execute(query)).all()
        for org_id, total, count in rows:
            existing_result = await session.execute(
                select(models.UsageRecord).where(
                    models.UsageRecord.org_id == org_id,
                    models.UsageRecord.kind == "usage_rollup",
                    models.UsageRecord.period == period,
                )
            )
            rollup = existing_result.scalar_one_or_none()
            if rollup is None:
                rollup = models.UsageRecord(
                    org_id=org_id, kind="usage_rollup", unit="minutes", period=period
                )
                session.add(rollup)
            rollup.quantity = round(float(total or 0.0), 4)
            rollup.detail = {
                "runner_minutes": round(float(total or 0.0), 4),
                "records": int(count or 0),
                "rolled_up_at": datetime.now(timezone.utc).isoformat(),
            }
        await session.commit()
    log.info("usage rollup complete for %s (%d orgs)", period, len(rows))


async def handle_job(payload: dict) -> None:
    kind = payload.get("kind")
    if kind == "bundle_generate":
        await handle_bundle_job(payload)
    elif kind == "usage_rollup":
        await handle_usage_rollup(payload)
    else:
        log.warning("unknown job kind: %s", payload)


async def run_worker(stop: asyncio.Event | None = None) -> None:
    bus = get_bus()
    stop = stop or asyncio.Event()
    last_rollup = 0.0
    log.info("worker started (alerts + jobs queues)")
    while not stop.is_set():
        try:
            alert = await bus.dequeue(ALERTS_QUEUE, timeout=1.0)
            if isinstance(alert, dict):
                try:
                    await handle_alert(alert)
                except Exception:
                    attempts = int(alert.get("attempts", 0)) + 1
                    log.exception("alert delivery failed (attempt %d)", attempts)
                    if attempts < MAX_ALERT_ATTEMPTS:
                        alert["attempts"] = attempts
                        await bus.enqueue(ALERTS_QUEUE, alert)
            job = await bus.dequeue(JOBS_QUEUE, timeout=0.2)
            if isinstance(job, dict):
                try:
                    await handle_job(job)
                except Exception:
                    log.exception("job failed: %s", job)
            if time.monotonic() - last_rollup >= ROLLUP_INTERVAL_S:
                last_rollup = time.monotonic()
                await handle_usage_rollup({})
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("worker loop error; backing off")
            await asyncio.sleep(2)
    log.info("worker stopped")


def main() -> None:
    stop = asyncio.Event()
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop.set)
        except NotImplementedError:
            log.debug("signal handlers unsupported on this platform")
    try:
        loop.run_until_complete(run_worker(stop))
    finally:
        loop.close()


if __name__ == "__main__":
    main()
