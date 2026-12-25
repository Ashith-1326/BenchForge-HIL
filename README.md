# BenchForge HIL

Hardware-in-the-loop regression testing for firmware teams: queue a candidate
firmware image against a real (or virtual) bench, stream live telemetry while
a test suite executes, and — when the candidate faults — automatically roll
back to the last-known-good image, verify it, quarantine the bench, and emit
a **cryptographically signed evidence bundle** proving exactly what happened.

Multi-tenant SaaS shape: orgs, RBAC, API keys, Stripe billing, GitHub/GitLab
webhooks, audit log, usage metering. The bench agent runs next to the
hardware; everything else runs anywhere.

## Architecture

```mermaid
flowchart LR
    subgraph Browser
        WEB[apps/web<br/>Next.js UI]
    end
    subgraph Cloud["Cloud (Render / compose)"]
        API[apps/api<br/>FastAPI]
        WORKER[worker<br/>python -m app.worker]
        PG[(Postgres<br/>runs · transitions · audit)]
        REDIS[(Redis<br/>telemetry + command pub/sub)]
    end
    subgraph Bench["Bench (lab machine)"]
        AGENT[apps/agent<br/>virtual | serial adapter]
        DUT[Device under test<br/>slot A known-good · slot B candidate]
    end
    STRIPE[Stripe] -->|webhook| API
    GH[GitHub / GitLab] -->|webhook| API
    WEB -->|REST + WS /ws/benches/:id| API
    API --> PG
    API <--> REDIS
    WORKER --> PG
    WORKER <--> REDIS
    AGENT -->|claim · transition · steps<br/>WS /ws/agent/:id telemetry 20 Hz| API
    REDIS -->|bench:id:commands<br/>fault injection| AGENT
    AGENT -->|flash · stimulus · measure| DUT
```

Run lifecycle (persisted in `run_transitions`, see
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)):

```
QUEUED → PROVISIONING → FLASHING_CANDIDATE → BASELINE_WARMUP → EXECUTING_SUITE → PASSED
                                                              └→ FAULT_DETECTED
                                                                   → ROLLBACK_INITIATED
                                                                   → VERIFYING_KNOWN_GOOD
                                                                   → QUARANTINED
```

## Quick start (Docker Compose)

```bash
cp .env.example .env          # optional; compose has local-only defaults
docker compose up --build     # db + redis + api + worker + web
docker compose --profile demo up --build   # + virtual demo bench agent
```

- Web: <http://localhost:3000>
- API health: <http://localhost:8000/healthz>

The API container runs `alembic upgrade head`, seeds demo data (idempotent),
then serves with uvicorn. Postgres and Redis data live in named volumes
(`benchforge-pgdata`, `benchforge-redisdata`); `docker compose down -v`
resets everything.

## Quick start (manual, no Docker)

```bash
# API — sqlite + in-memory redis fallbacks, no services needed
cd apps/api
pip install -r requirements.txt
DATABASE_URL=sqlite+aiosqlite:///./benchforge.db REDIS_URL=memory:// \
JWT_SECRET=dev-secret AGENT_REGISTRATION_TOKEN=dev-agent-token \
uvicorn app.main:app --port 8000

# Worker (separate shell, same env)
python -m app.worker

# Web
cd apps/web && npm install && NEXT_PUBLIC_API_URL=http://localhost:8000 npm run dev

# Virtual bench agent
cd apps/agent
API_URL=http://localhost:8000 AGENT_REGISTRATION_TOKEN=dev-agent-token \
ORG_SLUG=<your-org-slug> BENCH_NAME=demo-bench-01 \
ADAPTER=virtual AGENT_DEMO_MODE=true python -m agent   # entrypoint per apps/agent
```

For production-shaped local runs, point `DATABASE_URL` at
`postgresql+asyncpg://…` and `REDIS_URL` at `redis://…` instead.

## 2-minute demo script

1. **Boot** with the demo profile: `docker compose --profile demo up --build`.
   Open <http://localhost:3000>, register an org (you become `owner`).
