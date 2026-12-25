"""Multi-tenancy: org B must not see or touch org A's resources.

Every cross-tenant read/write must fail as 403 or 404 (404 preferred — it
doesn't leak existence), list endpoints must not contain the other org's
rows, and API keys minted by one org must not authenticate into another.
"""

from __future__ import annotations

import pytest

from conftest import (
    agent_headers,
    create_bench,
    create_project,
    eid,
    items,
    register_org,
    scaffold_run,
)

DENIED = (403, 404)


async def _two_orgs(client):
    alice = await register_org(client)
    bob = await register_org(client)
    ctx = await scaffold_run(client, alice)  # Alice owns bench/run/etc.
    return alice, bob, ctx


@pytest.mark.asyncio
async def test_bench_not_visible_to_other_org(client):
    alice, bob, ctx = await _two_orgs(client)
    bench_id = eid(ctx["bench"])

    resp = await client.get(f"/api/v1/benches/{bench_id}", headers=bob["headers"])
    assert resp.status_code in DENIED, resp.text

    resp = await client.get("/api/v1/benches", headers=bob["headers"])
    assert resp.status_code == 200, resp.text
    assert bench_id not in {eid(b) for b in items(resp) if b.get("id")}

    # …while Alice still sees her own bench.
    resp = await client.get("/api/v1/benches", headers=alice["headers"])
    assert resp.status_code == 200, resp.text
    assert bench_id in {eid(b) for b in items(resp) if b.get("id")}


@pytest.mark.asyncio
async def test_run_not_visible_to_other_org(client):
    alice, bob, ctx = await _two_orgs(client)
    run_id = eid(ctx["run"])

    resp = await client.get(f"/api/v1/runs/{run_id}", headers=bob["headers"])
    assert resp.status_code in DENIED, resp.text

    resp = await client.get("/api/v1/runs", headers=bob["headers"])
    assert resp.status_code == 200, resp.text
    assert run_id not in {eid(r) for r in items(resp) if r.get("id")}

    # Bundle + cancel are equally off-limits.
    resp = await client.get(f"/api/v1/runs/{run_id}/bundle", headers=bob["headers"])
    assert resp.status_code in DENIED, resp.text
    resp = await client.post(f"/api/v1/runs/{run_id}/cancel", headers=bob["headers"])
    assert resp.status_code in DENIED, resp.text


@pytest.mark.asyncio
async def test_project_firmware_suite_not_visible(client):
    alice, bob, ctx = await _two_orgs(client)
    for path, obj in (
        ("/api/v1/projects", ctx["project"]),
        ("/api/v1/firmware", ctx["fw_candidate"]),
        ("/api/v1/suites", ctx["suite"]),
    ):
        resp = await client.get(f"{path}/{eid(obj)}", headers=bob["headers"])
        assert resp.status_code in DENIED, f"{path}: {resp.status_code} {resp.text}"
        resp = await client.get(path, headers=bob["headers"])
        assert resp.status_code == 200, resp.text
        assert eid(obj) not in {eid(o) for o in items(resp) if o.get("id")}


@pytest.mark.asyncio
async def test_cannot_create_run_on_other_orgs_bench(client):
    alice, bob, ctx = await _two_orgs(client)
    resp = await client.post(
        "/api/v1/runs",
        headers={**bob["headers"], "Idempotency-Key": "cross-tenant-attempt"},
        json={
            "bench_id": eid(ctx["bench"]),
            "firmware_id": eid(ctx["fw_candidate"]),
            "suite_id": eid(ctx["suite"]),
            "trigger": "manual",
        },
    )
    assert resp.status_code in (400, 403, 404, 422), resp.text


@pytest.mark.asyncio
async def test_cannot_quarantine_release_or_fault_inject_other_org(client):
    alice, bob, ctx = await _two_orgs(client)
    bench_id = eid(ctx["bench"])
    resp = await client.post(
        f"/api/v1/benches/{bench_id}/quarantine-release",
        headers=bob["headers"],
        json={"reason": "not my bench"},
    )
    assert resp.status_code in DENIED, resp.text
    resp = await client.post(
        f"/api/v1/benches/{bench_id}/fault-injection",
        headers=bob["headers"],
        json={"fault": "brownout"},
    )
    assert resp.status_code in DENIED, resp.text


@pytest.mark.asyncio
async def test_api_keys_are_org_scoped(client):
    alice, bob, ctx = await _two_orgs(client)

    # Alice mints a key; Bob's key list must not contain it.
    resp = await client.post(
        "/api/v1/api-keys",
        headers=alice["headers"],
        json={"name": "alice-key", "scopes": ["read"]},
    )
    assert resp.status_code in (200, 201), resp.text
    alice_key_id = (resp.json() or {}).get("id")

    resp = await client.get("/api/v1/api-keys", headers=bob["headers"])
    assert resp.status_code == 200, resp.text
    bob_key_ids = {str(k.get("id")) for k in items(resp)}
    if alice_key_id is not None:
        assert str(alice_key_id) not in bob_key_ids

    # Bob cannot delete Alice's key.
    if alice_key_id is not None:
        resp = await client.delete(
            f"/api/v1/api-keys/{alice_key_id}", headers=bob["headers"]
        )
        assert resp.status_code in DENIED, resp.text


@pytest.mark.asyncio
async def test_agent_key_cannot_claim_other_orgs_run(client):
    alice, bob, ctx = await _two_orgs(client)
    # Bob's agent credentials…
    bob_project = await create_project(client, bob["headers"])
    bob_bench = await create_bench(client, bob["headers"], eid(bob_project))
    bob_agent = await agent_headers(client, bob, bob_bench)

    # …must not claim Alice's queued run via her bench.
    resp = await client.post(
        "/api/v1/agent/runs/claim",
        headers=bob_agent,
        json={"bench_id": eid(ctx["bench"])},
    )
    # Either forbidden/not-found, or an empty claim (204) — never Alice's run.
    assert resp.status_code in (200, 204, 403, 404), resp.text
    if resp.status_code == 200 and resp.content:
        claimed = resp.json() or {}
        claimed_id = str(
            claimed.get("id") or claimed.get("run_id")
            or (claimed.get("run") or {}).get("id") or ""
        )
        assert claimed_id != eid(ctx["run"]), "Bob's agent claimed Alice's run"


@pytest.mark.asyncio
async def test_unauthenticated_requests_rejected(client):
    for path in ("/api/v1/benches", "/api/v1/runs", "/api/v1/projects",
                 "/api/v1/api-keys", "/api/v1/orgs/me"):
        resp = await client.get(path)
        assert resp.status_code in (401, 403), f"{path}: {resp.status_code}"
