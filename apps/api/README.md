# BenchForge HIL API

FastAPI + SQLAlchemy 2.0 async + Alembic. Implements the locked surface in
`../../packages/contracts/CONTRACTS.md` exactly.

## Run locally

```bash
cd apps/api
python3.12 -m venv .venv && .venv/bin/pip install -r requirements.txt
export DATABASE_URL='sqlite+aiosqlite:///./benchforge.db' REDIS_URL='memory://'
export JWT_SECRET='dev-secret' AGENT_REGISTRATION_TOKEN='dev-agent-token'
.venv/bin/alembic upgrade head
.venv/bin/python -m app.seed          # demo@benchforge.dev / benchforge-demo
.venv/bin/python -m app               # uvicorn on 0.0.0.0:$PORT (8000)
.venv/bin/python -m app.worker        # alerts / bundle jobs / usage rollup
```

Production: set `DATABASE_URL=postgresql+asyncpg://…` (plain `postgres://`
is normalized), `REDIS_URL=redis://…`, `JWT_SECRET`,
`BUNDLE_SIGNING_PRIVATE_KEY` (base64 Ed25519 32-byte seed), Stripe keys.
The Dockerfile runs `alembic upgrade head` then uvicorn on `0.0.0.0:$PORT`.

## Layout

- `app/main.py` app factory, CORS, `/healthz`, resume scan on startup
- `app/models.py` all 20 tables (UUID PKs, `org_id` on every tenant table)
- `app/engine/` state machine, SLA evaluator, orchestrator, signed bundles
- `app/routers/` auth, orgs, resources, runs, billing/keys/audit/usage,
  agent, webhooks, websockets
- `app/redis_bus.py` Redis pub/sub+queues, or in-process substitute for
  `REDIS_URL=memory://` (single-process only)
- `app/worker.py`, `app/seed.py`

## Verify

```bash
DATABASE_URL='sqlite+aiosqlite:///./test.db' REDIS_URL='memory://' \
JWT_SECRET=test AGENT_REGISTRATION_TOKEN=agent-test-token PORT=8123 \
.venv/bin/python -m app &
.venv/bin/python ../../tests/api/smoke_test.py http://127.0.0.1:8123
```
