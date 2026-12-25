"""Runs: create (idempotent), list, detail, cancel, signed bundle."""

from __future__ import annotations

import hashlib
import json

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from fastapi.responses import JSONResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.db import get_session
from app.deps import AuthContext, get_auth, get_scoped_or_404, require_role
from app.engine import bundles, state_machine as sm
from app.redis_bus import bench_commands_channel, get_bus
from app.schemas import RunIn
from app.utils import audit, rollback_dict, run_dict, step_dict, transition_dict

router = APIRouter(prefix="/runs", tags=["runs"])


async def run_detail(session: AsyncSession, run: models.TestRun) -> dict:
    steps_result = await session.execute(
        select(models.RunStep)
        .where(models.RunStep.run_id == run.id)
        .order_by(models.RunStep.sequence, models.RunStep.created_at)
    )
    transitions_result = await session.execute(
        select(models.RunTransition)
        .where(models.RunTransition.run_id == run.id)
        .order_by(models.RunTransition.at)
    )
    rollbacks_result = await session.execute(
        select(models.RollbackEvent)
        .where(models.RollbackEvent.run_id == run.id)
        .order_by(models.RollbackEvent.created_at)
    )
    data = run_dict(run)
    data["steps"] = [step_dict(s) for s in steps_result.scalars().all()]
    data["transitions"] = [transition_dict(t) for t in transitions_result.scalars().all()]
    data["rollback_events"] = [rollback_dict(e) for e in rollbacks_result.scalars().all()]
    return data


async def create_run_record(
    session: AsyncSession,
    *,
    org_id: str,
    bench_id: str,
    firmware_id: str,
    suite_id: str,
    trigger: str,
    actor: str,
    actor_type: str,
) -> models.TestRun:
    """Shared by REST, GitHub/GitLab webhooks. Caller validates org scoping."""
    run = models.TestRun(
        org_id=org_id,
        bench_id=bench_id,
        firmware_id=firmware_id,
        suite_id=suite_id,
        trigger=trigger,
        status=sm.QUEUED,
        created_by=actor,
    )
    session.add(run)
    await session.flush()
    session.add(
        models.RunTransition(
            org_id=org_id, run_id=run.id, from_state=None, to_state=sm.QUEUED,
            detail={"trigger": trigger},
        )
    )
    await audit(
        session, org_id=org_id, actor=actor, actor_type=actor_type,
        action="run.created", entity_type="run", entity_id=run.id,
        detail={"bench_id": bench_id, "firmware_id": firmware_id,
                "suite_id": suite_id, "trigger": trigger},
    )
    await session.commit()
    await session.refresh(run)
    await get_bus().publish(
        bench_commands_channel(bench_id),
        {"type": "run_queued", "run_id": run.id, "bench_id": bench_id, "trigger": trigger},
    )
    return run


@router.post("", status_code=201)
async def create_run(
    body: RunIn,
    ctx: AuthContext = Depends(require_role("qa_engineer")),
    session: AsyncSession = Depends(get_session),
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
):
    bench = await get_scoped_or_404(session, models.Bench, body.bench_id, ctx.org_id, "bench")
    await get_scoped_or_404(
        session, models.FirmwareRelease, body.firmware_id, ctx.org_id, "firmware"
    )
    await get_scoped_or_404(session, models.TestSuite, body.suite_id, ctx.org_id, "suite")
    if bench.status == "quarantined":
        raise HTTPException(
            status_code=409,
            detail="bench is quarantined; release it before queueing runs",
        )

    request_hash = hashlib.sha256(
        json.dumps(body.model_dump(), sort_keys=True).encode()
    ).hexdigest()
    if idempotency_key:
        existing_result = await session.execute(
            select(models.IdempotencyKey).where(
                models.IdempotencyKey.org_id == ctx.org_id,
                models.IdempotencyKey.endpoint == "POST /runs",
                models.IdempotencyKey.key == idempotency_key,
            )
        )
        existing = existing_result.scalar_one_or_none()
        if existing is not None:
            if existing.request_hash != request_hash:
                raise HTTPException(
                    status_code=409,
                    detail="Idempotency-Key already used with a different request body",
                )
            run_result = await session.execute(
                select(models.TestRun).where(
                    models.TestRun.id == existing.resource_id,
                    models.TestRun.org_id == ctx.org_id,
                )
            )
            run = run_result.scalar_one_or_none()
            if run is not None:
                return JSONResponse(status_code=200, content=await run_detail(session, run))

    run = await create_run_record(
        session,
        org_id=ctx.org_id,
        bench_id=body.bench_id,
        firmware_id=body.firmware_id,
        suite_id=body.suite_id,
        trigger=body.trigger,
        actor=ctx.actor,
        actor_type=ctx.actor_type,
    )
    if idempotency_key:
        session.add(
            models.IdempotencyKey(
                org_id=ctx.org_id,
                key=idempotency_key,
                endpoint="POST /runs",
                request_hash=request_hash,
                resource_id=run.id,
                response_json={"run_id": run.id},
            )
        )
        await session.commit()
    return await run_detail(session, run)


