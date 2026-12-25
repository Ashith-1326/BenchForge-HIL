"""CRUD for projects, benches, firmware, suites (+ quarantine release, fault injection)."""

from __future__ import annotations

import base64
import binascii
import hashlib
from datetime import datetime, timezone
from typing import Any

import yaml
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.db import get_session
from app.deps import AuthContext, get_auth, get_scoped_or_404, require_role
from app.engine import orchestrator
from app.engine.sla import DEFAULT_SLA
from app.redis_bus import bench_state_channel, get_bus
from app.schemas import (
    BenchIn,
    BenchPatchIn,
    FaultInjectionIn,
    FirmwareIn,
    FirmwarePatchIn,
    ProjectIn,
    ProjectPatchIn,
    QuarantineReleaseIn,
    SuiteIn,
    SuitePatchIn,
)
from app.utils import audit, bench_dict, firmware_dict, project_dict, slugify, suite_dict

projects_router = APIRouter(prefix="/projects", tags=["projects"])
benches_router = APIRouter(prefix="/benches", tags=["benches"])
firmware_router = APIRouter(prefix="/firmware", tags=["firmware"])
suites_router = APIRouter(prefix="/suites", tags=["suites"])

STEP_TYPES = {"assert", "wait", "stimulus", "measure"}
STEP_OPS = {"lt", "gt", "between"}


async def _list(
    session: AsyncSession, model: type, org_id: str, limit: int, offset: int, **filters: Any
):
    query = select(model).where(model.org_id == org_id)
    for key, value in filters.items():
        if value is not None:
            query = query.where(getattr(model, key) == value)
    query = query.order_by(model.created_at.desc()).limit(limit).offset(offset)
    result = await session.execute(query)
    return result.scalars().all()


# ---------------------------------------------------------------- projects
@projects_router.post("", status_code=201)
async def create_project(
    body: ProjectIn,
    ctx: AuthContext = Depends(require_role("qa_engineer")),
    session: AsyncSession = Depends(get_session),
):
    slug = slugify(body.slug or body.name)
    clash = await session.execute(
        select(models.Project).where(
            models.Project.org_id == ctx.org_id, models.Project.slug == slug
        )
    )
    if clash.scalar_one_or_none() is not None:
        raise HTTPException(status_code=409, detail="project slug already exists in org")
    project = models.Project(
        org_id=ctx.org_id, name=body.name, slug=slug, description=body.description
    )
    session.add(project)
    await session.flush()
    await audit(session, org_id=ctx.org_id, actor=ctx.actor, actor_type=ctx.actor_type,
                action="project.created", entity_type="project", entity_id=project.id)
    await session.commit()
    await session.refresh(project)
    return project_dict(project)


@projects_router.get("")
async def list_projects(
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
    ctx: AuthContext = Depends(get_auth),
    session: AsyncSession = Depends(get_session),
):
    rows = await _list(session, models.Project, ctx.org_id, limit, offset)
    return [project_dict(p) for p in rows]


@projects_router.get("/{project_id}")
async def get_project(
    project_id: str,
    ctx: AuthContext = Depends(get_auth),
    session: AsyncSession = Depends(get_session),
):
    project = await get_scoped_or_404(session, models.Project, project_id, ctx.org_id, "project")
    return project_dict(project)


@projects_router.patch("/{project_id}")
async def patch_project(
    project_id: str,
    body: ProjectPatchIn,
    ctx: AuthContext = Depends(require_role("qa_engineer")),
    session: AsyncSession = Depends(get_session),
):
    project = await get_scoped_or_404(session, models.Project, project_id, ctx.org_id, "project")
    if body.name is not None:
        project.name = body.name
    if body.description is not None:
        project.description = body.description
    if body.slug is not None:
        slug = slugify(body.slug)
        clash = await session.execute(
            select(models.Project).where(
                models.Project.org_id == ctx.org_id,
                models.Project.slug == slug,
                models.Project.id != project.id,
            )
        )
        if clash.scalar_one_or_none() is not None:
            raise HTTPException(status_code=409, detail="project slug already exists in org")
        project.slug = slug
    await audit(session, org_id=ctx.org_id, actor=ctx.actor, actor_type=ctx.actor_type,
                action="project.updated", entity_type="project", entity_id=project.id)
    await session.commit()
    await session.refresh(project)
    return project_dict(project)


