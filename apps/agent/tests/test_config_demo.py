import asyncio

import pytest

from agent.adapters.virtual import VirtualTwinAdapter
from agent.client import ApiError
from agent.config import AgentConfig
from agent.runner import Runner
from tests.test_runner import FakeClient


def test_config_defaults_and_validation():
    cfg = AgentConfig.from_env({"BENCHFORGE_API_KEY": "bf_live_x"})
    assert cfg.api_url == "http://localhost:8000"
    assert cfg.telemetry_hz == 20
    assert cfg.adapter == "virtual"
    with pytest.raises(ValueError, match="AGENT_REGISTRATION_TOKEN"):
        AgentConfig.from_env({})
    with pytest.raises(ValueError, match="ORG_SLUG"):
        AgentConfig.from_env({"AGENT_REGISTRATION_TOKEN": "t"})
    with pytest.raises(ValueError, match="ADAPTER"):
        AgentConfig.from_env({"BENCHFORGE_API_KEY": "k", "ADAPTER": "usb"})
    with pytest.raises(ValueError, match="SERIAL_PORT"):
        AgentConfig.from_env({"BENCHFORGE_API_KEY": "k", "ADAPTER": "serial"})


class DemoFakeClient(FakeClient):
    def __init__(self, forbid_writes=False):
        super().__init__()
        self.forbid_writes = forbid_writes
        self.created_runs = []
        self.fault_requests = []

    def _guard(self):
        if self.forbid_writes:
            raise ApiError(403, "insufficient scope")

    async def list_projects(self):
        return []

    async def create_project(self, name, slug, description=""):
        self._guard()
        return {"id": "proj-1", "slug": slug}

    async def list_firmware(self, project_id=None):
        return []

    async def create_firmware(self, body):
        self._guard()
        return {"id": f"fw-{body['version']}", **body}

    async def list_suites(self, project_id=None):
        return []

    async def create_suite(self, body):
        self._guard()
        return {"id": "suite-1", **body}

    async def create_run(self, bench_id, firmware_id, suite_id, trigger="demo"):
        self._guard()
        self.created_runs.append((bench_id, firmware_id, suite_id, trigger))
        return {"id": "run-demo"}

    async def quarantine_release(self, bench_id, reason):
        return {"ok": True}

    async def inject_fault(self, bench_id, fault):
        self.fault_requests.append(fault)
        return {"ok": True}


def make_demo_runner(fake):
    config = AgentConfig(api_key="k", demo_mode=True, telemetry_hz=50,
                         demo_interval_s=30, demo_fault_delay_s=0.1)
    twin = VirtualTwinAdapter(seed=1, dt=0.02)
    twin.connect()
    runner = Runner(config, fake, twin, ws_enabled=False)
    runner.bench_id = "bench-1"
    return runner, twin


def test_demo_cycle_creates_assets_run_and_injects_rotating_fault():
    async def scenario():
        fake = DemoFakeClient()
        runner, twin = make_demo_runner(fake)
        try:
            await runner._demo_cycle_once()
            await asyncio.sleep(2.6)  # fault delay + relay-observation window
            return fake, twin.read_frame()["fault"], runner
        finally:
            await runner.stop()

    fake, twin_fault, runner = asyncio.run(scenario())
    assert fake.created_runs == [("bench-1", "fw-1.5.0-rc1", "suite-1", "demo")]
    assert fake.fault_requests == ["brownout"]  # first in rotation, via API
    # Relay never arrived (fake has no WS), so local fallback applied it.
    assert runner._last_fault_applied[0] == "brownout"
    assert twin_fault == "brownout"


def test_demo_disables_itself_without_write_scope():
    async def scenario():
        fake = DemoFakeClient(forbid_writes=True)
        runner, _twin = make_demo_runner(fake)
        try:
            await runner._demo_loop()  # returns after disabling, no spam loop
            return runner
        finally:
            await runner.stop()

    runner = asyncio.run(scenario())
    assert runner._demo_disabled is True
