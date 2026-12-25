# BenchForge HIL — Shared Contracts (source of truth for all apps)

## Ports / env
- web: PORT (3000 local), NEXT_PUBLIC_API_URL (default http://localhost:8000)
- api: PORT (8000 local), DATABASE_URL (postgresql+asyncpg://... prod; sqlite+aiosqlite:///./benchforge.db local/test), REDIS_URL (redis://... prod; memory:// local/test), JWT_SECRET, JWT_ACCESS_MINUTES=30, STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ID, BUNDLE_SIGNING_PRIVATE_KEY (base64 Ed25519 32-byte seed; generated+logged warning if unset in dev), AGENT_REGISTRATION_TOKEN, GITHUB_WEBHOOK_SECRET, GITLAB_WEBHOOK_SECRET, GITHUB_TOKEN, SLACK_WEBHOOK_URL, RENDER_EXTERNAL_URL, CORS_ORIGINS (comma list, extra)
- agent: API_URL (http://localhost:8000), AGENT_REGISTRATION_TOKEN or BENCHFORGE_API_KEY, BENCH_NAME, ORG_SLUG (for registration token flow), ADAPTER=virtual|serial, AGENT_DEMO_MODE=true|false, TELEMETRY_HZ=20
- worker: same env as api; entry `python -m app.worker`

## Auth
- JWT Bearer access token: claims sub=user_id, org_id, role, exp. Refresh token rotating, POST /api/v1/auth/refresh {refresh_token}.
- API key: header X-API-Key: bf_live_<prefix>_<secret>; stored SHA-256 hashed; scopes: read, write, agent, admin. Agent keys role=agent.
- RBAC roles: owner > maintainer > qa_engineer > viewer. Writes need qa_engineer+; bench/quarantine release maintainer+; billing/keys owner.

## REST API (prefix /api/v1 unless noted)
- GET /healthz -> {status, db, redis, version}
- POST /auth/register {email,password,name,org_name} -> {access_token,refresh_token,user,org}
- POST /auth/login {email,password,org_slug?} -> same; GET /auth/me
- POST /auth/refresh {refresh_token}
- GET /orgs/me ; PATCH /orgs/me (owner) ; GET /orgs/me/members ; POST /orgs/me/members {email,role} (owner)
- CRUD /projects {name,slug,description}
- CRUD /benches {name,project_id,adapter_type,capabilities,location} ; bench fields: id,org_id,project_id,name,status(online|offline|quarantined|busy),adapter_type,capabilities,last_heartbeat_at,active_firmware_id,last_known_good_firmware_id,quarantine_reason
- POST /benches/{id}/quarantine-release {reason} (maintainer+)
- POST /benches/{id}/fault-injection {fault: brownout|bus_off|latency_spike|sensor_stuck|none} -> publishes to agent via redis channel bench:{id}:commands
- CRUD /firmware {project_id,version,slot:A|B,sha256,artifact_uri,notes} (sha256 computed server-side if content_b64 given)
- CRUD /suites {project_id,name,plan_yaml,plan_json,sla:{max_p99_latency_ms,watchdog_timeout_ms,max_error_frame_rate,max_temp_c,assertion_failures}}
- POST /runs {bench_id,firmware_id,suite_id,trigger} + Idempotency-Key header -> run; GET /runs?bench_id&status ; GET /runs/{id} (incl steps, transitions)
- POST /runs/{id}/cancel
- GET /runs/{id}/bundle -> signed bundle JSON download; POST /runs/{id}/bundle/generate
- GET /audit?actor&action&from&to ; GET /usage ; GET /billing/subscription
- POST /billing/checkout {plan} -> {url} (503 if Stripe unset); POST /billing/portal -> {url}
- POST /api-keys {name,scopes} -> {key shown once}; GET /api-keys; DELETE /api-keys/{id}
- Agent: POST /agent/register {bench_name,capabilities,adapter_type,org_slug?} (X-Agent-Token or API key) -> {bench_id,api_key?}; POST /agent/heartbeat {bench_id,status}; POST /agent/runs/claim {bench_id} -> run assignment or 204; POST /agent/runs/{id}/transition {to_state,detail}; POST /agent/runs/{id}/steps {steps:[...]}; POST /agent/runs/{id}/telemetry {frames:[...]} (chunked persist + publish); GET /agent/runs/{id}/state (resume)
- Webhooks: POST /webhooks/stripe (idempotent by event id), POST /webhooks/github, POST /webhooks/gitlab
- WS /ws/benches/{bench_id}?token=<jwt or api key> : server->client {type:telemetry|state|heartbeat, ...}; ping every 25s {type:ping}; client may send {type:pong}
- Agent telemetry ingest WS: WS /ws/agent/{bench_id} with X-API-Key header or ?api_key= ; agent->server telemetry frames 20Hz; server persists chunks (1s) + publishes redis bench:{id}:telemetry

## Run states
QUEUED, PROVISIONING, FLASHING_CANDIDATE, BASELINE_WARMUP, EXECUTING_SUITE, FAULT_DETECTED, ROLLBACK_INITIATED, VERIFYING_KNOWN_GOOD, QUARANTINED, PASSED, ROLLBACK_FAILED, CANCELLED
Transitions persisted in run_transitions (run_id, from_state, to_state, at, detail JSON).

## Telemetry frame
{ts: float epoch, bench_id, run_id?, loop_latency_ms, bus_error_rate, temp_c, current_a, watchdog_age_ms, voltage_v, fault: null|brownout|bus_off|latency_spike|sensor_stuck, metrics:{...}}

## Test plan YAML
name: string
steps: [{name, type: assert|wait|stimulus|measure, metric, op: lt|gt|between, threshold, duration_s, stimulus:{...}}]
sla: {max_p99_latency_ms, watchdog_timeout_ms, max_error_frame_rate, max_temp_c, assertion_failures}

## Signed bundle
{manifest:{run_id,org_id,bench_id,firmware_sha256,suite_id,created_at,files:{name:sha256}}, signature_b64, public_key_b64, payload:{run,steps,transitions,rollback_timeline,diff,traces_csv}}
Signature: Ed25519 over canonical JSON of manifest.

## Errors
{detail: string} with proper HTTP codes. 503 billing_not_configured when Stripe unset.
