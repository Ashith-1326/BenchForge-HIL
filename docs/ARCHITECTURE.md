# BenchForge HIL — Architecture

Companion to the locked contract in
[`packages/contracts/CONTRACTS.md`](../packages/contracts/CONTRACTS.md) and
[`schemas.json`](../packages/contracts/schemas.json). Where this document
and the contract disagree, the contract wins.

## Components

| Piece | Role |
|---|---|
| `apps/web` (Next.js) | Operator UI: orgs, projects, benches, firmware, suites, runs, live telemetry, bundles, billing, API keys. Talks REST + `WS /ws/benches/{id}`. |
| `apps/api` (FastAPI) | System of record. Auth/RBAC, tenancy, run state machine, agent protocol, webhooks, bundle signing, telemetry ingest/fan-out. |
| worker (`python -m app.worker`) | Same image/env as API. Async jobs: bundle generation, webhook follow-ups, alerts, sweeps. |
| `apps/agent` | Bench-side process. Registers, heartbeats, claims runs, flashes, executes suites, streams telemetry, performs rollback. Adapters: `virtual` (simulated DUT + fault injection) and `serial` (real hardware via serial/HTTP bridge). |
| Postgres | Durable state: orgs/users, projects, benches, firmware, suites, runs, `run_transitions`, steps, telemetry chunks, audit, usage, processed webhook events. |
| Redis | Ephemeral fan-out only: `bench:{id}:telemetry`, `bench:{id}:commands` (fault injection). Local/test fallback `memory://`. |

## Run state machine

```
QUEUED ──► PROVISIONING ──► FLASHING_CANDIDATE ──► BASELINE_WARMUP ──► EXECUTING_SUITE ──► PASSED
  │              │                  │                     │                    │
  └──────────────┴──────────────────┴─────────────────────┴────► CANCELLED     ▼
                                                                 FAULT_DETECTED
                                                                      │
                                                              ROLLBACK_INITIATED ──► ROLLBACK_FAILED ──┐
                                                                      │                                ▼
                                                              VERIFYING_KNOWN_GOOD ─────────────► QUARANTINED
```

- Every hop is validated server-side against the allowed-transition table
  (mirrored in `schemas.json: run_transitions`) and persisted to
  `run_transitions (run_id, from_state, to_state, at, detail JSON)`. The
  transition log — not the run row's current status — is the audit truth;
  the bundle's `rollback_timeline` is derived from it.
- Illegal hops (skips, backwards, out of a terminal state) are rejected
  `400/409/422` and do not move the run. Terminal states: `PASSED`,
  `QUARANTINED`, `CANCELLED` (and `ROLLBACK_FAILED`, which proceeds to
  `QUARANTINED` so a human always ends up owning a failed rollback).
- Slot discipline: candidate firmware goes to slot B, last-known-good stays
  on slot A (`benches.active_firmware_id` /
  `last_known_good_firmware_id`). Rollback is therefore "boot slot A and
  verify", never "reflash and hope" — `VERIFYING_KNOWN_GOOD` runs the
  baseline checks against A before the bench is quarantined.
- A fault can be real (SLA breach: p99 latency, watchdog age, bus error
  rate, temperature, assertion failures) or injected
  (`brownout|bus_off|latency_spike|sensor_stuck` via
  `POST /benches/{id}/fault-injection` → Redis `bench:{id}:commands` →
  agent). Both take the identical `FAULT_DETECTED` path — that is the point
  of fault injection: it exercises the production rollback, not a demo one.
- Run creation accepts an `Idempotency-Key` header; retries return the
  original run instead of queueing a duplicate flash.
- Quarantine is a bench state, not just a run state: a quarantined bench
  claims no new runs until a maintainer+ releases it with a reason
  (`POST /benches/{id}/quarantine-release`, audited).

## Tenancy isolation

- Every domain row carries `org_id`. JWTs embed `org_id` + `role` claims;
  API keys (`bf_live_<prefix>_<secret>`, stored SHA-256-hashed, scopes
  `read|write|agent|admin`) resolve to exactly one org. There is no
  cross-org code path: queries are org-scoped at the data layer, not
  filtered in handlers after the fact.
