# BenchForge HIL — Bench Agent

Standalone Python 3.12 daemon that registers a bench with the BenchForge
API, claims runs, flashes candidate firmware, executes the suite plan,
streams 20 Hz telemetry, evaluates SLA locally, and on breach rolls back
to the last-known-good firmware, verifies it, and quarantines the bench.

Implements `packages/contracts/CONTRACTS.md` (agent endpoints, telemetry
frame, run states, env vars).

## Run

```bash
pip install -r requirements.txt          # + requirements-optional.txt for UART
API_URL=http://localhost:8000 \
AGENT_REGISTRATION_TOKEN=... ORG_SLUG=acme BENCH_NAME=bench-01 \
ADAPTER=virtual AGENT_DEMO_MODE=true \
python -m agent
```

Docker: `docker build -t benchforge-agent .` (python:3.12-slim, non-root).

## Env

| Var | Default | Meaning |
|---|---|---|
| `API_URL` | `http://localhost:8000` | API base ( `/api/v1` appended if absent) |
| `AGENT_REGISTRATION_TOKEN` | — | registration flow; needs `ORG_SLUG`; server may issue an agent API key in the register response, which the agent then adopts |
| `BENCHFORGE_API_KEY` | — | `X-API-Key` auth (agent scope; demo mode also needs write) |
| `BENCH_NAME` | `bench-01` | bench identity |
| `ORG_SLUG` | — | org for registration-token flow |
| `ADAPTER` | `virtual` | `virtual` \| `serial` |
| `AGENT_DEMO_MODE` | `false` | continuously trigger demo runs with rotating faults |
| `TELEMETRY_HZ` | `20` | telemetry frame rate |
| `DEMO_INTERVAL_S` | `90` | demo cycle period |
| `DEMO_FAULT_DELAY_S` | `6` | delay before demo fault injection |
| `HEARTBEAT_S` / `CLAIM_POLL_S` | `10` / `2` | heartbeat / claim polling |
| `WARMUP_S` / `VERIFY_S` | `2` / `3` | baseline warmup / known-good verify windows |
| `VIRTUAL_SEED` | `42` | virtual twin seed (deterministic) |
| `SERIAL_PORT`, `SERIAL_BAUD` | —, `115200` | UART transport (pyserial) |
| `DEVICE_HTTP_URL` | — | HTTP device transport |
| `MQTT_BRIDGE_URL`, `MQTT_TOPIC` | — | MQTT-topic-via-HTTP bridge transport |

## Adapters

- **VirtualTwinAdapter** — deterministic seeded physics: ~8 ms p50 loop
  latency, bus error rate, temperature ramp, 12 V rail, watchdog age.
  Faults: `brownout` (rail sag + watchdog starvation), `bus_off` (error
  spike), `latency_spike` (p99 breach), `sensor_stuck` (frozen temp +
  assertion counter). Flashing known-good firmware clears the fault;
  flashing a candidate does not.
- **SerialHttpAdapter** — real hardware, one of:
  - UART line protocol (JSON per line; see module docstring),
  - HTTP device (`/health`, `/telemetry`, `/flash`, `/slot`, `/fault`),
  - MQTT bridge (retained `{topic}/telemetry`, publish `{topic}/cmd`).
  Absent hardware / missing pyserial raises a clear `AdapterError`.

## Behaviour

- Heartbeat every `HEARTBEAT_S`; claim polling; exponential backoff with
  jitter on all API calls and WS reconnects.
- Telemetry streams over `WS /ws/agent/{bench_id}` (resync hello with
  `last_seq`, buffered frames flushed on reconnect); while the WS is down,
  frames fall back to `POST /agent/runs/{id}/telemetry` batches. Server
  fault-injection commands arrive on the same WS and are applied to the
  adapter.
- Plan steps (`assert`/`wait`/`stimulus`/`measure`, YAML or JSON) execute
  against the adapter; SLA (p99 latency, watchdog, error rate, temp,
  assertion failures) is evaluated locally on a rolling 2 s window during
  warmup and execution.
- On breach: `FAULT_DETECTED → ROLLBACK_INITIATED →` flash known-good
  `→ VERIFYING_KNOWN_GOOD → QUARANTINED` (or `ROLLBACK_FAILED`).
- On startup, in-flight runs for this bench are resumed safely:
  rollback-phase runs are re-flashed/verified; interrupted execution is
  treated as a fault and rolled back.
- Demo mode ensures demo project/firmware (known-good `1.4.2`, candidate
  `1.5.0-rc1`)/suite exist via the API, triggers a run every
  `DEMO_INTERVAL_S`, and injects a rotating fault (via the
  fault-injection API; local injection fallback if the relay is not
  observed). If the API key lacks write scope it logs that clearly once
  and just streams telemetry / claims runs. Demo mode also best-effort
  releases quarantine between cycles (needs maintainer+).

## Assumptions about the API (per contract)

- Claim assignment embeds `firmware`/`suite` (or the agent fetches
  `GET /runs/{id}`); if no plan is obtainable it runs an SLA-only soak.
- Last-known-good firmware comes from the assignment
  (`last_known_good_firmware[_id]` / bench field), demo assets, or a
  `last-known-good` placeholder identity for the adapter.

## Tests

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest tests -q
```

Covers virtual-twin determinism + fault directions + recovery, runner
state sequences (pass, rollback→quarantine, resume) with an in-process
client double (tests only), and real HTTP register/heartbeat/claim +
device-HTTP adapter paths against a local stub server.
