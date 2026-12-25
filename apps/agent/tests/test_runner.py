"""Runner state-machine tests with an in-process API client double.

The double exists ONLY here; production code talks real HTTP (see
test_client_stub.py for the wire-level proof).
"""

import asyncio

from agent.adapters.virtual import VirtualTwinAdapter
from agent.config import AgentConfig
from agent.runner import Runner, evaluate_sla, parse_plan

PLAN = {
    "name": "regression",
    "steps": [
        {"name": "settle", "type": "wait", "duration_s": 0.4},
        {"name": "latency", "type": "measure", "metric": "loop_latency_ms",
         "op": "lt", "threshold": 30, "duration_s": 0.4},
        {"name": "rail", "type": "assert", "metric": "voltage_v",
         "op": "gt", "threshold": 11},
    ],
    "sla": {"max_p99_latency_ms": 30, "watchdog_timeout_ms": 500,
            "max_error_frame_rate": 0.02, "max_temp_c": 85,
            "assertion_failures": 0},
}


class FakeClient:
    def __init__(self):
        self.bench_id = "bench-1"
        self.api_key = "bf_live_test_secret"
        self.transitions = []
        self.steps = []
        self.telemetry = []
        self.heartbeats = []
        self.inflight = []
        self.states = {}

    async def register(self, bench_name, capabilities, adapter_type, org_slug):
        return {"bench_id": self.bench_id}

    async def heartbeat(self, bench_id, status):
        self.heartbeats.append((bench_id, status))

    async def claim_run(self, bench_id):
        return None

    async def transition(self, run_id, to_state, detail):
        self.transitions.append((run_id, to_state, detail))

    async def post_steps(self, run_id, steps):
        self.steps.extend(steps)

    async def post_telemetry(self, run_id, frames):
        self.telemetry.extend(frames)

    async def get_run_state(self, run_id):
        return self.states.get(run_id, {})

    async def get_run(self, run_id):
        return {}

    async def list_runs(self, bench_id, status=None):
        return self.inflight

    def ws_agent_url(self, bench_id):
        return f"ws://localhost/ws/agent/{bench_id}"


def make_runner(fake):
    config = AgentConfig(api_key="bf_live_test_secret", telemetry_hz=50,
                         warmup_s=0.3, verify_s=0.4, heartbeat_s=0.2)
    twin = VirtualTwinAdapter(seed=42, dt=0.02)
    twin.connect()
    runner = Runner(config, fake, twin, ws_enabled=False)
    runner.bench_id = "bench-1"
    return runner


def assignment(plan=None):
    return {
        "id": "run-1",
        "firmware": {"id": "fw-cand", "version": "1.5.0-rc1", "slot": "B"},
        "suite": {"id": "suite-1", "plan_json": plan or PLAN, "sla": PLAN["sla"]},
        "last_known_good_firmware": {"id": "fw-kg", "version": "1.4.2", "slot": "A"},
    }


def states(fake):
    return [t[1] for t in fake.transitions]


def test_passing_run_state_sequence():
    async def scenario():
        fake = FakeClient()
        runner = make_runner(fake)
        try:
            final = await runner.execute_run(assignment())
            await asyncio.sleep(0.3)  # let HTTP-fallback telemetry drain
            return final, fake
        finally:
            await runner.stop()

    final, fake = asyncio.run(scenario())
    assert final == "PASSED"
    assert states(fake) == ["PROVISIONING", "FLASHING_CANDIDATE",
                            "BASELINE_WARMUP", "EXECUTING_SUITE", "PASSED"]
    assert [s["status"] for s in fake.steps] == ["passed"] * 3
    assert fake.telemetry, "telemetry should stream via HTTP fallback"
    frame = fake.telemetry[0]
    for field in ("ts", "bench_id", "run_id", "loop_latency_ms", "bus_error_rate",
                  "temp_c", "current_a", "watchdog_age_ms", "voltage_v", "fault"):
        assert field in frame


def test_fault_run_rolls_back_and_quarantines():
    plan = {
        "name": "faulty",
        "steps": [
            {"name": "settle", "type": "wait", "duration_s": 0.3},
            {"name": "inject", "type": "stimulus",
             "stimulus": {"fault": "brownout"}},
            {"name": "soak", "type": "wait", "duration_s": 5},
        ],
        "sla": PLAN["sla"],
    }

    async def scenario():
        fake = FakeClient()
        runner = make_runner(fake)
        try:
            return await runner.execute_run(assignment(plan)), fake, runner
        finally:
            await runner.stop()

    final, fake, runner = asyncio.run(scenario())
    assert final == "QUARANTINED"
    assert states(fake) == ["PROVISIONING", "FLASHING_CANDIDATE",
                            "BASELINE_WARMUP", "EXECUTING_SUITE",
                            "FAULT_DETECTED", "ROLLBACK_INITIATED",
                            "VERIFYING_KNOWN_GOOD", "QUARANTINED"]
    fault_detail = fake.transitions[4][2]
    assert any(b["metric"] == "watchdog_age_ms" for b in fault_detail["breaches"])
    assert runner.status == "quarantined"


def test_resume_verifying_known_good():
    async def scenario():
        fake = FakeClient()
        fake.inflight = [{"id": "run-9", "status": "VERIFYING_KNOWN_GOOD",
                          "last_known_good_firmware": {"id": "fw-kg", "version": "1.4.2"}}]
        fake.states = {"run-9": {"state": "VERIFYING_KNOWN_GOOD"}}
        runner = make_runner(fake)
        runner._ensure_telemetry()
        try:
            await runner.resume_inflight()
            return fake
        finally:
            await runner.stop()

    fake = asyncio.run(scenario())
    # Already verifying: re-flash + verify + quarantine, no duplicate states.
    assert states(fake) == ["QUARANTINED"]


def test_parse_plan_yaml_and_sla_merge():
    steps, sla = parse_plan({
        "plan_yaml": "name: x\nsteps:\n  - {name: w, type: wait, duration_s: 1}\n",
        "sla": {"max_temp_c": 70},
    })
    assert steps[0]["name"] == "w"
    assert sla["max_temp_c"] == 70
    assert sla["max_p99_latency_ms"] == 30  # default filled


def test_evaluate_sla_breaches():
    frame = {"loop_latency_ms": 90.0, "watchdog_age_ms": 900.0,
             "bus_error_rate": 0.4, "temp_c": 99.0,
             "metrics": {"assertion_failures": 2}}
    _, sla = parse_plan({"sla": PLAN["sla"]})
    metrics = {b["metric"] for b in evaluate_sla([frame] * 20, sla)}
    assert metrics == {"p99_loop_latency_ms", "watchdog_age_ms",
                       "bus_error_rate", "temp_c", "assertion_failures"}
    healthy = {"loop_latency_ms": 8.0, "watchdog_age_ms": 40.0,
               "bus_error_rate": 0.001, "temp_c": 55.0,
               "metrics": {"assertion_failures": 0}}
    assert evaluate_sla([healthy] * 20, sla) == []
