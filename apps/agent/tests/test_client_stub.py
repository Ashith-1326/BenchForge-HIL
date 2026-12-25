"""Wire-level tests: real AgentClient + SerialHttpAdapter against a local
stub HTTP server (proves register/heartbeat/claim + device HTTP paths)."""

import asyncio
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from agent.adapters.base import AdapterError
from agent.adapters.serial_http import SerialHttpAdapter
from agent.client import AgentClient, ApiError


class StubHandler(BaseHTTPRequestHandler):
    requests = []

    def log_message(self, *args):
        return None  # silence stub server logging

    def _reply(self, code, payload=None):
        body = json.dumps(payload).encode() if payload is not None else b""
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _record(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        body = json.loads(raw) if raw else None
        StubHandler.requests.append(
            (self.command, self.path, dict(self.headers), body))
        return body

    def do_GET(self):
        self._record()
        if self.path == "/health":
            self._reply(200, {"ok": True})
        elif self.path == "/telemetry":
            self._reply(200, {"loop_latency_ms": 9.1, "bus_error_rate": 0.001,
                              "temp_c": 54.0, "current_a": 1.9,
                              "watchdog_age_ms": 45.0, "voltage_v": 12.01,
                              "fault": None, "metrics": {"assertion_failures": 0}})
        elif self.path.startswith("/api/v1/agent/runs/") and self.path.endswith("/state"):
            self._reply(200, {"state": "EXECUTING_SUITE"})
        else:
            self._reply(404, {"detail": "not found"})

    def do_POST(self):
        body = self._record()
        routes = {
            "/api/v1/agent/register": (200, {"bench_id": "bench-42",
                                             "api_key": "bf_live_issued_secret"}),
            "/api/v1/agent/heartbeat": (200, {"ok": True}),
            "/api/v1/agent/runs/claim": (204, None),
            "/flash": (200, {"ok": True}),
            "/slot": (200, {"ok": True}),
            "/fault": (200, {"ok": True}),
        }
        if self.path in routes:
            code, payload = routes[self.path]
            self._reply(code, payload)
        elif self.path.startswith("/api/v1/agent/runs/"):
            self._reply(200, {"ok": True})
        else:
            self._reply(404, {"detail": f"no route {self.path}"})


@pytest.fixture()
def stub_url():
    StubHandler.requests = []
    server = ThreadingHTTPServer(("127.0.0.1", 0), StubHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()


def test_register_heartbeat_claim_over_http(stub_url):
    async def scenario():
        client = AgentClient(stub_url, registration_token="reg-token-123")
        try:
            reg = await client.register("bench-01", {"adapter": "virtual"},
                                        "virtual", "acme")
            assert reg["bench_id"] == "bench-42"
            assert client.api_key == "bf_live_issued_secret"  # issued key adopted
            await client.heartbeat("bench-42", "online")
            assert await client.claim_run("bench-42") is None  # 204 = no work
            await client.transition("run-1", "PROVISIONING", {"x": 1})
            state = await client.get_run_state("run-1")
            assert state["state"] == "EXECUTING_SUITE"
            assert client.ws_agent_url("bench-42").startswith("ws://127.0.0.1:")
            assert "/ws/agent/bench-42?api_key=" in client.ws_agent_url("bench-42")
        finally:
            await client.close()

    asyncio.run(scenario())
    by_path = {(m, p): ({k.lower(): v for k, v in h.items()}, b) for m, p, h, b in StubHandler.requests}
    headers, body = by_path[("POST", "/api/v1/agent/register")]
    assert headers.get("x-agent-token") == "reg-token-123"
    assert body == {"bench_name": "bench-01", "capabilities": {"adapter": "virtual"},
                    "adapter_type": "virtual", "org_slug": "acme"}
    headers, body = by_path[("POST", "/api/v1/agent/heartbeat")]
    assert headers.get("x-api-key") == "bf_live_issued_secret"
    assert body == {"bench_id": "bench-42", "status": "online"}
    _, body = by_path[("POST", "/api/v1/agent/runs/claim")]
    assert body == {"bench_id": "bench-42"}


def test_api_error_surfaces_detail(stub_url):
    async def scenario():
        client = AgentClient(stub_url, api_key="bf_live_x")
        try:
            with pytest.raises(ApiError) as excinfo:
                await client.get_run("missing")
            assert excinfo.value.status == 404
        finally:
            await client.close()

    asyncio.run(scenario())


def test_serial_http_adapter_against_device_stub(stub_url):
    adapter = SerialHttpAdapter(device_http_url=stub_url)
    adapter.connect()
    frame = adapter.read_frame()
    assert frame["voltage_v"] == 12.01
    assert frame["metrics"]["transport"] == "http"
    assert adapter.flash({"version": "1.5.0", "slot": "B"}) is True
    adapter.set_slot("B")
    adapter.inject_fault("brownout")
    assert adapter.health_check() is True
    adapter.close()
    paths = [p for _, p, _, _ in StubHandler.requests]
    assert paths == ["/health", "/telemetry", "/flash", "/slot", "/fault", "/health"]


def test_serial_adapter_clear_errors_when_hardware_absent():
    with pytest.raises(AdapterError, match="SERIAL_PORT"):
        SerialHttpAdapter()
    adapter = SerialHttpAdapter(device_http_url="http://127.0.0.1:1", timeout_s=0.5)
    with pytest.raises(AdapterError, match="health check"):
        adapter.connect()
    adapter.close()