@projects_router.delete("/{project_id}", status_code=204)
async def delete_project(
    project_id: str,
    ctx: AuthContext = Depends(require_role("maintainer")),
    session: AsyncSession = Depends(get_session),
):
    project = await get_scoped_or_404(session, models.Project, project_id, ctx.org_id, "project")
    await audit(session, org_id=ctx.org_id, actor=ctx.actor, actor_type=ctx.actor_type,
                action="project.deleted", entity_type="project", entity_id=project.id)
    await session.delete(project)
    await session.commit()


# ----------------------------------------------------------------- benches
@benches_router.post("", status_code=201)
async def create_bench(
    body: BenchIn,
    ctx: AuthContext = Depends(require_role("qa_engineer")),
    session: AsyncSession = Depends(get_session),
):
    if body.project_id:
        await get_scoped_or_404(session, models.Project, body.project_id, ctx.org_id, "project")
    clash = await session.execute(
        select(models.Bench).where(
            models.Bench.org_id == ctx.org_id, models.Bench.name == body.name
        )
    )
    if clash.scalar_one_or_none() is not None:
        raise HTTPException(status_code=409, detail="bench name already exists in org")
    bench = models.Bench(
        org_id=ctx.org_id,
        project_id=body.project_id,
        name=body.name,
        adapter_type=body.adapter_type,
        capabilities=body.capabilities,
        location=body.location,
        status=body.status or "offline",
    )
    session.add(bench)
    await session.flush()
    await audit(session, org_id=ctx.org_id, actor=ctx.actor, actor_type=ctx.actor_type,
                action="bench.created", entity_type="bench", entity_id=bench.id)
    await session.commit()
    await session.refresh(bench)
    return bench_dict(bench)


@benches_router.get("")
async def list_benches(
    project_id: str | None = None,
    status: str | None = None,
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
    ctx: AuthContext = Depends(get_auth),
    session: AsyncSession = Depends(get_session),
):
    rows = await _list(session, models.Bench, ctx.org_id, limit, offset,
                       project_id=project_id, status=status)
    return [bench_dict(b) for b in rows]


@benches_router.get("/{bench_id}")
async def get_bench(
    bench_id: str,
    ctx: AuthContext = Depends(get_auth),
    session: AsyncSession = Depends(get_session),
):
    bench = await get_scoped_or_404(session, models.Bench, bench_id, ctx.org_id, "bench")
    return bench_dict(bench)


@benches_router.patch("/{bench_id}")
async def patch_bench(
    bench_id: str,
    body: BenchPatchIn,
    ctx: AuthContext = Depends(require_role("qa_engineer")),
    session: AsyncSession = Depends(get_session),
):
    bench = await get_scoped_or_404(session, models.Bench, bench_id, ctx.org_id, "bench")
    data = body.model_dump(exclude_unset=True)
    if data.get("project_id"):
        await get_scoped_or_404(session, models.Project, data["project_id"], ctx.org_id, "project")
    for field in ("active_firmware_id", "last_known_good_firmware_id"):
        if data.get(field):
            await get_scoped_or_404(
                session, models.FirmwareRelease, data[field], ctx.org_id, "firmware"
            )
    if data.get("status") == "quarantined" and not ctx.has_role("maintainer"):
        raise HTTPException(status_code=403, detail="quarantining a bench requires maintainer")
    for key, value in data.items():
        setattr(bench, key, value)
    await audit(session, org_id=ctx.org_id, actor=ctx.actor, actor_type=ctx.actor_type,
                action="bench.updated", entity_type="bench", entity_id=bench.id,
                detail={"fields": sorted(data)})
    await session.commit()
    await session.refresh(bench)
    return bench_dict(bench)