- Cross-tenant access returns `403`/`404` (404 preferred — existence
  doesn't leak), list endpoints never contain another org's rows, and an
  agent key from org B cannot claim org A's queued run even if it guesses
  the bench id. `tests/test_tenant_isolation.py` pins all of this.
- RBAC: `owner > maintainer > qa_engineer > viewer`. Writes need
  qa_engineer+; quarantine release maintainer+; billing and API-key
  management owner-only. Agent keys carry role `agent` and can only use
  the agent protocol surface.
- Agent self-registration is the one bootstrap exception: a bench presents
  the shared `AGENT_REGISTRATION_TOKEN` (`X-Agent-Token`) plus `ORG_SLUG`
  and receives a scoped agent API key for that org. Prefer per-bench
  owner-minted `agent`-scope keys in production — individually revocable.

## Bundle signing

On run completion (or `POST /runs/{id}/bundle/generate`) the API/worker
assembles an evidence bundle:

```json
{
  "manifest": {
    "run_id": "…", "org_id": "…", "bench_id": "…",
    "firmware_sha256": "…", "suite_id": "…", "created_at": "…",
    "files": {"traces.csv": "<sha256>", "run.json": "<sha256>", "…": "…"}
  },
  "signature_b64": "…",
  "public_key_b64": "…",
  "payload": {"run": {}, "steps": [], "transitions": [],
              "rollback_timeline": [], "diff": {}, "traces_csv": "…"}
}
```

- `signature_b64` is **Ed25519 over the canonical JSON of the manifest**
  (sorted keys, compact separators). The manifest hash-binds every payload
  file via `files: {name: sha256}`, and binds the candidate firmware via
  `firmware_sha256` — so tampering with traces, steps, or the timeline
  breaks either a file hash or the signature. Anyone with
  `public_key_b64` can verify offline; no BenchForge account needed.
- Signing key: `BUNDLE_SIGNING_PRIVATE_KEY` (base64 32-byte Ed25519 seed),
  identical on api and worker. Unset in dev ⇒ ephemeral key generated with
  a loud warning; bundles then stop verifying across restarts. That
  failure mode is deliberate — silent key rotation would be worse.
- Verification recipe (what `tests/test_e2e_rollback_bundle.py` does):
  recompute each `files` hash from the payload, canonicalise the manifest,
  `Ed25519PublicKey.verify(signature, canonical_manifest)`, and confirm a
  tampered manifest fails.

## Telemetry pipeline

```
DUT ──► agent adapter ──► WS /ws/agent/{bench_id} (20 Hz frames)
                              │  (REST POST /agent/runs/{id}/telemetry also accepted)
                              ▼
                        API ingest ──► chunk-persist to Postgres (1 s batches)
                              │
                              └──► Redis publish bench:{id}:telemetry
                                        │
                                        ▼
                              WS /ws/benches/{id}?token=… ──► browser charts
```

- Frame shape is contractual (`schemas.json: telemetry_frame`): `ts`,
  `bench_id`, `run_id?`, `loop_latency_ms`, `bus_error_rate`, `temp_c`,
  `current_a`, `watchdog_age_ms`, `voltage_v`, `fault`, `metrics{…}`.
- Ingest never writes row-per-frame: frames are buffered and persisted in
  ~1 s chunks, then published to Redis for live fan-out. The browser
  socket gets `{type: telemetry|state|heartbeat}` messages, a
  `{type: ping}` every 25 s, and may reply `{type: pong}`.
- SLA evaluation (p99 latency, watchdog timeout, error-frame rate, max
  temp, assertion failures) runs against the frame stream during
  `EXECUTING_SUITE`; a breach is what raises `FAULT_DETECTED`. Persisted
  chunks become the bundle's `traces_csv`.
- Backpressure posture: telemetry is lossy-tolerant (a dropped frame is a
  gap in a chart), state transitions are not. They travel on separate
  paths — WS/Redis for frames, transactional REST + Postgres for
  transitions — so a telemetry flood can never block a rollback.

## Resume semantics

Benches lose power, agents crash, networks flap — mid-run. The protocol is
built to resume rather than restart:

- The **server owns run state**. An agent that reconnects calls
  `GET /api/v1/agent/runs/{id}/state` and learns the authoritative state
  (and how it got there) instead of trusting local memory.
- Transitions are idempotent in effect: re-asserting the current state or
  replaying a hop the server already recorded does not corrupt the log;
  illegal replays are rejected like any illegal hop. The agent reconciles
  to the server's state and continues from there — e.g. an agent that
  died during `ROLLBACK_INITIATED` resumes by verifying known-good, not
  by re-flashing the candidate.
- Claim is exclusive: `POST /agent/runs/claim` hands a queued run to one
  bench (`204` when nothing is queued). Heartbeats
  (`POST /agent/heartbeat`, `benches.last_heartbeat_at`) let the API mark
  benches `offline` and surface stuck runs for operator action instead of
  silently reassigning a half-flashed bench.
- Steps and telemetry are append-only posts keyed by run; a resumed agent
  continues appending. The bundle is generated from server-side records,
  so evidence survives agent loss.
- Webhook and run-creation idempotency (Stripe event id,
  `Idempotency-Key`) close the same class of hole on the SaaS side:
  at-least-once delivery everywhere, exactly-once effect where it counts.
