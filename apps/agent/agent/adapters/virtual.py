"""VirtualTwinAdapter — deterministic, seeded, time-stepped device twin.

Physics model (per step dt, default 1/20 s):
  - loop latency: lognormal around ~8 ms p50
  - bus error rate: ~0.1% baseline
  - temperature: first-order ramp toward a load-dependent target (~55 C)
  - current: ~1.8 A with load noise; voltage: 12 V rail with small noise
  - watchdog age: resets every step while healthy (~dt), grows unbounded
    when the firmware stops kicking it

Faults:
  - brownout:      rail sags to ~7.5 V, watchdog stops being kicked
                   (age grows past any sane timeout), current droops
  - bus_off:       bus error rate spikes to ~35%
  - latency_spike: loop latency x6+ (p99 SLA breach), watchdog age rises
  - sensor_stuck:  temperature reading frozen, firmware assertion counter
                   increments every step

Recovery: flashing firmware marked known-good (known_good=True, or a
version previously recorded as known-good) clears the active fault and
resets the watchdog/assertion counters — this is what makes rollback
verification meaningful. Flashing a candidate does not clear a fault.

Determinism: given the same seed, start_ts, dt and call sequence, frames
are bit-identical. ts advances by dt per frame from start_ts.
"""

from __future__ import annotations

import math
import random
import time
from typing import Any

from agent.adapters.base import AdapterError, HardwareAdapter


class VirtualTwinAdapter(HardwareAdapter):
    name = "virtual"

    def __init__(
        self,
        seed: int = 42,
        dt: float = 0.05,
        start_ts: float | None = None,
        known_good_version: str | None = None,
    ) -> None:
        self._rng = random.Random(seed)
        self._dt = dt
        self._start_ts = time.time() if start_ts is None else start_ts
        self._tick = 0
        self._connected = False
        self._slot = "A"
        self._firmware_version: str | None = None
        self._known_good_version = known_good_version
        self._fault: str | None = None
        # physical state
        self._temp_c = 31.0
        self._stuck_temp_c: float | None = None
        self._watchdog_age_ms = 0.0
        self._assertion_failures = 0
        self._flash_count = 0

    # -- lifecycle -------------------------------------------------------
    def connect(self) -> None:
        self._connected = True

    def close(self) -> None:
        self._connected = False

    def _require_connected(self) -> None:
        if not self._connected:
            raise AdapterError("virtual twin not connected; call connect() first")

    # -- commands --------------------------------------------------------
    def flash(self, firmware: dict[str, Any]) -> bool:
        self._require_connected()
        version = str(firmware.get("version") or firmware.get("id") or "unknown")
        slot = firmware.get("slot")
        if slot:
            self.set_slot(str(slot))
        self._firmware_version = version
        self._flash_count += 1
        is_known_good = bool(firmware.get("known_good") or firmware.get("is_known_good")) or (
            self._known_good_version is not None and version == self._known_good_version
        )
        if is_known_good:
            self._known_good_version = version
            # Known-good image boots clean: fault cleared, watchdog kicked,
            # assertion counter reset, rail restored.
            self._fault = None
            self._stuck_temp_c = None
            self._watchdog_age_ms = 0.0
            self._assertion_failures = 0
        return True

    def set_slot(self, slot: str) -> None:
        self._slot = self.check_slot(slot)

    def inject_fault(self, name: str) -> None:
        self._require_connected()
        normalized = self.check_fault_name(name)
        if normalized == "none":
            self._fault = None
            self._stuck_temp_c = None
            self._watchdog_age_ms = 0.0
            return
        if normalized == "sensor_stuck" and self._fault != "sensor_stuck":
            self._stuck_temp_c = self._temp_c
        self._fault = normalized

    def health_check(self) -> bool:
        if not self._connected:
            return False
        if self._fault == "brownout":
            return False
        return self._watchdog_age_ms < 1000.0

    def capabilities(self) -> dict[str, Any]:
        caps = super().capabilities()
        caps.update({"deterministic": True, "dt_s": self._dt})
        return caps

    # -- telemetry -------------------------------------------------------
    def read_frame(self) -> dict[str, Any]:
        self._require_connected()
        rng = self._rng
        dt = self._dt
        self._tick += 1
        fault = self._fault

        # Temperature: first-order approach to load target.
        load = 0.72 + 0.08 * math.sin(self._tick * dt / 17.0)
        target_temp = 24.0 + 44.0 * load  # ~55 C at nominal load
        if fault == "sensor_stuck":
            # Sensor frozen; the die keeps heating underneath.
            self._temp_c += (target_temp + 18.0 - self._temp_c) * (dt / 25.0)
            reported_temp = float(self._stuck_temp_c if self._stuck_temp_c is not None else self._temp_c)
            self._assertion_failures += 1
        else:
            self._temp_c += (target_temp - self._temp_c) * (dt / 25.0)
            reported_temp = self._temp_c + rng.gauss(0.0, 0.08)

        # Loop latency: lognormal, p50 ~8 ms.
        latency = 8.0 * math.exp(rng.gauss(0.0, 0.18))
        if fault == "latency_spike":
            latency = latency * 6.5 + rng.uniform(15.0, 45.0)
        elif fault == "bus_off":
            latency *= 1.8  # retries on a dead bus

        # Bus error rate.
        error_rate = max(0.0, 0.001 + rng.gauss(0.0, 0.0006))
        if fault == "bus_off":
            error_rate = min(0.95, 0.35 + abs(rng.gauss(0.0, 0.05)))

        # Rail voltage / current.
        voltage = 12.0 + rng.gauss(0.0, 0.05)
        current = 1.55 + 0.5 * load + rng.gauss(0.0, 0.04)
        if fault == "brownout":
            voltage = 7.5 + rng.gauss(0.0, 0.25)
            current *= 0.55

        # Watchdog: kicked every loop while firmware is alive.
        if fault == "brownout":
            self._watchdog_age_ms += dt * 1000.0  # MCU browning out, no kick
        elif fault == "latency_spike":
            self._watchdog_age_ms = latency + rng.uniform(0.0, 30.0)
        else:
            self._watchdog_age_ms = dt * 1000.0 * rng.uniform(0.6, 1.0)

        return {
            "ts": self._start_ts + self._tick * dt,
            "loop_latency_ms": round(latency, 3),
            "bus_error_rate": round(error_rate, 6),
            "temp_c": round(reported_temp, 3),
            "current_a": round(current, 3),
            "watchdog_age_ms": round(self._watchdog_age_ms, 3),
            "voltage_v": round(voltage, 3),
            "fault": fault,
            "metrics": {
                "tick": self._tick,
                "slot": self._slot,
                "firmware_version": self._firmware_version,
                "assertion_failures": self._assertion_failures,
                "load": round(load, 3),
                "flash_count": self._flash_count,
            },
        }
