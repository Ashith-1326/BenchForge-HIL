"""Root integration-test harness for BenchForge HIL.

These tests import the REAL FastAPI app from apps/api and drive it in-process
over httpx ASGITransport — no server, no Postgres, no Redis needed:

    DATABASE_URL = sqlite+aiosqlite:///<tmp>/benchforge-test.db
    REDIS_URL    = memory://

Env is set BEFORE the app is imported, because settings are typically read
at import time. The contract these tests are written against is
packages/contracts/CONTRACTS.md (locked). Where the contract leaves a shape
open (list envelope, key field name, canonical-JSON flavour), helpers here
accept the plausible variants so integration fixes land in one place.

Run (from repo root):
    pip install -r apps/api/requirements.txt   # the API's own deps
    pip install -r tests/requirements.txt      # pytest/httpx/etc.
    python -m pytest tests/ -v

Stripe signature mode: by default STRIPE_WEBHOOK_SECRET is empty, so the
unsigned-accepted + dedupe path is exercised. Export a real-looking
STRIPE_WEBHOOK_SECRET before running pytest to exercise the
signature-required path instead (see test_stripe_webhook.py).
"""

from __future__ import annotations

import base64
import hashlib
import os
import sys
import tempfile
import uuid
from pathlib import Path

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient

REPO_ROOT = Path(__file__).resolve().parents[1]
API_DIR = REPO_ROOT / "apps" / "api"

# ── Environment (must precede app import) ───────────────────────────────────
_TEST_DB = Path(tempfile.mkdtemp(prefix="benchforge-tests-")) / "benchforge-test.db"

os.environ.setdefault("DATABASE_URL", f"sqlite+aiosqlite:///{_TEST_DB}")
os.environ.setdefault("REDIS_URL", "memory://")
os.environ.setdefault("JWT_SECRET", "test-jwt-secret-not-for-production")
os.environ.setdefault("JWT_ACCESS_MINUTES", "30")
os.environ.setdefault("AGENT_REGISTRATION_TOKEN", "test-agent-registration-token")
# Deterministic, test-only Ed25519 seed so bundle signatures are stable.
os.environ.setdefault(
    "BUNDLE_SIGNING_PRIVATE_KEY",
    base64.b64encode(bytes(range(32))).decode(),
)
# Empty unless the runner exports one (signature-required test mode).
os.environ.setdefault("STRIPE_SECRET_KEY", "")
os.environ.setdefault("STRIPE_WEBHOOK_SECRET", "")
os.environ.setdefault("STRIPE_PRICE_ID", "")
os.environ.setdefault("CORS_ORIGINS", "http://localhost:3000")

AGENT_REGISTRATION_TOKEN = os.environ["AGENT_REGISTRATION_TOKEN"]
STRIPE_WEBHOOK_SECRET = os.environ.get("STRIPE_WEBHOOK_SECRET", "")

# ── Import the real app ─────────────────────────────────────────────────────
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

try:
    from app.main import app  # canonical layout: apps/api/app/main.py
except ImportError:  # pragma: no cover - layout fallbacks for integration
    try:
        from main import app  # type: ignore[no-redef]
    except ImportError:
        from app import app  # type: ignore[no-redef]


# ── Client fixture ──────────────────────────────────────────────────────────
@pytest_asyncio.fixture
async def client():
    """AsyncClient bound to the app, with lifespan (startup) executed.

    ASGITransport alone does not run FastAPI startup handlers, and table
    creation / redis init usually live there — so enter the router lifespan
    explicitly when available.
    """
    # API expects Alembic to own schema in prod; tests create it directly.
    from app.db import engine
    from app.models import Base
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as c:
        lifespan = getattr(app.router, "lifespan_context", None)
        if lifespan is not None:
            async with lifespan(app):
                yield c
        else:  # pragma: no cover
            yield c


# ── Shape-tolerant extraction helpers ───────────────────────────────────────
def body(resp) -> dict | list:
    try:
        return resp.json()
    except Exception:
        return {"raw": resp.text}


def entity(resp, *keys: str) -> dict:
    """Unwrap {data:{…}} / {item:{…}} / {<key>:{…}} envelopes to the object."""
    data = body(resp)
    if isinstance(data, dict):
        for key in (*keys, "data", "item", "result"):
            inner = data.get(key)
            if isinstance(inner, dict) and ("id" in inner or keys):
                return inner
        return data
    return {}


def items(resp) -> list[dict]:
    """Unwrap a list endpoint: bare list or {items|data|results:[…]}."""
    data = body(resp)
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        for key in ("items", "data", "results"):
            if isinstance(data.get(key), list):
                return data[key]
    return []