@benches_router.delete("/{bench_id}", status_code=204)
async def delete_bench(
    bench_id: str,
    ctx: AuthContext = Depends(require_role("maintainer")),
    session: AsyncSession = Depends(get_session),
):
    bench = await get_scoped_or_404(session, models.Bench, bench_id, ctx.org_id, "bench")
    await audit(session, org_id=ctx.org_id, actor=ctx.actor, actor_type=ctx.actor_type,
                action="bench.deleted", entity_type="bench", entity_id=bench.id)
    await session.delete(bench)
    await session.commit()


@benches_router.post("/{bench_id}/quarantine-release")
async def quarantine_release(
    bench_id: str,
    body: QuarantineReleaseIn,
    ctx: AuthContext = Depends(require_role("maintainer")),
    session: AsyncSession = Depends(get_session),
):
    bench = await get_scoped_or_404(session, models.Bench, bench_id, ctx.org_id, "bench")
    if bench.status != "quarantined":
        raise HTTPException(status_code=409, detail="bench is not quarantined")
    previous_reason = bench.quarantine_reason
    bench.status = "online" if bench.last_heartbeat_at else "offline"
    bench.quarantine_reason = None
    await audit(
        session, org_id=ctx.org_id, actor=ctx.actor, actor_type=ctx.actor_type,
        action="bench.quarantine_released", entity_type="bench", entity_id=bench.id,
        detail={"reason": body.reason, "previous_quarantine_reason": previous_reason,
                "released_at": datetime.now(timezone.utc).isoformat()},
    )
    await session.commit()
    await session.refresh(bench)
    await get_bus().publish(
        bench_state_channel(bench.id),
        {"type": "state", "bench_id": bench.id, "bench": bench_dict(bench),
         "event": "quarantine_released", "reason": body.reason},
    )
    return bench_dict(bench)


@benches_router.post("/{bench_id}/fault-injection")
async def fault_injection(
    bench_id: str,
    body: FaultInjectionIn,
    ctx: AuthContext = Depends(require_role("qa_engineer")),
    session: AsyncSession = Depends(get_session),
):
    bench = await get_scoped_or_404(session, models.Bench, bench_id, ctx.org_id, "bench")
    return await orchestrator.queue_fault_injection(
        session, bench, body.fault, actor=ctx.actor, actor_type=ctx.actor_type
    )


# ---------------------------------------------------------------- firmware
@firmware_router.post("", status_code=201)
async def create_firmware(
    body: FirmwareIn,
    ctx: AuthContext = Depends(require_role("qa_engineer")),
    session: AsyncSession = Depends(get_session),
):
    await get_scoped_or_404(session, models.Project, body.project_id, ctx.org_id, "project")
    sha256 = body.sha256.lower()
    if body.content_b64 is not None:
        try:
            content = base64.b64decode(body.content_b64, validate=True)
        except (binascii.Error, ValueError):
            raise HTTPException(status_code=422, detail="content_b64 is not valid base64") from None
        sha256 = hashlib.sha256(content).hexdigest()
    if sha256 and (len(sha256) != 64 or any(c not in "0123456789abcdef" for c in sha256)):
        raise HTTPException(status_code=422, detail="sha256 must be 64 hex characters")
    firmware = models.FirmwareRelease(
        org_id=ctx.org_id,
        project_id=body.project_id,
        version=body.version,
        slot=body.slot,
        sha256=sha256,
        artifact_uri=body.artifact_uri,
        notes=body.notes,
    )
    session.add(firmware)
    await session.flush()
    await audit(session, org_id=ctx.org_id, actor=ctx.actor, actor_type=ctx.actor_type,
                action="firmware.created", entity_type="firmware", entity_id=firmware.id,
                detail={"version": body.version, "slot": body.slot, "sha256": sha256})
    await session.commit()
    await session.refresh(firmware)
    return firmware_dict(firmware)


