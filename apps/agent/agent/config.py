"""Agent configuration from environment variables.

Contract env (packages/contracts/CONTRACTS.md):
  API_URL, AGENT_REGISTRATION_TOKEN or BENCHFORGE_API_KEY, BENCH_NAME,
  ORG_SLUG, ADAPTER=virtual|serial, AGENT_DEMO_MODE, TELEMETRY_HZ=20

Additional operational env (all optional, sensible defaults):
  DEMO_INTERVAL_S, DEMO_FAULT_DELAY_S, HEARTBEAT_S, CLAIM_POLL_S,
  WARMUP_S, VERIFY_S, VIRTUAL_SEED, LOG_LEVEL,
  SERIAL_PORT, SERIAL_BAUD, DEVICE_HTTP_URL, MQTT_BRIDGE_URL, MQTT_TOPIC
"""

from __future__ import annotations

import os
from dataclasses import dataclass


def _bool(raw: str | None, default: bool = False) -> bool:
    if raw is None or raw == "":
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _float(raw: str | None, default: float) -> float:
    return float(raw) if raw not in (None, "") else default


def _int(raw: str | None, default: int) -> int:
    return int(raw) if raw not in (None, "") else default


@dataclass(frozen=True)
class AgentConfig:
    api_url: str = "http://localhost:8000"
    registration_token: str | None = None
    api_key: str | None = None
    bench_name: str = "bench-01"
    org_slug: str | None = None
    adapter: str = "virtual"  # virtual | serial
    demo_mode: bool = False
    telemetry_hz: float = 20.0

    demo_interval_s: float = 90.0
    demo_fault_delay_s: float = 6.0
    heartbeat_s: float = 10.0
    claim_poll_s: float = 2.0
    warmup_s: float = 2.0
    verify_s: float = 3.0
    virtual_seed: int = 42
    log_level: str = "INFO"

    # Serial / HTTP / MQTT-bridge adapter settings (ADAPTER=serial)
    serial_port: str | None = None
    serial_baud: int = 115200
    device_http_url: str | None = None
    mqtt_bridge_url: str | None = None
    mqtt_topic: str | None = None

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> "AgentConfig":
        e = os.environ if env is None else env
        cfg = cls(
            api_url=(e.get("API_URL") or "http://localhost:8000").rstrip("/"),
            registration_token=e.get("AGENT_REGISTRATION_TOKEN") or None,
            api_key=e.get("BENCHFORGE_API_KEY") or None,
            bench_name=e.get("BENCH_NAME") or "bench-01",
            org_slug=e.get("ORG_SLUG") or None,
            adapter=(e.get("ADAPTER") or "virtual").strip().lower(),
            demo_mode=_bool(e.get("AGENT_DEMO_MODE")),
            telemetry_hz=_float(e.get("TELEMETRY_HZ"), 20.0),
            demo_interval_s=_float(e.get("DEMO_INTERVAL_S"), 90.0),
            demo_fault_delay_s=_float(e.get("DEMO_FAULT_DELAY_S"), 6.0),
            heartbeat_s=_float(e.get("HEARTBEAT_S"), 10.0),
            claim_poll_s=_float(e.get("CLAIM_POLL_S"), 2.0),
            warmup_s=_float(e.get("WARMUP_S"), 2.0),
            verify_s=_float(e.get("VERIFY_S"), 3.0),
            virtual_seed=_int(e.get("VIRTUAL_SEED"), 42),
            log_level=e.get("LOG_LEVEL") or "INFO",
            serial_port=e.get("SERIAL_PORT") or None,
            serial_baud=_int(e.get("SERIAL_BAUD"), 115200),
            device_http_url=(e.get("DEVICE_HTTP_URL") or "").rstrip("/") or None,
            mqtt_bridge_url=(e.get("MQTT_BRIDGE_URL") or "").rstrip("/") or None,
            mqtt_topic=e.get("MQTT_TOPIC") or None,
        )
        cfg.validate()
        return cfg

    def validate(self) -> None:
        if self.adapter not in {"virtual", "serial"}:
            raise ValueError(f"ADAPTER must be 'virtual' or 'serial', got {self.adapter!r}")
        if not self.registration_token and not self.api_key:
            raise ValueError(
                "Set AGENT_REGISTRATION_TOKEN (with ORG_SLUG) or BENCHFORGE_API_KEY"
            )
        if self.registration_token and not self.api_key and not self.org_slug:
            raise ValueError("ORG_SLUG is required with the registration-token flow")
        if not (1.0 <= self.telemetry_hz <= 200.0):
            raise ValueError(f"TELEMETRY_HZ out of range: {self.telemetry_hz}")
        if self.demo_interval_s < 5:
            raise ValueError("DEMO_INTERVAL_S must be >= 5")
        if self.adapter == "serial" and not (
            self.serial_port or self.device_http_url or self.mqtt_bridge_url
        ):
            raise ValueError(
                "ADAPTER=serial needs one of SERIAL_PORT, DEVICE_HTTP_URL, "
                "or MQTT_BRIDGE_URL (+ MQTT_TOPIC)"
            )
        if self.mqtt_bridge_url and not self.mqtt_topic:
            raise ValueError("MQTT_TOPIC is required with MQTT_BRIDGE_URL")