def eid(obj: dict) -> str:
    assert isinstance(obj, dict) and obj.get("id") is not None, f"no id in {obj!r}"
    return str(obj["id"])


def unique(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:10]}"


# ── Domain helpers (the contract, in code) ──────────────────────────────────
async def register_org(client: AsyncClient, org_name: str | None = None) -> dict:
    """POST /auth/register → {headers, access_token, refresh_token, user, org}."""
    slug = unique("org")
    resp = await client.post(
        "/api/v1/auth/register",
        json={
            "email": f"{unique('user')}@example.com",
            "password": "test-password-123",
            "name": "Test Owner",
            "org_name": org_name or slug,
        },
    )
    assert resp.status_code in (200, 201), resp.text
    data = body(resp)
    assert isinstance(data, dict) and data.get("access_token"), data
    return {
        "headers": {"Authorization": f"Bearer {data['access_token']}"},
        "access_token": data["access_token"],
        "refresh_token": data.get("refresh_token"),
        "user": data.get("user") or {},
        "org": data.get("org") or {},
        "raw": data,
    }


async def create_project(client: AsyncClient, headers: dict) -> dict:
    resp = await client.post(
        "/api/v1/projects",
        headers=headers,
        json={
            "name": unique("project"),
            "slug": unique("proj"),
            "description": "integration-test project",
        },
    )
    assert resp.status_code in (200, 201), resp.text
    return entity(resp, "project")


async def create_bench(
    client: AsyncClient, headers: dict, project_id: str, name: str | None = None
) -> dict:
    resp = await client.post(
        "/api/v1/benches",
        headers=headers,
        json={
            "name": name or unique("bench"),
            "project_id": project_id,
            "adapter_type": "virtual",
            "capabilities": {"slots": ["A", "B"], "telemetry_hz": 20},
            "location": "lab-1",
        },
    )
    assert resp.status_code in (200, 201), resp.text
    return entity(resp, "bench")


async def create_firmware(
    client: AsyncClient,
    headers: dict,
    project_id: str,
    version: str,
    slot: str,
    content: bytes | None = None,
) -> dict:
    content = content or f"firmware-{version}-{slot}".encode()
    resp = await client.post(
        "/api/v1/firmware",
        headers=headers,
        json={
            "project_id": project_id,
            "version": version,
            "slot": slot,
            "sha256": hashlib.sha256(content).hexdigest(),
            "content_b64": base64.b64encode(content).decode(),
            "artifact_uri": f"local://firmware/{version}-{slot}.bin",
            "notes": f"test firmware {version} slot {slot}",
        },
    )
    assert resp.status_code in (200, 201), resp.text
    fw = entity(resp, "firmware")
    fw.setdefault("_content", content)  # local bookkeeping, not from API
    return fw


SLA = {
    "max_p99_latency_ms": 50,
    "watchdog_timeout_ms": 1000,
    "max_error_frame_rate": 0.01,
    "max_temp_c": 85,
    "assertion_failures": 0,
}

PLAN_YAML = """\
name: smoke-suite
steps:
  - name: loop-latency
    type: measure
    metric: loop_latency_ms
    op: lt
    threshold: 50
    duration_s: 2
  - name: temp-ok
    type: assert
    metric: temp_c
    op: lt
    threshold: 85
sla:
  max_p99_latency_ms: 50
  watchdog_timeout_ms: 1000
  max_error_frame_rate: 0.01
  max_temp_c: 85
  assertion_failures: 0
"""

PLAN_JSON = {
    "name": "smoke-suite",
    "steps": [
        {
            "name": "loop-latency",
            "type": "measure",
            "metric": "loop_latency_ms",
            "op": "lt",
            "threshold": 50,
            "duration_s": 2,
        },
        {
            "name": "temp-ok",
            "type": "assert",
            "metric": "temp_c",
            "op": "lt",
            "threshold": 85,
        },
    ],
    "sla": SLA,
}


async def create_suite(client: AsyncClient, headers: dict, project_id: str) -> dict:
    resp = await client.post(
        "/api/v1/suites",
        headers=headers,
        json={
            "project_id": project_id,
            "name": unique("suite"),
            "plan_yaml": PLAN_YAML,
            "plan_json": PLAN_JSON,
            "sla": SLA,
        },
    )
    assert resp.status_code in (200, 201), resp.text
    return entity(resp, "suite")