@firmware_router.get("")
async def list_firmware(
    project_id: str | None = None,
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
    ctx: AuthContext = Depends(get_auth),
    session: AsyncSession = Depends(get_session),
):
    rows = await _list(session, models.FirmwareRelease, ctx.org_id, limit, offset,
                       project_id=project_id)
    return [firmware_dict(f) for f in rows]


@firmware_router.get("/{firmware_id}")
async def get_firmware(
    firmware_id: str,
    ctx: AuthContext = Depends(get_auth),
    session: AsyncSession = Depends(get_session),
):
    firmware = await get_scoped_or_404(
        session, models.FirmwareRelease, firmware_id, ctx.org_id, "firmware"
    )
    return firmware_dict(firmware)


@firmware_router.patch("/{firmware_id}")
async def patch_firmware(
    firmware_id: str,
    body: FirmwarePatchIn,
    ctx: AuthContext = Depends(require_role("qa_engineer")),
    session: AsyncSession = Depends(get_session),
):
    firmware = await get_scoped_or_404(
        session, models.FirmwareRelease, firmware_id, ctx.org_id, "firmware"
    )
    for key, value in body.model_dump(exclude_unset=True).items():
        setattr(firmware, key, value)
    await audit(session, org_id=ctx.org_id, actor=ctx.actor, actor_type=ctx.actor_type,
                action="firmware.updated", entity_type="firmware", entity_id=firmware.id)
    await session.commit()
    await session.refresh(firmware)
    return firmware_dict(firmware)


@firmware_router.delete("/{firmware_id}", status_code=204)
async def delete_firmware(
    firmware_id: str,
    ctx: AuthContext = Depends(require_role("maintainer")),
    session: AsyncSession = Depends(get_session),
):
    firmware = await get_scoped_or_404(
        session, models.FirmwareRelease, firmware_id, ctx.org_id, "firmware"
    )
    await audit(session, org_id=ctx.org_id, actor=ctx.actor, actor_type=ctx.actor_type,
                action="firmware.deleted", entity_type="firmware", entity_id=firmware.id)
    await session.delete(firmware)
    await session.commit()


# ------------------------------------------------------------------ suites
def validate_plan(plan: Any) -> dict:
    """Validate the YAML/JSON test plan shape from the contract. 422 on any problem."""
    if not isinstance(plan, dict):
        raise HTTPException(status_code=422, detail="plan must be a mapping")
    steps = plan.get("steps")
    if not isinstance(steps, list) or not steps:
        raise HTTPException(status_code=422, detail="plan.steps must be a non-empty list")
    for index, step in enumerate(steps):
        if not isinstance(step, dict) or not step.get("name"):
            raise HTTPException(status_code=422, detail=f"plan.steps[{index}].name is required")
        step_type = step.get("type", "assert")
        if step_type not in STEP_TYPES:
            raise HTTPException(
                status_code=422,
                detail=f"plan.steps[{index}].type must be one of {sorted(STEP_TYPES)}",
            )
        op = step.get("op")
        if op is not None and op not in STEP_OPS:
            raise HTTPException(
                status_code=422, detail=f"plan.steps[{index}].op must be one of {sorted(STEP_OPS)}"
            )
        if step_type == "assert" and (not step.get("metric") or op is None or "threshold" not in step):
            raise HTTPException(
                status_code=422,
                detail=f"plan.steps[{index}] assert steps need metric, op and threshold",
            )
    sla = plan.get("sla") or {}
    if not isinstance(sla, dict):
        raise HTTPException(status_code=422, detail="plan.sla must be a mapping")
    for key, value in sla.items():
        if key in DEFAULT_SLA and not isinstance(value, (int, float)):
            raise HTTPException(status_code=422, detail=f"plan.sla.{key} must be a number")
    return plan


