"""SerialHttpAdapter — real hardware over UART, HTTP, or an MQTT bridge.

Exactly one transport is selected at construction (priority: serial >
HTTP > MQTT bridge):

UART (SERIAL_PORT, pyserial optional/guarded import)
  Line protocol, one JSON object per line, '\\n' terminated, 115200 8N1:
    -> {"cmd":"ping"}                       <- {"ok":true,...}
    -> {"cmd":"telemetry"}                  <- {telemetry frame fields}
    -> {"cmd":"flash","firmware":{...}}     <- {"ok":true}
    -> {"cmd":"set_slot","slot":"B"}        <- {"ok":true}
    -> {"cmd":"inject_fault","fault":"brownout"} <- {"ok":true}
    -> {"cmd":"health"}                     <- {"ok":true}

HTTP device (DEVICE_HTTP_URL, e.g. an ESP32/RPi device server)
    GET  {url}/health     -> {"ok":true}
    GET  {url}/telemetry  -> {telemetry frame fields}
    POST {url}/flash      {"firmware":{...}} -> {"ok":true}
    POST {url}/slot       {"slot":"B"}
    POST {url}/fault      {"fault":"brownout"}

MQTT-topic-via-HTTP bridge (MQTT_BRIDGE_URL + MQTT_TOPIC)
  For brokers fronted by an HTTP bridge (e.g. a small gateway exposing
  retained messages): telemetry is the latest retained message on
  {topic}/telemetry, commands are published to {topic}/cmd.
    GET  {bridge}/topics/{topic}/telemetry/latest -> {"payload": {...frame}}
    POST {bridge}/topics/{topic}/cmd/publish      {"payload": {"cmd":...}}

Missing hardware / missing pyserial / unreachable endpoints raise
AdapterError with the exact cause — nothing is silently faked.
"""

from __future__ import annotations

import json
import logging
import time
from typing import Any
from urllib.parse import quote

import httpx

from agent.adapters.base import AdapterError, HardwareAdapter
from agent.log import log

logger = logging.getLogger("agent.adapter.serial_http")

_FRAME_FIELDS = (
    "loop_latency_ms",
    "bus_error_rate",
    "temp_c",
    "current_a",
    "watchdog_age_ms",
    "voltage_v",
)


