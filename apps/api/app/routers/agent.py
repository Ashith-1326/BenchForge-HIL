"""Agent endpoints: register, heartbeat, claim, transition, steps, telemetry, state."""

from __future__ import annotations

import hmac
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.config import settings
from app.db import get_session
from app.deps import AuthContext, authenticate_api_key, require_agent
from app.engine import orchestrator, state_machine as sm
from app.redis_bus import bench_state_channel, get_bus
from app.routers.runs import run_detail
from app.schemas import (
    AgentClaimIn,
    AgentHeartbeatIn,
    AgentRegisterIn,
    AgentStepsIn,
    AgentTransitionIn,
    TelemetryIn,
)
from app.security import new_api_key
from app.utils import audit, bench_dict, firmware_dict, suite_dict

router = APIRouter(prefix="/agent", tags=["agent"])


async def _get_bench(session: AsyncSession, bench_id: str, org_id: str) -> models.Bench:
    result = await session.execute(
        select(models.Bench).where(models.Bench.id == bench_id, models.Bench.org_id == org_id)
    )
    bench = result.scalar_one_or_none()
    if bench is None:
        raise HTTPException(status_code=404, detail="bench not found")
    return bench


def _check_bench_binding(ctx: AuthContext, bench_id: str) -> None:
    if ctx.bench_id and ctx.bench_id != bench_id:
        raise HTTPException(status_code=403, detail="api key is bound to a different bench")


@router.post("/register")
async def register_agent(
    body: AgentRegisterIn,
    request: Request,
    session: AsyncSession = Depends(get_session),
):
    """Two flows: X-Agent-Token + org_slug (issues a bench API key), or an
    existing API key (org taken from the key)."""
    agent_token = request.headers.get("x-agent-token", "")
    api_key_header = request.headers.get("x-api-key", "")
    issue_key = False
    ctx: AuthContext | None = None

    if agent_token and settings.agent_registration_token and hmac.compare_digest(
        agent_token, settings.agent_registration_token
    ):
        if not body.org_slug:
            raise HTTPException(status_code=422, detail="org_slug required with agent token")
        org_result = await session.execute(
            select(models.Org).where(models.Org.slug == body.org_slug)
        )
        org = org_result.scalar_one_or_none()
        if org is None:
            raise HTTPException(status_code=404, detail="org not found")
        org_id = org.id
        issue_key = True
    elif api_key_header:
        ctx = await authenticate_api_key(session, api_key_header.strip())
        if not ({"agent", "write", "admin"} & set(ctx.scopes)):
            raise HTTPException(status_code=403, detail="api key lacks agent/write scope")
        org_id = ctx.org_id
    else:
        raise HTTPException(
            status_code=401,
            detail="provide X-Agent-Token (with org_slug) or X-API-Key",
        )

    project_id = None
    if body.project_slug:
        project_result = await session.execute(
            select(models.Project).where(
                models.Project.org_id == org_id, models.Project.slug == body.project_slug
            )
        )
        project = project_result.scalar_one_or_none()
        if project is not None:
            project_id = project.id

    bench_result = await session.execute(
        select(models.Bench).where(
            models.Bench.org_id == org_id, models.Bench.name == body.bench_name
        )
    )
    bench = bench_result.scalar_one_or_none()
    now = datetime.now(timezone.utc)
    if bench is None:
        bench = models.Bench(
            org_id=org_id,
            project_id=project_id,
            name=body.bench_name,
            adapter_type=body.adapter_type,
            capabilities=body.capabilities,
            location=body.location,
            status="online",
            last_heartbeat_at=now,
        )
        session.add(bench)
        await session.flush()
    else:
        bench.adapter_type = body.adapter_type
        if body.capabilities:
            bench.capabilities = body.capabilities
        if project_id:
            bench.project_id = project_id
        if bench.status != "quarantined":
            bench.status = "online"
        bench.last_heartbeat_at = now

    plain_key: str | None = None
    if issue_key:
        # Rotate: revoke previous agent keys for this bench, issue a fresh one.
        old_keys = await session.execute(
            select(models.ApiKey).where(
                models.ApiKey.bench_id == bench.id,
                models.ApiKey.role == "agent",
                models.ApiKey.revoked_at.is_(None),
            )
        )
        for old in old_keys.scalars().all():
            old.revoked_at = now
        plain_key, prefix, digest = new_api_key()
        session.add(
            models.ApiKey(
                org_id=org_id,
                bench_id=bench.id,
                name=f"agent:{bench.name}",
                prefix=prefix,
                key_hash=digest,
                scopes=["agent", "read", "write"],
                # Registration token is an operator secret: the issued bench
                # key may also drive demo/CI run creation + quarantine release.
                role="maintainer",
            )
        )

    await audit(
        session, org_id=org_id,
        actor=ctx.actor if ctx else "agent-registration",
        actor_type="agent",
        action="agent.registered", entity_type="bench", entity_id=bench.id,
        detail={"bench_name": body.bench_name, "adapter_type": body.adapter_type,
                "key_issued": issue_key},
    )
    await session.commit()
    await session.refresh(bench)
    response: dict = {"bench_id": bench.id, "bench": bench_dict(bench), "org_id": org_id}
    if plain_key:
        response["api_key"] = plain_key
    return response


