"""Alert queueing (Slack delivery happens in the worker)."""

from __future__ import annotations

import logging
from typing import Any

from app.config import settings
from app.redis_bus import ALERTS_QUEUE, get_bus

log = logging.getLogger("benchforge.alerts")


async def queue_alert(
    *,
    org_id: str | None,
    kind: str,
    title: str,
    text: str,
    detail: dict[str, Any] | None = None,
) -> None:
    payload = {
        "kind": kind,
        "org_id": org_id,
        "title": title,
        "text": text,
        "detail": detail or {},
        "slack_webhook_url": settings.slack_webhook_url,
        "attempts": 0,
    }
    try:
        await get_bus().enqueue(ALERTS_QUEUE, payload)
    except Exception:
        # Alerting must never break the run lifecycle.
        log.exception("failed to enqueue alert %s", kind)