class SerialHttpAdapter(HardwareAdapter):
    name = "serial"

    def __init__(
        self,
        serial_port: str | None = None,
        serial_baud: int = 115200,
        device_http_url: str | None = None,
        mqtt_bridge_url: str | None = None,
        mqtt_topic: str | None = None,
        timeout_s: float = 3.0,
    ) -> None:
        if serial_port:
            self._transport = "serial"
        elif device_http_url:
            self._transport = "http"
        elif mqtt_bridge_url:
            self._transport = "mqtt_bridge"
        else:
            raise AdapterError(
                "SerialHttpAdapter needs SERIAL_PORT, DEVICE_HTTP_URL, or "
                "MQTT_BRIDGE_URL (+MQTT_TOPIC); none configured"
            )
        if self._transport == "mqtt_bridge" and not mqtt_topic:
            raise AdapterError("MQTT_TOPIC is required with MQTT_BRIDGE_URL")
        self._serial_port = serial_port
        self._serial_baud = serial_baud
        self._device_http_url = (device_http_url or "").rstrip("/")
        self._mqtt_bridge_url = (mqtt_bridge_url or "").rstrip("/")
        self._mqtt_topic = (mqtt_topic or "").strip("/")
        self._timeout_s = timeout_s
        self._serial: Any = None  # pyserial Serial, opened in connect()
        self._http = httpx.Client(timeout=timeout_s, trust_env=False)
        self._connected = False
        self._slot = "A"

    # -- lifecycle -------------------------------------------------------
    def connect(self) -> None:
        if self._transport == "serial":
            self._open_serial()
        # Prove the link with a real round-trip before claiming online.
        if not self.health_check():
            self.close()
            raise AdapterError(
                f"{self._describe()} did not answer health check within "
                f"{self._timeout_s}s — is the device powered and flashed "
                "with firmware speaking the BenchForge line/HTTP protocol?"
            )
        self._connected = True
        log(logger, logging.INFO, "adapter connected", transport=self._transport,
            target=self._describe())

    def _describe(self) -> str:
        if self._transport == "serial":
            return f"UART {self._serial_port}@{self._serial_baud}"
        if self._transport == "http":
            return f"HTTP device {self._device_http_url}"
        return f"MQTT bridge {self._mqtt_bridge_url} topic {self._mqtt_topic}"

    def _open_serial(self) -> None:
        try:
            import serial  # pyserial, optional dependency
        except ImportError as exc:
            raise AdapterError(
                "ADAPTER=serial with SERIAL_PORT requires pyserial: "
                "pip install -r requirements-optional.txt"
            ) from exc
        try:
            self._serial = serial.Serial(
                port=self._serial_port,
                baudrate=self._serial_baud,
                timeout=self._timeout_s,
                write_timeout=self._timeout_s,
            )
        except Exception as exc:  # serial.SerialException and friends
            raise AdapterError(
                f"cannot open UART {self._serial_port}: {exc}. Check the "
                "device is plugged in and the agent user has port access "
                "(dialout group / udev rules)."
            ) from exc
        self._serial.reset_input_buffer()

    def close(self) -> None:
        self._connected = False
        if self._serial is not None:
            try:
                self._serial.close()
            finally:
                self._serial = None
        self._http.close()

    def capabilities(self) -> dict[str, Any]:
        caps = super().capabilities()
        caps.update({"transport": self._transport, "target": self._describe()})
        return caps

    # -- transport primitives --------------------------------------------
    def _serial_command(self, payload: dict[str, Any]) -> dict[str, Any]:
        if self._serial is None:
            raise AdapterError("UART not open; call connect() first")
        line = (json.dumps(payload) + "\n").encode()
        try:
            self._serial.write(line)
            self._serial.flush()
            raw = self._serial.readline()
        except Exception as exc:
            raise AdapterError(f"UART I/O failed on {self._serial_port}: {exc}") from exc
        if not raw:
            raise AdapterError(
                f"UART {self._serial_port} timed out after {self._timeout_s}s "
                f"waiting for reply to {payload.get('cmd')!r}"
            )
        try:
            reply = json.loads(raw.decode("utf-8", errors="strict"))
        except (ValueError, UnicodeDecodeError) as exc:
            raise AdapterError(f"UART reply is not JSON: {raw[:120]!r}") from exc
        if not isinstance(reply, dict):
            raise AdapterError(f"UART reply is not a JSON object: {reply!r}")
        return reply

    def _http_json(self, method: str, url: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        try:
            resp = self._http.request(method, url, json=payload)
        except httpx.HTTPError as exc:
            raise AdapterError(f"{method} {url} failed: {exc}") from exc
        if resp.status_code >= 400:
            raise AdapterError(f"{method} {url} -> HTTP {resp.status_code}: {resp.text[:200]}")
        try:
            data = resp.json()
        except ValueError as exc:
            raise AdapterError(f"{method} {url} returned non-JSON body") from exc
        if not isinstance(data, dict):
            raise AdapterError(f"{method} {url} returned non-object JSON")
        return data

    def _command(self, cmd: str, extra: dict[str, Any] | None = None) -> dict[str, Any]:
        """Send a control command over the active transport; return reply."""
        payload = {"cmd": cmd, **(extra or {})}
        if self._transport == "serial":
            return self._serial_command(payload)
        if self._transport == "http":
            routes = {
                "ping": ("GET", "/health", None),
                "health": ("GET", "/health", None),
                "telemetry": ("GET", "/telemetry", None),
                "flash": ("POST", "/flash", {"firmware": payload.get("firmware", {})}),
                "set_slot": ("POST", "/slot", {"slot": payload.get("slot")}),
                "inject_fault": ("POST", "/fault", {"fault": payload.get("fault")}),
            }
            method, path, body = routes[cmd]
            return self._http_json(method, f"{self._device_http_url}{path}", body)
        # MQTT bridge: commands publish to {topic}/cmd; telemetry/health
        # read the retained {topic}/telemetry message.
        if cmd in {"telemetry", "health", "ping"}:
            topic = quote(f"{self._mqtt_topic}/telemetry", safe="")
            data = self._http_json("GET", f"{self._mqtt_bridge_url}/topics/{topic}/latest")
            inner = data.get("payload", data)
            if isinstance(inner, str):
                try:
                    inner = json.loads(inner)
                except ValueError as exc:
                    raise AdapterError("MQTT bridge telemetry payload is not JSON") from exc
            if not isinstance(inner, dict):
                raise AdapterError("MQTT bridge telemetry payload is not a JSON object")
            return {**inner, "ok": True}
        topic = quote(f"{self._mqtt_topic}/cmd", safe="")
        return self._http_json(
            "POST", f"{self._mqtt_bridge_url}/topics/{topic}/publish", {"payload": payload}
        )

    @staticmethod
    def _require_ok(reply: dict[str, Any], what: str) -> bool:
        if reply.get("ok") is False:
            log(logger, logging.WARNING, "device rejected command", what=what, reply=reply)
            return False
        return True

    # -- HardwareAdapter --------------------------------------------------
    def flash(self, firmware: dict[str, Any]) -> bool:
        # Flashing over UART/HTTP can take a while; the device acks only
        # when the image is written and verified.
        reply = self._command("flash", {"firmware": firmware})
        return self._require_ok(reply, "flash")

    def set_slot(self, slot: str) -> None:
        self._slot = self.check_slot(slot)
        reply = self._command("set_slot", {"slot": self._slot})
        if not self._require_ok(reply, "set_slot"):
            raise AdapterError(f"device rejected set_slot {self._slot}: {reply}")

    def inject_fault(self, name: str) -> None:
        normalized = self.check_fault_name(name)
        reply = self._command("inject_fault", {"fault": normalized})
        if not self._require_ok(reply, "inject_fault"):
            raise AdapterError(f"device rejected inject_fault {normalized}: {reply}")

    def read_frame(self) -> dict[str, Any]:
        reply = self._command("telemetry")
        missing = [f for f in _FRAME_FIELDS if f not in reply]
        if missing:
            raise AdapterError(
                f"telemetry frame from {self._describe()} missing fields {missing}; "
                f"got keys {sorted(reply)}"
            )
        frame: dict[str, Any] = {f: float(reply[f]) for f in _FRAME_FIELDS}
        frame["ts"] = float(reply.get("ts") or time.time())
        fault = reply.get("fault")
        frame["fault"] = fault if fault in ("brownout", "bus_off", "latency_spike", "sensor_stuck") else None
        metrics = dict(reply.get("metrics") or {})
        metrics.setdefault("slot", self._slot)
        metrics.setdefault("transport", self._transport)
        frame["metrics"] = metrics
        return frame

    def health_check(self) -> bool:
        try:
            reply = self._command("health")
        except AdapterError as exc:
            log(logger, logging.WARNING, "health check failed", error=str(exc))
            return False
        return reply.get("ok") is not False