2. **Create** a project, a bench (`demo-bench-01`, virtual adapter), firmware
   `1.0.0` slot A (known-good) and `1.1.0` slot B (candidate), and a suite
   (the seeded plan works).
3. **Queue a run** for candidate `1.1.0`. The demo agent claims it; watch the
   state walk `PROVISIONING → FLASHING_CANDIDATE → BASELINE_WARMUP →
   EXECUTING_SUITE` with live 20 Hz telemetry (latency, bus errors, temp,
   current, watchdog age, voltage) over the bench WebSocket.
4. **Inject a fault** mid-run: bench page → fault injection → `brownout`
   (or `POST /api/v1/benches/{id}/fault-injection {"fault":"brownout"}`).
5. **Watch the rollback**: `FAULT_DETECTED → ROLLBACK_INITIATED →
   VERIFYING_KNOWN_GOOD → QUARANTINED`. The bench is quarantined; releasing
   it needs maintainer+ (`POST /benches/{id}/quarantine-release`).
6. **Download the evidence bundle** (`GET /api/v1/runs/{id}/bundle`): manifest
   with per-file SHA-256 hashes, Ed25519 signature, rollback timeline, diff,
   and `traces_csv`. Verify the signature against `public_key_b64` — the
   test suite does exactly this (`tests/test_e2e_rollback_bundle.py`).

## Environment variables

Full template: [`.env.example`](.env.example). The essentials:

| Variable | Used by | Default / notes |
|---|---|---|
| `PORT` | web, api | 3000 / 8000 local; injected by Render in prod |
| `NEXT_PUBLIC_API_URL` | web | `http://localhost:8000`; inlined at build time |
| `DATABASE_URL` | api, worker | `postgresql+asyncpg://…` prod; `sqlite+aiosqlite:///./benchforge.db` local/test |
| `REDIS_URL` | api, worker | `redis://…` prod; `memory://` local/test |
| `JWT_SECRET` | api, worker | required; access tokens live `JWT_ACCESS_MINUTES=30` |
| `AGENT_REGISTRATION_TOKEN` | api, agent | shared secret for agent self-registration (`X-Agent-Token`) |
| `BUNDLE_SIGNING_PRIVATE_KEY` | api, worker | base64 Ed25519 32-byte seed; unset in dev ⇒ ephemeral key + warning |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` / `STRIPE_PRICE_ID` | api, worker | unset ⇒ billing returns `503 billing_not_configured` |
| `GITHUB_WEBHOOK_SECRET` / `GITLAB_WEBHOOK_SECRET` / `GITHUB_TOKEN` | api | CI-triggered runs |
| `SLACK_WEBHOOK_URL` | api, worker | fault/rollback alerts |
| `CORS_ORIGINS` | api | comma list, in addition to defaults |
| `API_URL`, `BENCH_NAME`, `ORG_SLUG`, `ADAPTER`, `AGENT_DEMO_MODE`, `TELEMETRY_HZ` | agent | `ADAPTER=virtual\|serial`, telemetry default 20 Hz |
| `BENCHFORGE_API_KEY` | agent | alternative to registration token (scoped `bf_live_…` key) |

## API summary

Base prefix `/api/v1` (except `GET /healthz` and WebSockets). Auth: JWT
Bearer (claims `sub`, `org_id`, `role`) or `X-API-Key: bf_live_<prefix>_<secret>`
(scopes `read|write|agent|admin`, stored SHA-256-hashed). Roles:
`owner > maintainer > qa_engineer > viewer`; writes need qa_engineer+,
quarantine release maintainer+, billing/keys owner. Errors are
`{"detail": string}` with proper HTTP codes. Full contract:
[`packages/contracts/CONTRACTS.md`](packages/contracts/CONTRACTS.md).

| Area | Endpoints |
|---|---|
| Health | `GET /healthz` → `{status, db, redis, version}` |
| Auth | `POST /auth/register`, `POST /auth/login`, `POST /auth/refresh`, `GET /auth/me` |
| Org | `GET/PATCH /orgs/me`, `GET/POST /orgs/me/members` |
| Resources | CRUD `/projects`, `/benches`, `/firmware`, `/suites` |
| Bench ops | `POST /benches/{id}/quarantine-release`, `POST /benches/{id}/fault-injection` |
| Runs | `POST /runs` (+ `Idempotency-Key`), `GET /runs`, `GET /runs/{id}`, `POST /runs/{id}/cancel` |
| Bundles | `POST /runs/{id}/bundle/generate`, `GET /runs/{id}/bundle` |
| Agent | `POST /agent/register`, `POST /agent/heartbeat`, `POST /agent/runs/claim`, `POST /agent/runs/{id}/transition\|steps\|telemetry`, `GET /agent/runs/{id}/state` |
| Billing/keys | `GET /billing/subscription`, `POST /billing/checkout`, `POST /billing/portal`, CRUD `/api-keys` |
| Ops | `GET /audit`, `GET /usage` |
| Webhooks | `POST /webhooks/stripe` (idempotent by event id), `/webhooks/github`, `/webhooks/gitlab` |
| WebSockets | `WS /ws/benches/{bench_id}?token=…` (telemetry/state/heartbeat, 25 s ping), `WS /ws/agent/{bench_id}` (20 Hz telemetry ingest) |

## Testing

Root integration tests import the real API app in-process (sqlite +
`memory://` redis) and drive it over HTTP — no services required:

