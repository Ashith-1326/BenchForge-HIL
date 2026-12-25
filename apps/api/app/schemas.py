"""Pydantic v2 request schemas."""

from __future__ import annotations

import re
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def _check_email(value: str) -> str:
    value = value.strip().lower()
    if not EMAIL_RE.match(value):
        raise ValueError("invalid email address")
    return value


class RegisterIn(BaseModel):
    email: str
    password: str = Field(min_length=8, max_length=256)
    name: str = ""
    org_name: str = Field(min_length=1, max_length=200)

    _email = field_validator("email")(_check_email)


class LoginIn(BaseModel):
    email: str
    password: str
    org_slug: str | None = None

    _email = field_validator("email")(_check_email)


class RefreshIn(BaseModel):
    refresh_token: str


class OrgPatchIn(BaseModel):
    name: str | None = None
    slug: str | None = None


class MemberIn(BaseModel):
    email: str
    role: Literal["owner", "maintainer", "qa_engineer", "viewer"] = "viewer"
    name: str = ""
    password: str | None = None  # required only when creating a brand-new user

    _email = field_validator("email")(_check_email)


class ProjectIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    slug: str | None = None
    description: str = ""


class ProjectPatchIn(BaseModel):
    name: str | None = None
    slug: str | None = None
    description: str | None = None


class BenchIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    project_id: str | None = None
    adapter_type: str = "virtual"
    capabilities: dict[str, Any] = Field(default_factory=dict)
    location: str = ""
    status: Literal["online", "offline", "quarantined", "busy"] | None = None


class BenchPatchIn(BaseModel):
    name: str | None = None
    project_id: str | None = None
    adapter_type: str | None = None
    capabilities: dict[str, Any] | None = None
    location: str | None = None
    status: Literal["online", "offline", "quarantined", "busy"] | None = None
    active_firmware_id: str | None = None
    last_known_good_firmware_id: str | None = None


class QuarantineReleaseIn(BaseModel):
    reason: str = Field(min_length=1, max_length=2000)


class FaultInjectionIn(BaseModel):
    fault: Literal["brownout", "bus_off", "latency_spike", "sensor_stuck", "none"]


class FirmwareIn(BaseModel):
    project_id: str
    version: str = Field(min_length=1, max_length=100)
    slot: Literal["A", "B"] = "A"
    sha256: str = ""
    artifact_uri: str = ""
    notes: str = ""
    content_b64: str | None = None  # when given, sha256 is computed server-side


class FirmwarePatchIn(BaseModel):
    version: str | None = None
    slot: Literal["A", "B"] | None = None
    sha256: str | None = None
    artifact_uri: str | None = None
    notes: str | None = None


class SuiteIn(BaseModel):
    project_id: str
    name: str = Field(min_length=1, max_length=200)
    plan_yaml: str = ""
    plan_json: dict[str, Any] | None = None
    sla: dict[str, Any] | None = None


class SuitePatchIn(BaseModel):
    name: str | None = None
    plan_yaml: str | None = None
    plan_json: dict[str, Any] | None = None
    sla: dict[str, Any] | None = None


class RunIn(BaseModel):
    bench_id: str
    firmware_id: str
    suite_id: str
    trigger: str = "manual"


class ApiKeyIn(BaseModel):
    name: str = ""
    scopes: list[Literal["read", "write", "agent", "admin"]] = Field(
        default_factory=lambda: ["read"]
    )
    role: Literal["owner", "maintainer", "qa_engineer", "viewer", "agent"] | None = None
    bench_id: str | None = None


class CheckoutIn(BaseModel):
    plan: str = "pro"
    success_url: str | None = None
    cancel_url: str | None = None


class PortalIn(BaseModel):
    return_url: str | None = None


class AgentRegisterIn(BaseModel):
    bench_name: str = Field(min_length=1, max_length=200)
    capabilities: dict[str, Any] = Field(default_factory=dict)
    adapter_type: str = "virtual"
    org_slug: str | None = None
    project_slug: str | None = None
    location: str = ""


class AgentHeartbeatIn(BaseModel):
    bench_id: str
    status: str = "online"


class AgentClaimIn(BaseModel):
    bench_id: str


class AgentTransitionIn(BaseModel):
    to_state: str
    detail: dict[str, Any] = Field(default_factory=dict)


class AgentStepIn(BaseModel):
    name: str
    type: str = "assert"
    status: str = "pending"
    sequence: int = 0
    metric: str | None = None
    op: str | None = None
    threshold: Any = None
    measured_value: float | None = None
    detail: dict[str, Any] = Field(default_factory=dict)


class AgentStepsIn(BaseModel):
    steps: list[AgentStepIn]


class TelemetryIn(BaseModel):
    frames: list[dict[str, Any]] = Field(default_factory=list)
    bench_id: str | None = None
