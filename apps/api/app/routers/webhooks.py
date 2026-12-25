"""Inbound webhooks: Stripe (idempotent), GitHub, GitLab."""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
from datetime import datetime, timezone
from typing import Any

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.config import settings
from app.db import get_session
from app.routers.runs import create_run_record
from app.utils import audit

log = logging.getLogger("benchforge.webhooks")
router = APIRouter(prefix="/webhooks", tags=["webhooks"])


# ------------------------------------------------------------------- stripe
async def _apply_stripe_event(session: AsyncSession, event: dict) -> str | None:
    """Returns org_id the event was attributed to, if any."""
    event_type = event.get("type", "")
    obj = (event.get("data") or {}).get("object") or {}
    metadata = obj.get("metadata") or {}
    org: models.Org | None = None
    if metadata.get("org_id"):
        result = await session.execute(
            select(models.Org).where(models.Org.id == metadata["org_id"])
        )
        org = result.scalar_one_or_none()
    customer_id = obj.get("customer")
    if org is None and customer_id:
        result = await session.execute(
            select(models.Org).where(models.Org.stripe_customer_id == customer_id)
        )
        org = result.scalar_one_or_none()
    if org is None:
        log.warning("stripe event %s could not be attributed to an org", event.get("id"))
        return None

    sub_result = await session.execute(
        select(models.Subscription).where(models.Subscription.org_id == org.id)
    )
    sub = sub_result.scalar_one_or_none()
    if sub is None:
        sub = models.Subscription(org_id=org.id)
        session.add(sub)

    if event_type == "checkout.session.completed":
        sub.plan = metadata.get("plan", "pro")
        sub.status = "active"
        sub.stripe_customer_id = customer_id or sub.stripe_customer_id
        sub.stripe_subscription_id = obj.get("subscription") or sub.stripe_subscription_id
        org.plan = sub.plan
        org.stripe_customer_id = sub.stripe_customer_id
    elif event_type in ("customer.subscription.created", "customer.subscription.updated"):
        sub.status = obj.get("status", sub.status)
        sub.stripe_subscription_id = obj.get("id") or sub.stripe_subscription_id
        sub.stripe_customer_id = customer_id or sub.stripe_customer_id
        if metadata.get("plan"):
            sub.plan = metadata["plan"]
            org.plan = sub.plan
        period_end = obj.get("current_period_end")
        if isinstance(period_end, (int, float)):
            sub.current_period_end = datetime.fromtimestamp(period_end, tz=timezone.utc)
    elif event_type == "customer.subscription.deleted":
        sub.status = "cancelled"
        sub.plan = "free"
        org.plan = "free"
    elif event_type == "invoice.payment_failed":
        sub.status = "past_due"
    elif event_type == "invoice.payment_succeeded":
        if sub.status == "past_due":
            sub.status = "active"
    await audit(
        session, org_id=org.id, actor="stripe", actor_type="webhook",
        action=f"billing.{event_type}", entity_type="org", entity_id=org.id,
        detail={"event_id": event.get("id")},
    )
    return org.id


@router.post("/stripe")
async def stripe_webhook(request: Request, session: AsyncSession = Depends(get_session)):
    payload = await request.body()
    if settings.stripe_webhook_secret:
        import stripe

        signature = request.headers.get("stripe-signature", "")
        try:
            event_obj = stripe.Webhook.construct_event(
                payload, signature, settings.stripe_webhook_secret
            )
            event = event_obj.to_dict() if hasattr(event_obj, "to_dict") else dict(event_obj)
        except Exception:
            raise HTTPException(status_code=400, detail="invalid stripe signature") from None
    else:
        try:
            event = json.loads(payload or b"{}")
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid JSON payload") from None

    event_id = str(event.get("id") or "")
    if not event_id:
        raise HTTPException(status_code=400, detail="stripe event missing id")
    existing = await session.execute(
        select(models.StripeEvent).where(models.StripeEvent.id == event_id)
    )
    if existing.scalar_one_or_none() is not None:
        return {"received": True, "duplicate": True}

    org_id = await _apply_stripe_event(session, event)
    session.add(
        models.StripeEvent(
            id=event_id,
            org_id=org_id,
            type=str(event.get("type", "")),
            payload=event,
            processed_at=datetime.now(timezone.utc),
        )
    )
    await session.commit()
    return {"received": True, "duplicate": False}


# ------------------------------------------------------------- github/gitlab
def _mapping_from_payload(payload: dict) -> dict[str, Any]:
    """Explicit BenchForge mapping: payload.benchforge{...} or top-level fields."""
    mapping = dict(payload.get("benchforge") or {})
    for key in ("project_slug", "bench_name", "suite_name", "firmware_version", "org_slug"):
        if key not in mapping and payload.get(key):
            mapping[key] = payload[key]
    return mapping


