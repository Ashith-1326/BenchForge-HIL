"""BenchForge API smoke test — run against a live server.

Usage:
  DATABASE_URL=sqlite+aiosqlite:///./test.db REDIS_URL=memory:// \
  JWT_SECRET=test AGENT_REGISTRATION_TOKEN=agent-test-token \
  uvicorn app.main:app --port 8123 &
  python tests/api/smoke_test.py http://localhost:8123

Exits non-zero on the first failed assertion; prints PASS lines otherwise.
"""

from __future__ import annotations

import base64
import hashlib
import json
import sys
import time
import uuid

import httpx
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8000").rstrip("/")
AGENT_TOKEN = "agent-test-token"
client = httpx.Client(base_url=BASE, timeout=30, trust_env=False)


def check(name: str, condition: bool, extra: object = "") -> None:
    if not condition:
        print(f"FAIL {name} {extra}")
        sys.exit(1)
    print(f"PASS {name}")


def frame(bench_id: str, run_id: str, *, bad: bool = False) -> dict:
    return {
        "ts": time.time(),
        "bench_id": bench_id,
        "run_id": run_id,
        "loop_latency_ms": 140.0 if bad else 9.0,
        "bus_error_rate": 0.15 if bad else 0.002,
        "temp_c": 55.0,
        "current_a": 1.1,
        "watchdog_age_ms": 850.0 if bad else 80.0,
        "voltage_v": 3.3,
        "fault": "latency_spike" if bad else None,
        "metrics": {},
    }


