"""Run state machine: legal paths accepted, illegal hops rejected.

Contract states:
  QUEUED, PROVISIONING, FLASHING_CANDIDATE, BASELINE_WARMUP,
  EXECUTING_SUITE, FAULT_DETECTED, ROLLBACK_INITIATED,
  VERIFYING_KNOWN_GOOD, QUARANTINED, PASSED, ROLLBACK_FAILED, CANCELLED

Legal happy path:  QUEUED → PROVISIONING → FLASHING_CANDIDATE →
                   BASELINE_WARMUP → EXECUTING_SUITE → PASSED
Legal fault path:  … EXECUTING_SUITE → FAULT_DETECTED →
                   ROLLBACK_INITIATED → VERIFYING_KNOWN_GOOD → QUARANTINED
                   (exercised end-to-end in test_e2e_rollback_bundle.py)

Illegal hops must be rejected with 400/409/422 and must NOT move the run.
"""

from __future__ import annotations

import pytest

from conftest import (
    agent_headers,
    claim_run,
    drive,
    eid,
    get_run,
    register_org,
    run_status,
    scaffold_run,
    transition,
)

HAPPY_PATH = [
    "PROVISIONING",  # idempotent replay: claim already moved run here
    "FLASHING_CANDIDATE",
    "BASELINE_WARMUP",
    "EXECUTING_SUITE",
    "PASSED",
]

REJECTED = (400, 409, 422)


async def _claimed_run(client):
    account = await register_org(client)
    ctx = await scaffold_run(client, account)
    a_headers = await agent_headers(client, account, ctx["bench"])
    resp = await claim_run(client, a_headers, eid(ctx["bench"]))
    assert resp.status_code in (200, 201), resp.text
    return account, ctx, a_headers


@pytest.mark.asyncio
async def test_healthz(client):
    resp = await client.get("/healthz")
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data.get("status") in ("ok", "healthy", "up"), data


@pytest.mark.asyncio
async def test_new_run_starts_queued(client):
    account = await register_org(client)
    ctx = await scaffold_run(client, account)
    run = await get_run(client, account["headers"], eid(ctx["run"]))
    assert run_status(run) == "QUEUED", run


@pytest.mark.asyncio
async def test_happy_path_transitions(client):
    account, ctx, a_headers = await _claimed_run(client)
    run_id = eid(ctx["run"])
    await drive(client, a_headers, run_id, HAPPY_PATH)
    run = await get_run(client, account["headers"], run_id)
    assert run_status(run) == "PASSED", run
    # Transitions are persisted and exposed on the run detail.
    transitions = run.get("transitions") or []
    seen = [str(t.get("to_state", "")).upper() for t in transitions]
    for state in HAPPY_PATH:
        assert state in seen, f"{state} missing from transitions {seen}"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "illegal",
    [
        "PASSED",            # cannot pass before executing
        "EXECUTING_SUITE",   # cannot skip provisioning/flashing
        "BASELINE_WARMUP",  # claim already moved run to PROVISIONING
        "ROLLBACK_INITIATED",
        "QUARANTINED",
        "VERIFYING_KNOWN_GOOD",
    ],
)
async def test_illegal_jump_from_provisioning_rejected(client, illegal):
    account, ctx, a_headers = await _claimed_run(client)
    run_id = eid(ctx["run"])
    resp = await transition(client, a_headers, run_id, illegal)
    assert resp.status_code in REJECTED, (
        f"PROVISIONING -> {illegal} should be rejected, got "
        f"{resp.status_code}: {resp.text}"
    )
    run = await get_run(client, account["headers"], run_id)
    assert run_status(run) == "PROVISIONING", run


@pytest.mark.asyncio
async def test_terminal_state_is_final(client):
    account, ctx, a_headers = await _claimed_run(client)
    run_id = eid(ctx["run"])
    await drive(client, a_headers, run_id, HAPPY_PATH)
    for illegal in ("EXECUTING_SUITE", "PROVISIONING", "FAULT_DETECTED"):
        resp = await transition(client, a_headers, run_id, illegal)
        assert resp.status_code in REJECTED, (
            f"PASSED -> {illegal} should be rejected, got {resp.status_code}"
        )
    run = await get_run(client, account["headers"], run_id)
    assert run_status(run) == "PASSED", run


@pytest.mark.asyncio
async def test_backwards_transition_rejected(client):
    account, ctx, a_headers = await _claimed_run(client)
    run_id = eid(ctx["run"])
    await drive(
        client,
        a_headers,
        run_id,
        ["PROVISIONING", "FLASHING_CANDIDATE", "BASELINE_WARMUP", "EXECUTING_SUITE"],
    )
    resp = await transition(client, a_headers, run_id, "QUEUED")
    assert resp.status_code in REJECTED, resp.text
    run = await get_run(client, account["headers"], run_id)
    assert run_status(run) == "EXECUTING_SUITE", run


@pytest.mark.asyncio
async def test_unknown_state_rejected(client):
    account, ctx, a_headers = await _claimed_run(client)
    resp = await transition(client, a_headers, eid(ctx["run"]), "EXPLODED")
    assert resp.status_code in REJECTED, resp.text


@pytest.mark.asyncio
async def test_cancel_queued_run(client):
    account = await register_org(client)
    ctx = await scaffold_run(client, account)
    run_id = eid(ctx["run"])
    resp = await client.post(
        f"/api/v1/runs/{run_id}/cancel", headers=account["headers"]
    )
    assert resp.status_code in (200, 201), resp.text
    run = await get_run(client, account["headers"], run_id)
    assert run_status(run) == "CANCELLED", run


@pytest.mark.asyncio
async def test_idempotent_run_creation(client):
    """Same Idempotency-Key + same payload → same run, not a duplicate."""
    from conftest import create_run, unique

    account = await register_org(client)
    ctx = await scaffold_run(client, account)
    key = unique("idem")
    first = await create_run(
        client,
        account["headers"],
        eid(ctx["bench"]),
        eid(ctx["fw_candidate"]),
        eid(ctx["suite"]),
        idempotency_key=key,
    )
    second = await create_run(
        client,
        account["headers"],
        eid(ctx["bench"]),
        eid(ctx["fw_candidate"]),
        eid(ctx["suite"]),
        idempotency_key=key,
    )
    assert eid(first) == eid(second)
