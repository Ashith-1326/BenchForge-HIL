"""Serializers, slug/audit helpers shared by routers."""

from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app import models


def iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:  # SQLite returns naive datetimes; we always store UTC
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


def slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.strip().lower()).strip("-")
    return slug or "org"


async def audit(
    session: AsyncSession,
    *,
    org_id: str | None,
    actor: str,
    actor_type: str = "user",
    action: str,
    entity_type: str = "",
    entity_id: str | None = None,
    detail: dict | None = None,
) -> models.AuditLog:
    entry = models.AuditLog(
        org_id=org_id,
        actor=actor,
        actor_type=actor_type,
        action=action,
        entity_type=entity_type,
        entity_id=str(entity_id) if entity_id is not None else None,
        detail=detail or {},
    )
    session.add(entry)
    return entry


def org_dict(org: models.Org) -> dict[str, Any]:
    return {
        "id": org.id,
        "name": org.name,
        "slug": org.slug,
        "plan": org.plan,
        "created_at": iso(org.created_at),
        "updated_at": iso(org.updated_at),
    }


def user_dict(user: models.User, role: str | None = None) -> dict[str, Any]:
    data: dict[str, Any] = {
        "id": user.id,
        "email": user.email,
        "name": user.name,
        "created_at": iso(user.created_at),
    }
    if role is not None:
        data["role"] = role
    return data


def project_dict(p: models.Project) -> dict[str, Any]:
    return {
        "id": p.id,
        "org_id": p.org_id,
        "name": p.name,
        "slug": p.slug,
        "description": p.description,
        "created_at": iso(p.created_at),
        "updated_at": iso(p.updated_at),
    }


def bench_dict(b: models.Bench) -> dict[str, Any]:
    return {
        "id": b.id,
        "org_id": b.org_id,
        "project_id": b.project_id,
        "name": b.name,
        "status": b.status,
        "adapter_type": b.adapter_type,
        "capabilities": b.capabilities or {},
        "location": b.location,
        "last_heartbeat_at": iso(b.last_heartbeat_at),
        "active_firmware_id": b.active_firmware_id,
        "last_known_good_firmware_id": b.last_known_good_firmware_id,
        "quarantine_reason": b.quarantine_reason,
        "created_at": iso(b.created_at),
        "updated_at": iso(b.updated_at),
    }


def firmware_dict(f: models.FirmwareRelease) -> dict[str, Any]:
    return {
        "id": f.id,
        "org_id": f.org_id,
        "project_id": f.project_id,
        "version": f.version,
        "slot": f.slot,
        "sha256": f.sha256,
        "artifact_uri": f.artifact_uri,
        "notes": f.notes,
        "created_at": iso(f.created_at),
        "updated_at": iso(f.updated_at),
    }


def suite_dict(s: models.TestSuite) -> dict[str, Any]:
    return {
        "id": s.id,
        "org_id": s.org_id,
        "project_id": s.project_id,
        "name": s.name,
        "plan_yaml": s.plan_yaml,
        "plan_json": s.plan_json or {},
        "sla": s.sla or {},
        "created_at": iso(s.created_at),
        "updated_at": iso(s.updated_at),
    }


def run_dict(r: models.TestRun) -> dict[str, Any]:
    return {
        "id": r.id,
        "org_id": r.org_id,
        "bench_id": r.bench_id,
        "firmware_id": r.firmware_id,
        "suite_id": r.suite_id,
        "trigger": r.trigger,
        "status": r.status,
        "created_by": r.created_by,
        "started_at": iso(r.started_at),
        "finished_at": iso(r.finished_at),
        "detail": r.detail or {},
        "created_at": iso(r.created_at),
        "updated_at": iso(r.updated_at),
    }


def step_dict(s: models.RunStep) -> dict[str, Any]:
    return {
        "id": s.id,
        "org_id": s.org_id,
        "run_id": s.run_id,
        "sequence": s.sequence,
        "name": s.name,
        "type": s.type,
        "status": s.status,
        "metric": s.metric,
        "op": s.op,
        "threshold": s.threshold,
        "measured_value": s.measured_value,
        "detail": s.detail or {},
        "started_at": iso(s.started_at),
        "finished_at": iso(s.finished_at),
        "created_at": iso(s.created_at),
        "updated_at": iso(s.updated_at),
    }


def transition_dict(t: models.RunTransition) -> dict[str, Any]:
    return {
        "id": t.id,
        "org_id": t.org_id,
        "run_id": t.run_id,
        "from_state": t.from_state,
        "to_state": t.to_state,
        "at": iso(t.at),
        "detail": t.detail or {},
    }


def rollback_dict(e: models.RollbackEvent) -> dict[str, Any]:
    return {
        "id": e.id,
        "event": "rollback",
        "org_id": e.org_id,
        "run_id": e.run_id,
        "bench_id": e.bench_id,
        "from_firmware_id": e.from_firmware_id,
        "to_firmware_id": e.to_firmware_id,
        "reason": e.reason,
        "status": e.status,
        "detail": e.detail or {},
        "created_at": iso(e.created_at),
        "updated_at": iso(e.updated_at),
    }


def audit_dict(a: models.AuditLog) -> dict[str, Any]:
    return {
        "id": a.id,
        "org_id": a.org_id,
        "actor": a.actor,
        "actor_type": a.actor_type,
        "action": a.action,
        "entity_type": a.entity_type,
        "entity_id": a.entity_id,
        "detail": a.detail or {},
        "created_at": iso(a.created_at),
    }