async def create_run(
    client: AsyncClient,
    headers: dict,
    bench_id: str,
    firmware_id: str,
    suite_id: str,
    idempotency_key: str | None = None,
) -> dict:
    resp = await client.post(
        "/api/v1/runs",
        headers={**headers, "Idempotency-Key": idempotency_key or str(uuid.uuid4())},
        json={
            "bench_id": bench_id,
            "firmware_id": firmware_id,
            "suite_id": suite_id,
            "trigger": "manual",
        },
    )
    assert resp.status_code in (200, 201), resp.text
    return entity(resp, "run")


async def scaffold_run(client: AsyncClient, account: dict) -> dict:
    """org → project → bench → firmware A/B → suite → QUEUED run."""
    headers = account["headers"]
    project = await create_project(client, headers)
    bench = await create_bench(client, headers, eid(project))
    fw_good = await create_firmware(client, headers, eid(project), "1.0.0", "A")
    fw_candidate = await create_firmware(client, headers, eid(project), "1.1.0", "B")
    suite = await create_suite(client, headers, eid(project))
    # Best-effort: point the bench at its last-known-good image so rollback
    # has a target. Not every build exposes this PATCH field; a failure here
    # must not mask the behaviour under test.
    await client.patch(
        f"/api/v1/benches/{eid(bench)}",
        headers=headers,
        json={
            "active_firmware_id": eid(fw_good),
            "last_known_good_firmware_id": eid(fw_good),
        },
    )
    run = await create_run(
        client, headers, eid(bench), eid(fw_candidate), eid(suite)
    )
    return {
        "project": project,
        "bench": bench,
        "fw_good": fw_good,
        "fw_candidate": fw_candidate,
        "suite": suite,
        "run": run,
    }


async def agent_headers(
    client: AsyncClient, account: dict, bench: dict
) -> dict:
    """Obtain agent credentials the way a real bench does.

    Preferred: POST /agent/register with the shared X-Agent-Token (returns a
    scoped api_key). Fallback: owner mints an API key with the `agent` scope.
    Either way the result is an X-API-Key header dict.
    """
    org_slug = (account.get("org") or {}).get("slug")
    resp = await client.post(
        "/api/v1/agent/register",
        headers={"X-Agent-Token": AGENT_REGISTRATION_TOKEN},
        json={
            "bench_name": bench.get("name"),
            "capabilities": {"slots": ["A", "B"], "telemetry_hz": 20},
            "adapter_type": "virtual",
            "org_slug": org_slug,
        },
    )
    if resp.status_code in (200, 201):
        data = body(resp)
        if isinstance(data, dict):
            key = data.get("api_key") or data.get("key")
            if key:
                return {"X-API-Key": key}

    resp = await client.post(
        "/api/v1/api-keys",
        headers=account["headers"],
        json={"name": unique("agent-key"), "scopes": ["agent", "read", "write"]},
    )
    assert resp.status_code in (200, 201), resp.text
    data = body(resp)
    key = None
    if isinstance(data, dict):
        key = (
            data.get("key")
            or data.get("api_key")
            or data.get("secret")
            or data.get("plain_key")
            or (data.get("api_key_record") or {}).get("key")
        )
    assert key, f"no plaintext key in api-keys response: {data!r}"
    assert str(key).startswith("bf_live_"), f"key missing bf_live_ prefix: {key!r}"
    return {"X-API-Key": key}


async def claim_run(client: AsyncClient, a_headers: dict, bench_id: str):
    """POST /agent/runs/claim → response (200 assignment or 204 empty)."""
    return await client.post(
        "/api/v1/agent/runs/claim", headers=a_headers, json={"bench_id": bench_id}
    )


async def transition(
    client: AsyncClient,
    a_headers: dict,
    run_id: str,
    to_state: str,
    detail: dict | None = None,
):
    return await client.post(
        f"/api/v1/agent/runs/{run_id}/transition",
        headers=a_headers,
        json={"to_state": to_state, "detail": detail or {}},
    )


async def drive(
    client: AsyncClient,
    a_headers: dict,
    run_id: str,
    states: list[str],
) -> None:
    """Walk a run through `states`, asserting every hop is accepted."""
    for state in states:
        resp = await transition(client, a_headers, run_id, state)
        assert resp.status_code in (200, 201), (
            f"transition -> {state} rejected: {resp.status_code} {resp.text}"
        )


async def get_run(client: AsyncClient, headers: dict, run_id: str) -> dict:
    resp = await client.get(f"/api/v1/runs/{run_id}", headers=headers)
    assert resp.status_code == 200, resp.text
    return entity(resp, "run")


def run_status(run: dict) -> str:
    return str(run.get("status") or run.get("state") or "").upper()
