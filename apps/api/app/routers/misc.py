"""Audit log, usage, billing (Stripe), API keys."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.config import settings
from app.db import get_session
from app.deps import AuthContext, get_auth, get_scoped_or_404, require_role
from app.schemas import ApiKeyIn, CheckoutIn, PortalIn
from app.security import new_api_key
from app.utils import audit, audit_dict, iso

audit_router = APIRouter(prefix="/audit", tags=["audit"])
usage_router = APIRouter(prefix="/usage", tags=["usage"])
billing_router = APIRouter(prefix="/billing", tags=["billing"])
api_keys_router = APIRouter(prefix="/api-keys", tags=["api-keys"])

PLAN_PRICES_CENTS = {"pro": 4900, "team": 14900}


def _parse_dt(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(status_code=422, detail=f"invalid datetime: {value}") from None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


@audit_router.get("")
async def list_audit(
    actor: str | None = None,
    action: str | None = None,
    entity_type: str | None = None,
    entity_id: str | None = None,
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
    ctx: AuthContext = Depends(get_auth),
    session: AsyncSession = Depends(get_session),
    from_: str | None = Query(default=None, alias="from"),
    to: str | None = None,
):
    query = select(models.AuditLog).where(models.AuditLog.org_id == ctx.org_id)
    if actor:
        query = query.where(models.AuditLog.actor == actor)
    if action:
        query = query.where(models.AuditLog.action == action)
    if entity_type:
        query = query.where(models.AuditLog.entity_type == entity_type)
    if entity_id:
        query = query.where(models.AuditLog.entity_id == entity_id)
    start, end = _parse_dt(from_), _parse_dt(to)
    if start:
        query = query.where(models.AuditLog.created_at >= start)
    if end:
        query = query.where(models.AuditLog.created_at <= end)
    query = query.order_by(models.AuditLog.created_at.desc()).limit(limit).offset(offset)
    result = await session.execute(query)
    return [audit_dict(a) for a in result.scalars().all()]


@usage_router.get("")
async def get_usage(
    period: str | None = None,
    ctx: AuthContext = Depends(get_auth),
    session: AsyncSession = Depends(get_session),
):
    period = period or datetime.now(timezone.utc).strftime("%Y-%m")
    totals_result = await session.execute(
        select(models.UsageRecord.kind, func.sum(models.UsageRecord.quantity))
        .where(
            models.UsageRecord.org_id == ctx.org_id,
            models.UsageRecord.period == period,
        )
        .group_by(models.UsageRecord.kind)
    )
    totals = {kind: round(float(total or 0.0), 4) for kind, total in totals_result.all()}
    records_result = await session.execute(
        select(models.UsageRecord)
        .where(
            models.UsageRecord.org_id == ctx.org_id,
            models.UsageRecord.period == period,
        )
        .order_by(models.UsageRecord.created_at.desc())
        .limit(200)
    )
    records = [
        {
            "id": r.id,
            "run_id": r.run_id,
            "bench_id": r.bench_id,
            "kind": r.kind,
            "quantity": r.quantity,
            "unit": r.unit,
            "period": r.period,
            "detail": r.detail or {},
            "created_at": iso(r.created_at),
        }
        for r in records_result.scalars().all()
    ]
    runs_result = await session.execute(
        select(func.count(models.TestRun.id)).where(
            models.TestRun.org_id == ctx.org_id,
        )
    )
    return {
        "org_id": ctx.org_id,
        "period": period,
        "runner_minutes": totals.get("runner_minutes", 0.0),
        "totals_by_kind": totals,
        "total_runs": int(runs_result.scalar() or 0),
        "records": records,
    }


def _subscription_dict(sub: models.Subscription | None, org: models.Org) -> dict[str, Any]:
    if sub is None:
        return {
            "org_id": org.id, "plan": org.plan, "status": "active",
            "stripe_customer_id": org.stripe_customer_id,
            "stripe_subscription_id": None, "current_period_end": None,
            "billing_configured": settings.billing_configured,
        }
    return {
        "id": sub.id,
        "org_id": sub.org_id,
        "plan": sub.plan,
        "status": sub.status,
        "stripe_customer_id": sub.stripe_customer_id,
        "stripe_subscription_id": sub.stripe_subscription_id,
        "current_period_end": iso(sub.current_period_end),
        "billing_configured": settings.billing_configured,
        "created_at": iso(sub.created_at),
        "updated_at": iso(sub.updated_at),
    }


async def _get_org_and_subscription(session: AsyncSession, org_id: str):
    org_result = await session.execute(select(models.Org).where(models.Org.id == org_id))
    org = org_result.scalar_one_or_none()
    if org is None:
        raise HTTPException(status_code=404, detail="org not found")
    sub_result = await session.execute(
        select(models.Subscription).where(models.Subscription.org_id == org_id)
    )
    return org, sub_result.scalar_one_or_none()


@billing_router.get("/subscription")
async def get_subscription(
    ctx: AuthContext = Depends(get_auth), session: AsyncSession = Depends(get_session)
):
    org, sub = await _get_org_and_subscription(session, ctx.org_id)
    return _subscription_dict(sub, org)


def _require_billing() -> None:
    if not settings.billing_configured:
        raise HTTPException(status_code=503, detail="billing_not_configured")


async def _ensure_stripe_customer(
    session: AsyncSession, org: models.Org, sub: models.Subscription | None
) -> str:
    customer_id = (sub.stripe_customer_id if sub else None) or org.stripe_customer_id
    if customer_id:
        return customer_id
    import stripe

    customer = await asyncio.to_thread(
        stripe.Customer.create,
        name=org.name,
        metadata={"org_id": org.id, "org_slug": org.slug},
        api_key=settings.stripe_secret_key,
    )
    org.stripe_customer_id = customer.id
    if sub is not None:
        sub.stripe_customer_id = customer.id
    await session.commit()
    return customer.id


@billing_router.post("/checkout")
async def create_checkout(
    body: CheckoutIn,
    ctx: AuthContext = Depends(require_role("owner")),
    session: AsyncSession = Depends(get_session),
):
    _require_billing()
    if body.plan not in PLAN_PRICES_CENTS and not settings.stripe_price_id:
        raise HTTPException(status_code=422, detail=f"unknown plan: {body.plan}")
    org, sub = await _get_org_and_subscription(session, ctx.org_id)
    customer_id = await _ensure_stripe_customer(session, org, sub)
    base = settings.render_external_url.rstrip("/") or "http://localhost:3000"
    if settings.stripe_price_id:
        line_items = [{"price": settings.stripe_price_id, "quantity": 1}]
    else:
        line_items = [
            {
                "price_data": {
                    "currency": "usd",
                    "unit_amount": PLAN_PRICES_CENTS[body.plan],
                    "recurring": {"interval": "month"},
                    "product_data": {"name": f"BenchForge HIL {body.plan.title()}"},
                },
                "quantity": 1,
            }
        ]
    import stripe

    try:
        checkout = await asyncio.to_thread(
            stripe.checkout.Session.create,
            mode="subscription",
            customer=customer_id,
            line_items=line_items,
            success_url=body.success_url or f"{base}/billing?checkout=success",
            cancel_url=body.cancel_url or f"{base}/billing?checkout=cancelled",
            metadata={"org_id": org.id, "plan": body.plan},
            subscription_data={"metadata": {"org_id": org.id, "plan": body.plan}},
            api_key=settings.stripe_secret_key,
        )
    except stripe.StripeError as exc:
        raise HTTPException(status_code=502, detail=f"stripe error: {exc}") from None
    await audit(session, org_id=org.id, actor=ctx.actor, actor_type=ctx.actor_type,
                action="billing.checkout_created", entity_type="org", entity_id=org.id,
                detail={"plan": body.plan, "session_id": checkout.id})
    await session.commit()
    return {"url": checkout.url, "session_id": checkout.id}


@billing_router.post("/portal")
async def create_portal(
    body: PortalIn | None = None,
    ctx: AuthContext = Depends(require_role("owner")),
    session: AsyncSession = Depends(get_session),
):
    _require_billing()
    org, sub = await _get_org_and_subscription(session, ctx.org_id)
    customer_id = await _ensure_stripe_customer(session, org, sub)
    base = settings.render_external_url.rstrip("/") or "http://localhost:3000"
    import stripe

    try:
        portal = await asyncio.to_thread(
            stripe.billing_portal.Session.create,
            customer=customer_id,
            return_url=(body.return_url if body else None) or f"{base}/billing",
            api_key=settings.stripe_secret_key,
        )
    except stripe.StripeError as exc:
        raise HTTPException(status_code=502, detail=f"stripe error: {exc}") from None
    await audit(session, org_id=org.id, actor=ctx.actor, actor_type=ctx.actor_type,
                action="billing.portal_created", entity_type="org", entity_id=org.id)
    await session.commit()
    return {"url": portal.url}


def _api_key_dict(key: models.ApiKey) -> dict[str, Any]:
    return {
        "id": key.id,
        "org_id": key.org_id,
        "name": key.name,
        "prefix": key.prefix,
        "scopes": key.scopes or [],
        "role": key.role,
        "bench_id": key.bench_id,
        "last_used_at": iso(key.last_used_at),
        "expires_at": iso(key.expires_at),
        "revoked_at": iso(key.revoked_at),
        "created_at": iso(key.created_at),
    }


@api_keys_router.post("", status_code=201)
async def create_api_key(
    body: ApiKeyIn,
    ctx: AuthContext = Depends(require_role("owner")),
    session: AsyncSession = Depends(get_session),
):
    if body.bench_id:
        await get_scoped_or_404(session, models.Bench, body.bench_id, ctx.org_id, "bench")
    role = body.role or ("agent" if body.scopes == ["agent"] else "qa_engineer")
    plain, prefix, digest = new_api_key()
    key = models.ApiKey(
        org_id=ctx.org_id,
        user_id=ctx.user_id,
        bench_id=body.bench_id,
        name=body.name,
        prefix=prefix,
        key_hash=digest,
        scopes=list(body.scopes),
        role=role,
    )
    session.add(key)
    await session.flush()
    await audit(session, org_id=ctx.org_id, actor=ctx.actor, actor_type=ctx.actor_type,
                action="api_key.created", entity_type="api_key", entity_id=key.id,
                detail={"name": body.name, "scopes": list(body.scopes), "prefix": prefix})
    await session.commit()
    await session.refresh(key)
    data = _api_key_dict(key)
    data["key"] = plain  # shown exactly once
    return data


@api_keys_router.get("")
async def list_api_keys(
    ctx: AuthContext = Depends(require_role("owner")),
    session: AsyncSession = Depends(get_session),
):
    result = await session.execute(
        select(models.ApiKey)
        .where(models.ApiKey.org_id == ctx.org_id)
        .order_by(models.ApiKey.created_at.desc())
    )
    return [_api_key_dict(k) for k in result.scalars().all()]


@api_keys_router.delete("/{key_id}", status_code=204)
async def delete_api_key(
    key_id: str,
    ctx: AuthContext = Depends(require_role("owner")),
    session: AsyncSession = Depends(get_session),
):
    key = await get_scoped_or_404(session, models.ApiKey, key_id, ctx.org_id, "api key")
    key.revoked_at = datetime.now(timezone.utc)
    await audit(session, org_id=ctx.org_id, actor=ctx.actor, actor_type=ctx.actor_type,
                action="api_key.revoked", entity_type="api_key", entity_id=key.id)
    await session.commit()