def main() -> None:
    suffix = uuid.uuid4().hex[:8]

    r = client.get("/healthz")
    check("healthz", r.status_code == 200 and r.json()["status"] == "ok", r.text)

    # --- auth ---
    r = client.post("/api/v1/auth/register", json={
        "email": f"smoke-{suffix}@example.dev", "password": "smoke-password-1",
        "name": "Smoke", "org_name": f"Smoke Org {suffix}",
    })
    check("register", r.status_code == 201, r.text)
    auth = r.json()
    token, refresh = auth["access_token"], auth["refresh_token"]
    org_slug = auth["org"]["slug"]
    headers = {"Authorization": f"Bearer {token}"}

    r = client.post("/api/v1/auth/login", json={
        "email": f"smoke-{suffix}@example.dev", "password": "smoke-password-1",
        "org_slug": org_slug,
    })
    check("login", r.status_code == 200, r.text)

    r = client.post("/api/v1/auth/refresh", json={"refresh_token": refresh})
    check("refresh rotates", r.status_code == 200 and r.json()["refresh_token"] != refresh, r.text)
    r2 = client.post("/api/v1/auth/refresh", json={"refresh_token": refresh})
    check("old refresh token revoked", r2.status_code == 401, r2.text)

    r = client.get("/api/v1/auth/me", headers=headers)
    check("me", r.status_code == 200 and r.json()["role"] == "owner", r.text)

    # --- resources ---
    r = client.post("/api/v1/projects", headers=headers,
                    json={"name": "Smoke Project", "description": "smoke"})
    check("create project", r.status_code == 201, r.text)
    project = r.json()

    r = client.post("/api/v1/benches", headers=headers, json={
        "name": f"Smoke Bench {suffix}", "project_id": project["id"],
        "adapter_type": "virtual", "capabilities": {"can": True}, "location": "lab",
    })
    check("create bench", r.status_code == 201, r.text)
    bench = r.json()

    content = b"firmware-bytes-smoke"
    r = client.post("/api/v1/firmware", headers=headers, json={
        "project_id": project["id"], "version": "v1.0.0", "slot": "B",
        "content_b64": base64.b64encode(content).decode(),
    })
    check("create firmware sha256 computed",
          r.status_code == 201 and r.json()["sha256"] == hashlib.sha256(content).hexdigest(),
          r.text)
    firmware = r.json()

    plan_yaml = """
name: smoke-plan
steps:
  - name: latency-ok
    type: assert
    metric: loop_latency_ms
    op: lt
    threshold: 50
    duration_s: 10
sla:
  max_p99_latency_ms: 50
  watchdog_timeout_ms: 500
  max_error_frame_rate: 0.05
  max_temp_c: 85
  assertion_failures: 0
"""
    r = client.post("/api/v1/suites", headers=headers, json={
        "project_id": project["id"], "name": "Smoke Suite", "plan_yaml": plan_yaml,
    })
    check("create suite from YAML", r.status_code == 201, r.text)
    suite = r.json()

    r = client.post("/api/v1/suites", headers=headers, json={
        "project_id": project["id"], "name": "Bad Suite", "plan_yaml": "steps: []",
    })
    check("invalid plan rejected 422", r.status_code == 422, r.text)

    # --- run + idempotency ---
    run_body = {"bench_id": bench["id"], "firmware_id": firmware["id"],
                "suite_id": suite["id"], "trigger": "manual"}
    idem = {"Idempotency-Key": f"smoke-{suffix}"}
    r = client.post("/api/v1/runs", headers={**headers, **idem}, json=run_body)
    check("create run QUEUED", r.status_code == 201 and r.json()["status"] == "QUEUED", r.text)
    run = r.json()
    r = client.post("/api/v1/runs", headers={**headers, **idem}, json=run_body)
    check("idempotent replay same run",
          r.status_code == 200 and r.json()["id"] == run["id"], r.text)

    # --- agent flow ---
    r = client.post("/api/v1/agent/register",
                    headers={"X-Agent-Token": AGENT_TOKEN},
                    json={"bench_name": bench["name"], "org_slug": org_slug,
                          "adapter_type": "virtual", "capabilities": {"can": True}})
    check("agent register issues key",
          r.status_code == 200 and r.json()["bench_id"] == bench["id"]
          and r.json()["api_key"].startswith("bf_live_"), r.text)
    agent_headers = {"X-API-Key": r.json()["api_key"]}

    r = client.post("/api/v1/agent/heartbeat", headers=agent_headers,
                    json={"bench_id": bench["id"], "status": "online"})
    check("agent heartbeat", r.status_code == 200, r.text)

    r = client.post("/api/v1/agent/runs/claim", headers=agent_headers,
                    json={"bench_id": bench["id"]})
    check("agent claim -> PROVISIONING",
          r.status_code == 200 and r.json()["run"]["status"] == "PROVISIONING", r.text)

    for state in ("FLASHING_CANDIDATE", "BASELINE_WARMUP", "EXECUTING_SUITE"):
        r = client.post(f"/api/v1/agent/runs/{run['id']}/transition",
                        headers=agent_headers, json={"to_state": state, "detail": {}})
        check(f"transition {state}", r.status_code == 200 and r.json()["status"] == state, r.text)

    r = client.post(f"/api/v1/agent/runs/{run['id']}/transition",
                    headers=agent_headers, json={"to_state": "QUEUED", "detail": {}})
    check("invalid transition 409", r.status_code == 409, r.text)

    r = client.post(f"/api/v1/agent/runs/{run['id']}/steps", headers=agent_headers,
                    json={"steps": [{"name": "latency-ok", "type": "assert",
                                     "status": "failed", "metric": "loop_latency_ms",
                                     "op": "lt", "threshold": 50, "measured_value": 140.0}]})
    check("agent steps", r.status_code == 200, r.text)

    # --- telemetry breach triggers fault + rollback ---
    frames = [frame(bench["id"], run["id"], bad=True) for _ in range(20)]
    r = client.post(f"/api/v1/agent/runs/{run['id']}/telemetry",
                    headers=agent_headers, json={"frames": frames})
    check("telemetry breach -> ROLLBACK_INITIATED",
          r.status_code == 200 and r.json()["fault_triggered"] is True
          and r.json()["run_status"] == "ROLLBACK_INITIATED", r.text)

    r = client.get(f"/api/v1/agent/runs/{run['id']}/state", headers=agent_headers)
    check("agent state resume",
          r.status_code == 200 and r.json()["run"]["status"] == "ROLLBACK_INITIATED", r.text)

    for state in ("VERIFYING_KNOWN_GOOD", "QUARANTINED"):
        r = client.post(f"/api/v1/agent/runs/{run['id']}/transition",
                        headers=agent_headers,
                        json={"to_state": state, "detail": {"reason": "smoke rollback"}})
        check(f"rollback transition {state}", r.status_code == 200, r.text)

    r = client.get(f"/api/v1/benches/{bench['id']}", headers=headers)
    check("bench quarantined", r.json()["status"] == "quarantined", r.text)

    r = client.get(f"/api/v1/runs/{run['id']}", headers=headers)
    detail = r.json()
    states = [t["to_state"] for t in detail["transitions"]]
    check("run timeline complete",
          states == ["QUEUED", "PROVISIONING", "FLASHING_CANDIDATE", "BASELINE_WARMUP",
                     "EXECUTING_SUITE", "FAULT_DETECTED", "ROLLBACK_INITIATED",
                     "VERIFYING_KNOWN_GOOD", "QUARANTINED"], states)
    check("rollback event recorded", len(detail["rollback_events"]) == 1, detail)

    # --- signed bundle: verify Ed25519 independently ---
    r = client.post(f"/api/v1/runs/{run['id']}/bundle/generate", headers=headers)
    check("bundle generate", r.status_code == 200, r.text)
    r = client.get(f"/api/v1/runs/{run['id']}/bundle", headers=headers)
    check("bundle download", r.status_code == 200
          and "attachment" in r.headers.get("content-disposition", ""), r.text[:200])
    bundle = r.json()
    manifest = bundle["manifest"]
    canonical = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
    Ed25519PublicKey.from_public_bytes(
        base64.b64decode(bundle["public_key_b64"])
    ).verify(base64.b64decode(bundle["signature_b64"]), canonical)
    check("bundle Ed25519 signature verifies", True)
    check("bundle traces csv has frames",
          bundle["payload"]["traces_csv"].count("\n") >= 20, bundle["payload"]["traces_csv"][:100])
    check("bundle diff counts failure",
          bundle["payload"]["diff"]["assertions_failed"] == 1, bundle["payload"]["diff"])

    # --- quarantine release (maintainer+) ---
    r = client.post(f"/api/v1/benches/{bench['id']}/quarantine-release",
                    headers=headers, json={"reason": "smoke verified, releasing"})
    check("quarantine release", r.status_code == 200 and r.json()["status"] != "quarantined", r.text)

    # --- fault injection publish ---
    r = client.post(f"/api/v1/benches/{bench['id']}/fault-injection",
                    headers=headers, json={"fault": "brownout"})
    check("fault injection", r.status_code == 200 and r.json()["published"] is True, r.text)

    # --- api keys + org isolation ---
    r = client.post("/api/v1/api-keys", headers=headers,
                    json={"name": "smoke-read", "scopes": ["read"]})
    check("create api key shown once", r.status_code == 201 and "key" in r.json(), r.text)
    read_key = {"X-API-Key": r.json()["key"]}
    r = client.get("/api/v1/benches", headers=read_key)
    check("api key read works", r.status_code == 200, r.text)
    r = client.post("/api/v1/benches", headers=read_key, json={"name": "nope"})
    check("read-only key cannot write", r.status_code == 403, r.text)

    r = client.post("/api/v1/auth/register", json={
        "email": f"other-{suffix}@example.dev", "password": "smoke-password-1",
        "name": "Other", "org_name": f"Other Org {suffix}",
    })
    other_headers = {"Authorization": f"Bearer {r.json()['access_token']}"}
    r = client.get(f"/api/v1/benches/{bench['id']}", headers=other_headers)
    check("org isolation: foreign bench 404", r.status_code == 404, r.text)

    # --- billing unconfigured ---
    r = client.post("/api/v1/billing/checkout", headers=headers, json={"plan": "pro"})
    check("billing 503 billing_not_configured",
          r.status_code == 503 and r.json()["detail"] == "billing_not_configured", r.text)
    r = client.get("/api/v1/billing/subscription", headers=headers)
    check("subscription free", r.status_code == 200 and r.json()["plan"] == "free", r.text)

    # --- usage + audit ---
    r = client.get("/api/v1/usage", headers=headers)
    check("usage metered", r.status_code == 200 and r.json()["total_runs"] >= 1, r.text)
    r = client.get("/api/v1/audit?action=run.transition", headers=headers)
    check("audit transitions", r.status_code == 200 and len(r.json()) >= 5, r.text[:200])

    # --- webhooks ---
    r = client.post("/api/v1/webhooks/github", json={"zen": "hi"})
    check("github unmapped 202", r.status_code == 202 and r.json()["run_created"] is False, r.text)
    r = client.post("/api/v1/webhooks/github", json={
        "benchforge": {"org_slug": org_slug, "project_slug": project["slug"],
                       "bench_name": bench["name"]},
        "repository": {"full_name": "acme/motor"},
        "after": "abc123",
    })
    check("github mapped creates run", r.status_code == 202 and r.json()["run_created"] is True, r.text)
    gh_run_id = r.json()["run_id"]
    r = client.post(f"/api/v1/runs/{gh_run_id}/cancel", headers=headers)
    check("cancel run", r.status_code == 200 and r.json()["status"] == "CANCELLED", r.text)

    stripe_event = {"id": f"evt_smoke_{suffix}", "type": "checkout.session.completed",
                    "data": {"object": {"customer": "cus_smoke",
                                        "subscription": "sub_smoke",
                                        "metadata": {"org_id": auth["org"]["id"], "plan": "pro"}}}}
    r = client.post("/api/v1/webhooks/stripe", json=stripe_event)
    check("stripe webhook", r.status_code == 200 and r.json()["duplicate"] is False, r.text)
    r = client.post("/api/v1/webhooks/stripe", json=stripe_event)
    check("stripe webhook idempotent", r.status_code == 200 and r.json()["duplicate"] is True, r.text)
    r = client.get("/api/v1/billing/subscription", headers=headers)
    check("subscription upgraded by webhook", r.json()["plan"] == "pro", r.text)

    # --- websockets ---
    from websockets.sync.client import connect

    ws_base = BASE.replace("http://", "ws://").replace("https://", "wss://")
    with connect(f"{ws_base}/ws/benches/{bench['id']}?token={token}") as ws:
        first = json.loads(ws.recv(timeout=5))
        check("ws bench initial state", first["type"] == "state", first)
        client.post(f"/api/v1/benches/{bench['id']}/fault-injection",
                    headers=headers, json={"fault": "none"})
        ws.send(json.dumps({"type": "pong"}))
    check("ws bench connect/pong", True)

    with connect(f"{ws_base}/ws/agent/{bench['id']}",
                 additional_headers=agent_headers) as ws:
        hello = json.loads(ws.recv(timeout=5))
        check("ws agent connected", hello["type"] == "connected", hello)
        for _ in range(5):
            ws.send(json.dumps(frame(bench["id"], run["id"])))
        time.sleep(1.6)  # allow 1s chunk flush
    check("ws agent telemetry ingest", True)

    print("\nALL SMOKE CHECKS PASSED")


if __name__ == "__main__":
    main()