```bash
pip install -r apps/api/requirements.txt -r tests/requirements.txt
python -m pytest tests/ -v
```

- `test_state_machine.py` — legal paths, illegal/backwards/terminal hops,
  cancellation, idempotent run creation.
- `test_tenant_isolation.py` — two orgs cannot see/touch each other's
  benches, runs, projects, firmware, suites, or API keys.
- `test_stripe_webhook.py` — duplicate event dedupe; signature enforcement
  when `STRIPE_WEBHOOK_SECRET` is exported before running pytest.
- `test_e2e_rollback_bundle.py` — full fault→rollback→quarantine flow via
  the agent API, then Ed25519 bundle signature + manifest hash verification
  (including a tamper check).

## Deployment

Render Blueprint in [`render.yaml`](render.yaml) (web + api + worker + demo
agent + Postgres + Key Value). Step-by-step, webhook URLs, smoke tests, and
real-bench agent install: [docs/DEPLOY_RENDER.md](docs/DEPLOY_RENDER.md).
Design notes: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Honest limits

- **Stripe is bring-your-own-keys.** Without `STRIPE_SECRET_KEY` etc.,
  checkout/portal return `503 billing_not_configured`; the webhook endpoint
  still dedupes events, but no real subscription lifecycle happens until
  keys + a price + the webhook endpoint are configured in Stripe.
- **Render free tier is a demo tier.** Web services spin down when idle
  (~50 s cold start), background workers have no free plan at all, and free
  Postgres expires after 30 days with no backups. A bench that must claim
  runs promptly needs paid web + worker + Postgres. Details in
  `render.yaml` header comments.
- **Physical hardware goes through the serial adapter.** The virtual adapter
  simulates the DUT (including injected faults) and is what CI/demo runs
  exercise. Real benches use `ADAPTER=serial` (`SerialHttpAdapter`-style
  bridge to the DUT/flasher on the bench machine); that path depends on your
  board, flasher, and serial protocol — validate it on your hardware before
  trusting a rollback verdict. Telemetry numbers from the virtual adapter
  are simulated, not measured.
- **Bundle signing key custody is on you.** If `BUNDLE_SIGNING_PRIVATE_KEY`
  is unset the API generates an ephemeral dev key and logs a warning;
  bundles signed before a restart won't verify against the new key. Set a
  stable key in production and treat it like any signing secret.
- **Single-region, single-writer assumptions.** Redis pub/sub fans telemetry
  out within one deployment; there is no cross-region bench federation or
  offline agent queue beyond the resume endpoint (`GET /agent/runs/{id}/state`).

Design pass follows the [unslop](https://github.com/heydamir/unslop) method (CC BY 4.0): matte surfaces, hairline borders, one accent, sentence-case labels, no gradients or glows.