@router.get("")
async def list_runs(
    bench_id: str | None = None,
    status: str | None = None,
    firmware_id: str | None = None,
    suite_id: str | None = None,
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
    ctx: AuthContext = Depends(get_auth),
    session: AsyncSession = Depends(get_session),
):
    query = select(models.TestRun).where(models.TestRun.org_id == ctx.org_id)
    if bench_id:
        query = query.where(models.TestRun.bench_id == bench_id)
    if status:
        query = query.where(models.TestRun.status == status)
    if firmware_id:
        query = query.where(models.TestRun.firmware_id == firmware_id)
    if suite_id:
        query = query.where(models.TestRun.suite_id == suite_id)
    query = query.order_by(models.TestRun.created_at.desc()).limit(limit).offset(offset)
    result = await session.execute(query)
    return [run_dict(r) for r in result.scalars().all()]


@router.get("/{run_id}")
async def get_run(
    run_id: str,
    ctx: AuthContext = Depends(get_auth),
    session: AsyncSession = Depends(get_session),
):
    run = await get_scoped_or_404(session, models.TestRun, run_id, ctx.org_id, "run")
    return await run_detail(session, run)


@router.post("/{run_id}/cancel")
async def cancel_run(
    run_id: str,
    ctx: AuthContext = Depends(require_role("qa_engineer")),
    session: AsyncSession = Depends(get_session),
):
    run = await get_scoped_or_404(session, models.TestRun, run_id, ctx.org_id, "run")
    try:
        await sm.transition(
            session, run, sm.CANCELLED,
            actor=ctx.actor, actor_type=ctx.actor_type,
            detail={"reason": "cancelled by user"},
        )
    except sm.InvalidTransitionError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    await get_bus().publish(
        bench_commands_channel(run.bench_id),
        {"type": "run_cancelled", "run_id": run.id, "bench_id": run.bench_id},
    )
    return await run_detail(session, run)


@router.post("/{run_id}/bundle/generate")
async def generate_bundle(
    run_id: str,
    ctx: AuthContext = Depends(require_role("qa_engineer")),
    session: AsyncSession = Depends(get_session),
):
    run = await get_scoped_or_404(session, models.TestRun, run_id, ctx.org_id, "run")
    bundle = await bundles.build_bundle(
        session, run, actor=ctx.actor, actor_type=ctx.actor_type
    )
    return {
        "run_id": run.id,
        "manifest": bundle.manifest,
        "signature_b64": bundle.signature_b64,
        "public_key_b64": bundle.public_key_b64,
    }


@router.get("/{run_id}/bundle")
async def download_bundle(
    run_id: str,
    ctx: AuthContext = Depends(get_auth),
    session: AsyncSession = Depends(get_session),
):
    run = await get_scoped_or_404(session, models.TestRun, run_id, ctx.org_id, "run")
    result = await session.execute(
        select(models.SignedBundle).where(
            models.SignedBundle.run_id == run.id,
            models.SignedBundle.org_id == ctx.org_id,
        )
    )
    bundle = result.scalar_one_or_none()
    if bundle is None:
        bundle = await bundles.build_bundle(
            session, run, actor=ctx.actor, actor_type=ctx.actor_type
        )
    return JSONResponse(
        content=bundles.bundle_dict(bundle),
        headers={
            "Content-Disposition": f'attachment; filename="benchforge-run-{run.id}-bundle.json"'
        },
    )