async def _trigger_mapped_run(
    session: AsyncSession, *, source: str, payload: dict
) -> dict[str, Any] | None:
    """Create a run iff the payload names a project + bench that resolve
    unambiguously. Returns run info or None (caller audits + 202)."""
    mapping = _mapping_from_payload(payload)
    project_slug = mapping.get("project_slug") or mapping.get("project")
    bench_name = mapping.get("bench_name") or mapping.get("bench")
    if not project_slug or not bench_name:
        return None

    project_query = select(models.Project).where(models.Project.slug == project_slug)
    if mapping.get("org_slug"):
        project_query = project_query.join(
            models.Org, models.Org.id == models.Project.org_id
        ).where(models.Org.slug == mapping["org_slug"])
    projects = (await session.execute(project_query)).scalars().all()
    if len(projects) != 1:
        return None
    project = projects[0]

    bench_result = await session.execute(
        select(models.Bench).where(
            models.Bench.org_id == project.org_id,
            models.Bench.name == bench_name,
        )
    )
    bench = bench_result.scalar_one_or_none()
    if bench is None or bench.status == "quarantined":
        return None

    firmware_query = (
        select(models.FirmwareRelease)
        .where(
            models.FirmwareRelease.org_id == project.org_id,
            models.FirmwareRelease.project_id == project.id,
        )
        .order_by(models.FirmwareRelease.created_at.desc())
    )
    if mapping.get("firmware_version"):
        firmware_query = firmware_query.where(
            models.FirmwareRelease.version == mapping["firmware_version"]
        )
    firmware = (await session.execute(firmware_query)).scalars().first()

    suite_query = (
        select(models.TestSuite)
        .where(
            models.TestSuite.org_id == project.org_id,
            models.TestSuite.project_id == project.id,
        )
        .order_by(models.TestSuite.created_at.desc())
    )
    if mapping.get("suite_name"):
        suite_query = suite_query.where(models.TestSuite.name == mapping["suite_name"])
    suite = (await session.execute(suite_query)).scalars().first()
    if firmware is None or suite is None:
        return None

    run = await create_run_record(
        session,
        org_id=project.org_id,
        bench_id=bench.id,
        firmware_id=firmware.id,
        suite_id=suite.id,
        trigger=source,
        actor=source,
        actor_type="webhook",
    )
    return {"run_id": run.id, "org_id": project.org_id, "bench_id": bench.id}


async def _post_github_check_run(payload: dict, run_info: dict) -> None:
    repo = (payload.get("repository") or {}).get("full_name")
    head_sha = payload.get("after") or (payload.get("head_commit") or {}).get("id")
    if not settings.github_token or not repo or not head_sha:
        return
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            response = await client.post(
                f"https://api.github.com/repos/{repo}/check-runs",
                headers={
                    "Authorization": f"Bearer {settings.github_token}",
                    "Accept": "application/vnd.github+json",
                },
                json={
                    "name": "BenchForge HIL",
                    "head_sha": head_sha,
                    "status": "queued",
                    "external_id": run_info["run_id"],
                    "output": {
                        "title": "HIL regression queued",
                        "summary": f"BenchForge run {run_info['run_id']} queued on bench "
                        f"{run_info['bench_id']}.",
                    },
                },
            )
            if response.status_code >= 300:
                log.warning("github check-run create failed: %s %s",
                            response.status_code, response.text[:300])
    except httpx.HTTPError:
        log.exception("github check-run create failed")


@router.post("/github")
async def github_webhook(request: Request, session: AsyncSession = Depends(get_session)):
    payload_bytes = await request.body()
    if settings.github_webhook_secret:
        signature = request.headers.get("x-hub-signature-256", "")
        expected = "sha256=" + hmac.new(
            settings.github_webhook_secret.encode(), payload_bytes, hashlib.sha256
        ).hexdigest()
        if not hmac.compare_digest(signature, expected):
            raise HTTPException(status_code=401, detail="invalid github signature")
    try:
        payload = json.loads(payload_bytes or b"{}")
    except ValueError:
        raise HTTPException(status_code=400, detail="invalid JSON payload") from None

    event_name = request.headers.get("x-github-event", "push")
    run_info = await _trigger_mapped_run(session, source="github", payload=payload)
    if run_info is None:
        await audit(
            session, org_id=None, actor="github", actor_type="webhook",
            action="webhook.github.received", entity_type="webhook",
            detail={"event": event_name,
                    "repository": (payload.get("repository") or {}).get("full_name"),
                    "mapped": False},
        )
        await session.commit()
        return JSONResponse(
            status_code=202,
            content={"received": True, "run_created": False,
                     "detail": "no benchforge project/bench mapping in payload"},
        )
    await _post_github_check_run(payload, run_info)
    return JSONResponse(
        status_code=202,
        content={"received": True, "run_created": True, **run_info},
    )


@router.post("/gitlab")
async def gitlab_webhook(request: Request, session: AsyncSession = Depends(get_session)):
    if settings.gitlab_webhook_secret:
        token = request.headers.get("x-gitlab-token", "")
        if not hmac.compare_digest(token, settings.gitlab_webhook_secret):
            raise HTTPException(status_code=401, detail="invalid gitlab token")
    payload_bytes = await request.body()
    try:
        payload = json.loads(payload_bytes or b"{}")
    except ValueError:
        raise HTTPException(status_code=400, detail="invalid JSON payload") from None

    run_info = await _trigger_mapped_run(session, source="gitlab", payload=payload)
    if run_info is None:
        await audit(
            session, org_id=None, actor="gitlab", actor_type="webhook",
            action="webhook.gitlab.received", entity_type="webhook",
            detail={"object_kind": payload.get("object_kind"),
                    "project": (payload.get("project") or {}).get("path_with_namespace"),
                    "mapped": False},
        )
        await session.commit()
        return JSONResponse(
            status_code=202,
            content={"received": True, "run_created": False,
                     "detail": "no benchforge project/bench mapping in payload"},
        )
    return JSONResponse(
        status_code=202,
        content={"received": True, "run_created": True, **run_info},
    )