def _resolve_plan(body: SuiteIn | SuitePatchIn, existing: models.TestSuite | None = None):
    plan_json = body.plan_json
    plan_yaml = body.plan_yaml
    if plan_yaml:
        try:
            parsed = yaml.safe_load(plan_yaml)
        except yaml.YAMLError as exc:
            raise HTTPException(status_code=422, detail=f"invalid plan_yaml: {exc}") from None
        plan_json = validate_plan(parsed)
    elif plan_json is not None:
        plan_json = validate_plan(plan_json)
        plan_yaml = yaml.safe_dump(plan_json, sort_keys=False)
    elif existing is not None:
        plan_json, plan_yaml = existing.plan_json, existing.plan_yaml
    else:
        raise HTTPException(status_code=422, detail="plan_yaml or plan_json is required")
    sla = body.sla if body.sla is not None else (plan_json.get("sla") or {})
    if not isinstance(sla, dict):
        raise HTTPException(status_code=422, detail="sla must be a mapping")
    merged_sla = {**DEFAULT_SLA, **sla}
    return plan_yaml or "", plan_json, merged_sla


@suites_router.post("", status_code=201)
async def create_suite(
    body: SuiteIn,
    ctx: AuthContext = Depends(require_role("qa_engineer")),
    session: AsyncSession = Depends(get_session),
):
    await get_scoped_or_404(session, models.Project, body.project_id, ctx.org_id, "project")
    plan_yaml, plan_json, sla = _resolve_plan(body)
    suite = models.TestSuite(
        org_id=ctx.org_id, project_id=body.project_id, name=body.name,
        plan_yaml=plan_yaml, plan_json=plan_json, sla=sla,
    )
    session.add(suite)
    await session.flush()
    await audit(session, org_id=ctx.org_id, actor=ctx.actor, actor_type=ctx.actor_type,
                action="suite.created", entity_type="suite", entity_id=suite.id)
    await session.commit()
    await session.refresh(suite)
    return suite_dict(suite)


@suites_router.get("")
async def list_suites(
    project_id: str | None = None,
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
    ctx: AuthContext = Depends(get_auth),
    session: AsyncSession = Depends(get_session),
):
    rows = await _list(session, models.TestSuite, ctx.org_id, limit, offset,
                       project_id=project_id)
    return [suite_dict(s) for s in rows]


@suites_router.get("/{suite_id}")
async def get_suite(
    suite_id: str,
    ctx: AuthContext = Depends(get_auth),
    session: AsyncSession = Depends(get_session),
):
    suite = await get_scoped_or_404(session, models.TestSuite, suite_id, ctx.org_id, "suite")
    return suite_dict(suite)


@suites_router.patch("/{suite_id}")
async def patch_suite(
    suite_id: str,
    body: SuitePatchIn,
    ctx: AuthContext = Depends(require_role("qa_engineer")),
    session: AsyncSession = Depends(get_session),
):
    suite = await get_scoped_or_404(session, models.TestSuite, suite_id, ctx.org_id, "suite")
    if body.name is not None:
        suite.name = body.name
    if body.plan_yaml is not None or body.plan_json is not None or body.sla is not None:
        suite.plan_yaml, suite.plan_json, suite.sla = _resolve_plan(body, existing=suite)
    await audit(session, org_id=ctx.org_id, actor=ctx.actor, actor_type=ctx.actor_type,
                action="suite.updated", entity_type="suite", entity_id=suite.id)
    await session.commit()
    await session.refresh(suite)
    return suite_dict(suite)


@suites_router.delete("/{suite_id}", status_code=204)
async def delete_suite(
    suite_id: str,
    ctx: AuthContext = Depends(require_role("maintainer")),
    session: AsyncSession = Depends(get_session),
):
    suite = await get_scoped_or_404(session, models.TestSuite, suite_id, ctx.org_id, "suite")
    await audit(session, org_id=ctx.org_id, actor=ctx.actor, actor_type=ctx.actor_type,
                action="suite.deleted", entity_type="suite", entity_id=suite.id)
    await session.delete(suite)
    await session.commit()