@router.post("/heartbeat")
async def heartbeat(
    body: AgentHeartbeatIn,
    ctx: AuthContext = Depends(require_agent),
    session: AsyncSession = Depends(get_session),
):
    _check_bench_binding(ctx, body.bench_id)
    bench = await _get_bench(session, body.bench_id, ctx.org_id)
    bench.last_heartbeat_at = datetime.now(timezone.utc)
    if bench.status != "quarantined" and body.status in ("online", "offline", "busy"):
        # Don't clobber 'busy' while a run is active unless agent says busy.
        if not (bench.status == "busy" and body.status == "online"):
            bench.status = body.status
    await session.commit()
    await session.refresh(bench)
    await get_bus().publish(
        bench_state_channel(bench.id),
        {"type": "heartbeat", "bench_id": bench.id, "bench": bench_dict(bench),
         "status": bench.status},
    )
    return {"bench_id": bench.id, "status": bench.status,
            "last_heartbeat_at": bench.last_heartbeat_at.isoformat()}


@router.post("/runs/claim")
async def claim_run(
    body: AgentClaimIn,
    ctx: AuthContext = Depends(require_agent),
    session: AsyncSession = Depends(get_session),
):
    _check_bench_binding(ctx, body.bench_id)
    bench = await _get_bench(session, body.bench_id, ctx.org_id)
    if bench.status == "quarantined":
        return Response(status_code=204)
    query = (
        select(models.TestRun)
        .where(
            models.TestRun.bench_id == bench.id,
            models.TestRun.org_id == ctx.org_id,
            models.TestRun.status == sm.QUEUED,
        )
        .order_by(models.TestRun.created_at.asc())
        .limit(1)
    )
    if session.bind is not None and session.bind.dialect.name == "postgresql":
        query = query.with_for_update(skip_locked=True)
    result = await session.execute(query)
    run = result.scalar_one_or_none()
    if run is None:
        return Response(status_code=204)

    await sm.transition(
        session, run, sm.PROVISIONING,
        actor=ctx.actor, actor_type="agent",
        detail={"bench_id": bench.id, "claimed": True},
    )
    firmware_result = await session.execute(
        select(models.FirmwareRelease).where(models.FirmwareRelease.id == run.firmware_id)
    )
    suite_result = await session.execute(
        select(models.TestSuite).where(models.TestSuite.id == run.suite_id)
    )
    firmware, suite = firmware_result.scalar_one_or_none(), suite_result.scalar_one_or_none()
    lkg = None
    if bench.last_known_good_firmware_id:
        lkg_result = await session.execute(
            select(models.FirmwareRelease).where(
                models.FirmwareRelease.id == bench.last_known_good_firmware_id
            )
        )
        lkg = lkg_result.scalar_one_or_none()
    return {
        "run": await run_detail(session, run),
        "bench": bench_dict(bench),
        "firmware": firmware_dict(firmware) if firmware else None,
        "last_known_good_firmware": firmware_dict(lkg) if lkg else None,
        "suite": suite_dict(suite) if suite else None,
    }


