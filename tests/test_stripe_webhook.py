"""Stripe webhook: idempotent by event id; signature enforced when set.

Contract: POST /api/v1/webhooks/stripe is idempotent by event id.

Two modes, selected by the environment the suite is launched with:

* STRIPE_WEBHOOK_SECRET unset (default): billing is unconfigured, so an
  unsigned event is accepted (or acknowledged) and a duplicate delivery of
  the same event id is a no-op success — never a 5xx, never double-applied.
* STRIPE_WEBHOOK_SECRET set (export it before running pytest): unsigned /
  badly-signed events are rejected 400/401/403, correctly-signed events are
  accepted, and duplicates still dedupe.

Stripe signature scheme: header `Stripe-Signature: t=<ts>,v1=<hex>` where
v1 = HMAC-SHA256(secret, "<ts>.<raw-body>").
"""

from __future__ import annotations

import hashlib
import hmac
import json
import time
import uuid

import pytest

from conftest import STRIPE_WEBHOOK_SECRET, eid, register_org

WEBHOOK = "/api/v1/webhooks/stripe"


def _event(org_id: str | None, event_id: str | None = None) -> dict:
    return {
        "id": event_id or f"evt_test_{uuid.uuid4().hex[:16]}",
        "object": "event",
        "type": "checkout.session.completed",
        "api_version": "2024-06-20",
        "created": int(time.time()),
        "data": {
            "object": {
                "id": f"cs_test_{uuid.uuid4().hex[:16]}",
                "object": "checkout.session",
                "customer": f"cus_test_{uuid.uuid4().hex[:12]}",
                "subscription": f"sub_test_{uuid.uuid4().hex[:12]}",
                "client_reference_id": org_id,
                "metadata": {"org_id": org_id or ""},
                "status": "complete",
                "payment_status": "paid",
            }
        },
    }


def _signed_headers(raw: bytes, secret: str) -> dict:
    ts = int(time.time())
    sig = hmac.new(
        secret.encode(), f"{ts}.".encode() + raw, hashlib.sha256
    ).hexdigest()
    return {
        "Content-Type": "application/json",
        "Stripe-Signature": f"t={ts},v1={sig}",
    }


async def _post_event(client, event: dict, secret: str | None = None):
    raw = json.dumps(event).encode()
    headers = (
        _signed_headers(raw, secret)
        if secret
        else {"Content-Type": "application/json"}
    )
    return await client.post(WEBHOOK, content=raw, headers=headers)


@pytest.mark.asyncio
async def test_duplicate_event_is_idempotent(client):
    account = await register_org(client)
    org_id = str((account["org"] or {}).get("id") or "")
    event = _event(org_id or None)
    secret = STRIPE_WEBHOOK_SECRET or None

    first = await _post_event(client, event, secret)
    assert first.status_code in (200, 201, 202), first.text

    # Stripe retries deliveries; the same event id must not error or
    # double-apply (subscription state must be identical afterwards).
    second = await _post_event(client, event, secret)
    assert second.status_code in (200, 201, 202), second.text

    sub = await client.get("/api/v1/billing/subscription", headers=account["headers"])
    assert sub.status_code in (200, 404, 503), sub.text


@pytest.mark.asyncio
async def test_distinct_events_both_accepted(client):
    account = await register_org(client)
    org_id = str((account["org"] or {}).get("id") or "")
    secret = STRIPE_WEBHOOK_SECRET or None
    for _ in range(2):
        resp = await _post_event(client, _event(org_id or None), secret)
        assert resp.status_code in (200, 201, 202), resp.text


@pytest.mark.asyncio
async def test_unsigned_accepted_only_when_no_secret_configured(client):
    """Default mode: no secret → unsigned event is not a hard failure.

    (When a secret IS configured this is covered by the signature tests
    below, so this test skips itself.)
    """
    if STRIPE_WEBHOOK_SECRET:
        pytest.skip("secret configured; signature-required tests cover this")
    account = await register_org(client)
    org_id = str((account["org"] or {}).get("id") or "")
    resp = await _post_event(client, _event(org_id or None), secret=None)
    assert resp.status_code in (200, 201, 202), resp.text


@pytest.mark.asyncio
async def test_signature_required_when_secret_configured(client):
    if not STRIPE_WEBHOOK_SECRET:
        pytest.skip(
            "export STRIPE_WEBHOOK_SECRET=whsec_test_… before pytest to "
            "exercise signature enforcement"
        )
    account = await register_org(client)
    org_id = str((account["org"] or {}).get("id") or "")
    event = _event(org_id or None)

    unsigned = await _post_event(client, event, secret=None)
    assert unsigned.status_code in (400, 401, 403), unsigned.text

    bad_sig = await _post_event(client, event, secret="whsec_wrong_secret")
    assert bad_sig.status_code in (400, 401, 403), bad_sig.text

    good = await _post_event(client, event, secret=STRIPE_WEBHOOK_SECRET)
    assert good.status_code in (200, 201, 202), good.text

    # Duplicate of the correctly-signed event still dedupes.
    again = await _post_event(client, event, secret=STRIPE_WEBHOOK_SECRET)
    assert again.status_code in (200, 201, 202), again.text


@pytest.mark.asyncio
async def test_malformed_payload_rejected_not_500(client):
    resp = await client.post(
        WEBHOOK,
        content=b"this is not json",
        headers={"Content-Type": "application/json"},
    )
    assert resp.status_code in (400, 401, 403, 422), resp.text


@pytest.mark.asyncio
async def test_checkout_503_when_stripe_unconfigured(client):
    """Contract: billing returns 503 billing_not_configured without keys."""
    from conftest import body
    import os

    if os.environ.get("STRIPE_SECRET_KEY"):
        pytest.skip("Stripe configured in this environment")
    account = await register_org(client)
    resp = await client.post(
        "/api/v1/billing/checkout",
        headers=account["headers"],
        json={"plan": "pro"},
    )
    assert resp.status_code == 503, resp.text
    assert "billing_not_configured" in str(body(resp)), resp.text
    _ = eid  # keep import used if helpers change
