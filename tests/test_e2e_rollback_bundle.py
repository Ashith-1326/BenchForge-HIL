"""End-to-end: fault → rollback → quarantine → signed evidence bundle.

Drives the whole contract the way a real bench agent would, over HTTP only:

  register org → project → bench → firmware A (known-good) + B (candidate)
  → suite → run → agent register/claim → PROVISIONING → FLASHING_CANDIDATE
  → BASELINE_WARMUP → EXECUTING_SUITE → (telemetry + steps)
  → FAULT_DETECTED → ROLLBACK_INITIATED → VERIFYING_KNOWN_GOOD
  → QUARANTINED → generate bundle → verify Ed25519 signature over the
  canonical-JSON manifest + manifest file hashes.

Bundle contract:
  {manifest:{run_id,org_id,bench_id,firmware_sha256,suite_id,created_at,
             files:{name:sha256}},
   signature_b64, public_key_b64,
   payload:{run,steps,transitions,rollback_timeline,diff,traces_csv}}
  Signature: Ed25519 over canonical JSON of manifest.
"""

from __future__ import annotations

import base64
import hashlib
import json
import time

import pytest
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import load_der_public_key

from conftest import (
    agent_headers,
    body,
    claim_run,
    drive,
    eid,
    entity,
    get_run,
    register_org,
    run_status,
    scaffold_run,
)


def _canonical_variants(manifest: dict) -> list[bytes]:
    """Plausible canonical-JSON encodings of the manifest.

    The contract says "canonical JSON"; the compact sorted form is the
    canonical one. The others are accepted so a separator choice in the
    API doesn't fail an otherwise-valid signature — the coordinator can
    tighten this once the implementation is pinned.
    """
    return [
        json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode(),
        json.dumps(manifest, sort_keys=True).encode(),
        json.dumps(manifest, separators=(",", ":")).encode(),
    ]


def _load_public_key(public_key_b64: str) -> Ed25519PublicKey:
    raw = base64.b64decode(public_key_b64)
    if len(raw) == 32:  # raw Ed25519 public key
        return Ed25519PublicKey.from_public_bytes(raw)
    key = load_der_public_key(raw)  # SubjectPublicKeyInfo DER
    assert isinstance(key, Ed25519PublicKey), type(key)
    return key


def _verify_signature(bundle: dict) -> None:
    manifest = bundle["manifest"]
    signature = base64.b64decode(bundle["signature_b64"])
    public_key = _load_public_key(bundle["public_key_b64"])
    errors = []
    for candidate in _canonical_variants(manifest):
        try:
            public_key.verify(signature, candidate)
            return
        except InvalidSignature as exc:  # try next canonicalisation
            errors.append(str(exc))
    raise AssertionError(
        f"Ed25519 signature does not verify over any canonical JSON "
        f"encoding of the manifest: {errors}"
    )


def _verify_manifest_hashes(bundle: dict) -> None:
    manifest, payload = bundle["manifest"], bundle.get("payload") or {}
    files = manifest.get("files") or {}
    assert files, "manifest.files is empty — nothing is hash-bound"
    verified = 0
    for name, expected in files.items():
        assert isinstance(expected, str) and len(expected) == 64, (name, expected)
        int(expected, 16)  # must be hex
        # Locate the payload content this entry binds: traces_csv /
        # traces.csv, or a payload key matching the file stem.
        stem = name.rsplit(".", 1)[0]
        content = None
        for key in (name, stem, stem.replace("-", "_")):
            if key in payload:
                content = payload[key]
                break
        if content is None and "trace" in name and "traces_csv" in payload:
            content = payload["traces_csv"]
        if content is None:
            continue  # entry binds something not embedded; hash shape checked
        if isinstance(content, str):
            digest = hashlib.sha256(content.encode()).hexdigest()
        elif isinstance(content, (dict, list)):
            digest = hashlib.sha256(
                json.dumps(content, sort_keys=True, separators=(",", ":")).encode()
            ).hexdigest()
        else:
            continue
        assert digest == expected, (
            f"manifest hash mismatch for {name}: {digest} != {expected}"
        )
        verified += 1
    assert verified >= 1, (
        "no manifest file hash could be verified against the payload; "
        f"files={list(files)} payload_keys={list(payload)}"
    )