async def _get_run(session: AsyncSession, run_id: str, org_id: str) -> models.TestRun:
    result = await session.execute(
        select(models.TestRun).where(
            models.TestRun.id == run_id, models.TestRun.org_id == org_id
        )
    )
    run = result.scalar_one_or_none()
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    return run


@router.post("/runs/{run_id}/transition")
async def agent_transition(
    run_id: str,
    body: AgentTransitionIn,
    ctx: AuthContext = Depends(require_agent),
    session: AsyncSession = Depends(get_session),
):
    run = await _get_run(session, run_id, ctx.org_id)
    _check_bench_binding(ctx, run.bench_id)
    try:
        await sm.transition(
            session, run, body.to_state,
            actor=ctx.actor, actor_type="agent", detail=body.detail,
        )
    except sm.InvalidTransitionError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    return await run_detail(session, run)


@router.post("/runs/{run_id}/steps")
async def agent_steps(
    run_id: str,
    body: AgentStepsIn,
    ctx: AuthContext = Depends(require_agent),
    session: AsyncSession = Depends(get_session),
):
    run = await _get_run(session, run_id, ctx.org_id)
    _check_bench_binding(ctx, run.bench_id)
    now = datetime.now(timezone.utc)
    for index, step_in in enumerate(body.steps):
        existing_result = await session.execute(
            select(models.RunStep).where(
                models.RunStep.run_id == run.id, models.RunStep.name == step_in.name
            )
        )
        step = existing_result.scalar_one_or_none()
        if step is None:
            step = models.RunStep(
                org_id=run.org_id, run_id=run.id, name=step_in.name,
                sequence=step_in.sequence or index,
            )
            session.add(step)
        step.type = step_in.type
        step.status = step_in.status
        step.metric = step_in.metric
        step.op = step_in.op
        step.threshold = step_in.threshold
        step.measured_value = step_in.measured_value
        step.detail = step_in.detail
        if step_in.status in ("passed", "failed", "skipped"):
            step.finished_at = now
            if step.started_at is None:
                step.started_at = now
    await audit(
        session, org_id=run.org_id, actor=ctx.actor, actor_type="agent",
        action="run.steps_reported", entity_type="run", entity_id=run.id,
        detail={"count": len(body.steps)},
    )
    await session.commit()
    return await run_detail(session, run)


@router.post("/runs/{run_id}/telemetry")
async def agent_telemetry(
    run_id: str,
    body: TelemetryIn,
    ctx: AuthContext = Depends(require_agent),
    session: AsyncSession = Depends(get_session),
):
    run = await _get_run(session, run_id, ctx.org_id)
    _check_bench_binding(ctx, run.bench_id)
    frames = []
    for frame in body.frames:
        enriched = dict(frame)
        enriched.setdefault("bench_id", run.bench_id)
        enriched.setdefault("run_id", run.id)
        frames.append(enriched)
    return await orchestrator.ingest_telemetry(
        session,
        org_id=ctx.org_id,
        bench_id=run.bench_id,
        frames=frames,
        actor=ctx.actor,
        actor_type="agent",
    )


@router.get("/runs/{run_id}/state")
async def agent_run_state(
    run_id: str,
    ctx: AuthContext = Depends(require_agent),
    session: AsyncSession = Depends(get_session),
):
    """Resume view: everything an agent needs after a restart mid-run."""
    run = await _get_run(session, run_id, ctx.org_id)
    _check_bench_binding(ctx, run.bench_id)
    bench = await _get_bench(session, run.bench_id, ctx.org_id)
    firmware_result = await session.execute(
        select(models.FirmwareRelease).where(models.FirmwareRelease.id == run.firmware_id)
    )
    suite_result = await session.execute(
        select(models.TestSuite).where(models.TestSuite.id == run.suite_id)
    )
    firmware, suite = firmware_result.scalar_one_or_none(), suite_result.scalar_one_or_none()
    return {
        "run": await run_detail(session, run),
        "bench": bench_dict(bench),
        "firmware": firmware_dict(firmware) if firmware else None,
        "suite": suite_dict(suite) if suite else None,
        "allowed_transitions": sorted(sm.ALLOWED_TRANSITIONS.get(run.status, frozenset())),
    }
