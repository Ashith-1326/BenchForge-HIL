"""HardwareAdapter ABC — the contract every bench backend implements."""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any

FAULTS = ("brownout", "bus_off", "latency_spike", "sensor_stuck")


class AdapterError(RuntimeError):
    """Raised when hardware is absent/unreachable or a command fails hard."""


class HardwareAdapter(ABC):
    """Synchronous adapter interface.

    The runner calls read_frame() from its telemetry task (the sole reader,
    under a lock shared with fault/flash commands), so implementations do
    not need internal locking. read_frame() must return a telemetry dict
    matching the contract frame (minus bench_id/run_id, which the runner
    stamps): ts, loop_latency_ms, bus_error_rate, temp_c, current_a,
    watchdog_age_ms, voltage_v, fault, metrics{...}.
    """

    name: str = "base"

    @abstractmethod
    def connect(self) -> None:
        """Open the device/link. Raise AdapterError with a clear reason."""

    @abstractmethod
    def flash(self, firmware: dict[str, Any]) -> bool:
        """Flash firmware ({id, version, slot, sha256, artifact_uri,
        known_good?...}). Return True on verified success."""

    @abstractmethod
    def set_slot(self, slot: str) -> None:
        """Select boot slot 'A' or 'B'."""

    @abstractmethod
    def read_frame(self) -> dict[str, Any]:
        """Advance/read one telemetry frame."""

    @abstractmethod
    def inject_fault(self, name: str) -> None:
        """Inject a fault by name (FAULTS) or 'none' to clear."""

    @abstractmethod
    def health_check(self) -> bool:
        """True if the device is responsive and electrically sane."""

    @abstractmethod
    def close(self) -> None:
        """Release the device/link."""

    def capabilities(self) -> dict[str, Any]:
        return {"adapter": self.name, "faults": list(FAULTS), "slots": ["A", "B"]}

    @staticmethod
    def check_fault_name(name: str) -> str:
        normalized = (name or "none").strip().lower()
        if normalized not in FAULTS and normalized != "none":
            raise AdapterError(f"unknown fault {name!r}; expected one of {FAULTS} or 'none'")
        return normalized

    @staticmethod
    def check_slot(slot: str) -> str:
        normalized = (slot or "A").strip().upper()
        if normalized not in {"A", "B"}:
            raise AdapterError(f"invalid slot {slot!r}; expected 'A' or 'B'")
        return normalized