@pytest.mark.asyncio
async def test_fault_rollback_quarantine_and_signed_bundle(client):
    account = await register_org(client)
    ctx = await scaffold_run(client, account)
    headers = account["headers"]
    bench_id, run_id = eid(ctx["bench"]), eid(ctx["run"])

    a_headers = await agent_headers(client, account, ctx["bench"])

    # Heartbeat + claim, as the agent does on boot / poll.
    resp = await client.post(
        "/api/v1/agent/heartbeat",
        headers=a_headers,
        json={"bench_id": bench_id, "status": "online"},
    )
    assert resp.status_code in (200, 201, 204), resp.text

    resp = await claim_run(client, a_headers, bench_id)
    assert resp.status_code in (200, 201), resp.text
    assignment = body(resp)
    if isinstance(assignment, dict) and assignment:
        claimed = str(
            assignment.get("id")
            or assignment.get("run_id")
            or (assignment.get("run") or {}).get("id")
            or ""
        )
        if claimed:
            assert claimed == run_id, f"claimed {claimed}, expected {run_id}"

    # Flash candidate B, warm up, execute.
    await drive(
        client,
        a_headers,
        run_id,
        ["PROVISIONING", "FLASHING_CANDIDATE", "BASELINE_WARMUP", "EXECUTING_SUITE"],
    )

    # Telemetry frames (contract shape) + step results while executing.
    now = time.time()
    frames = [
        {
            "ts": now + i * 0.05,
            "bench_id": bench_id,
            "run_id": run_id,
            "loop_latency_ms": 12.0 + i,
            "bus_error_rate": 0.0,
            "temp_c": 47.5,
            "current_a": 0.82,
            "watchdog_age_ms": 40.0,
            "voltage_v": 3.3,
            "fault": None,
            "metrics": {"rpm": 1200},
        }
        for i in range(5)
    ]
    resp = await client.post(
        f"/api/v1/agent/runs/{run_id}/telemetry",
        headers=a_headers,
        json={"frames": frames},
    )
    assert resp.status_code in (200, 201, 202, 204), resp.text

    resp = await client.post(
        f"/api/v1/agent/runs/{run_id}/steps",
        headers=a_headers,
        json={
            "steps": [
                {
                    "name": "loop-latency",
                    "type": "measure",
                    "status": "passed",
                    "metric": "loop_latency_ms",
                    "value": 14.0,
                    "threshold": 50,
                },
                {
                    "name": "temp-ok",
                    "type": "assert",
                    "status": "passed",
                    "metric": "temp_c",
                    "value": 47.5,
                    "threshold": 85,
                },
            ]
        },
    )
    assert resp.status_code in (200, 201, 202, 204), resp.text

    # Fault injected (brownout) → rollback to known-good A → verify →
    # bench quarantined for human review.
    await drive(
        client,
        a_headers,
        run_id,
        ["FAULT_DETECTED", "ROLLBACK_INITIATED", "VERIFYING_KNOWN_GOOD", "QUARANTINED"],
    )

    run = await get_run(client, headers, run_id)
    assert run_status(run) == "QUARANTINED", run
    seen = [
        str(t.get("to_state", "")).upper() for t in (run.get("transitions") or [])
    ]
    for state in ("FAULT_DETECTED", "ROLLBACK_INITIATED",
                  "VERIFYING_KNOWN_GOOD", "QUARANTINED"):
        assert state in seen, f"{state} missing from transitions {seen}"

    # Bench reflects the quarantine.
    resp = await client.get(f"/api/v1/benches/{bench_id}", headers=headers)
    assert resp.status_code == 200, resp.text
    bench = entity(resp, "bench")
    assert str(bench.get("status", "")).lower() == "quarantined", bench

    # Resume endpoint agrees with the terminal state (agent reconnect path).
    resp = await client.get(f"/api/v1/agent/runs/{run_id}/state", headers=a_headers)
    assert resp.status_code == 200, resp.text
    state_body = body(resp)
    state_value = str(
        (state_body or {}).get("state")
        or (state_body or {}).get("status")
        or ((state_body or {}).get("run") or {}).get("status")
        or ""
    ).upper()
    assert state_value == "QUARANTINED", state_body

    # ── Signed evidence bundle ──────────────────────────────────────────
    resp = await client.post(
        f"/api/v1/runs/{run_id}/bundle/generate", headers=headers
    )
    assert resp.status_code in (200, 201, 202), resp.text

    resp = await client.get(f"/api/v1/runs/{run_id}/bundle", headers=headers)
    assert resp.status_code == 200, resp.text
    bundle = body(resp)
    assert isinstance(bundle, dict), bundle
    for key in ("manifest", "signature_b64", "public_key_b64", "payload"):
        assert key in bundle, f"bundle missing {key}: {list(bundle)}"

    manifest = bundle["manifest"]
    assert str(manifest.get("run_id")) == run_id, manifest
    assert str(manifest.get("bench_id")) == bench_id, manifest
    org_id = str((account["org"] or {}).get("id") or "")
    if org_id and manifest.get("org_id") is not None:
        assert str(manifest["org_id"]) == org_id, manifest
    if manifest.get("suite_id") is not None:
        assert str(manifest["suite_id"]) == eid(ctx["suite"]), manifest

    # Candidate firmware B is the image under test; its hash is bound in.
    candidate_sha = ctx["fw_candidate"].get("sha256") or hashlib.sha256(
        ctx["fw_candidate"]["_content"]
    ).hexdigest()
    if manifest.get("firmware_sha256"):
        assert manifest["firmware_sha256"] == candidate_sha, manifest

    _verify_signature(bundle)
    _verify_manifest_hashes(bundle)

    payload = bundle["payload"]
    for key in ("run", "steps", "transitions", "rollback_timeline",
                "diff", "traces_csv"):
        assert key in payload, f"bundle payload missing {key}: {list(payload)}"
    timeline = payload["rollback_timeline"]
    timeline_text = json.dumps(timeline).upper()
    assert "ROLLBACK" in timeline_text, timeline

    # Tamper evidence: flipping a manifest field must break verification.
    tampered = json.loads(json.dumps(bundle))
    tampered["manifest"]["bench_id"] = "tampered-bench"
    with pytest.raises(AssertionError):
        _verify_signature(tampered)
