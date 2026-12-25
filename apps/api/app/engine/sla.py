"""SLA evaluator: telemetry window vs suite thresholds -> breaches."""

from __future__ import annotations

import math
from typing import Any

DEFAULT_SLA: dict[str, float] = {
    "max_p99_latency_ms": 50.0,
    "watchdog_timeout_ms": 500.0,
    "max_error_frame_rate": 0.05,
    "max_temp_c": 85.0,
    "assertion_failures": 0,
}


def _values(frames: list[dict], key: str) -> list[float]:
    out: list[float] = []
    for frame in frames:
        value = frame.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            out.append(float(value))
    return out


def percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    rank = max(1, math.ceil(pct / 100.0 * len(ordered)))
    return ordered[min(rank, len(ordered)) - 1]


def evaluate(
    frames: list[dict],
    sla: dict[str, Any] | None,
    *,
    assertion_failures: int = 0,
) -> list[dict[str, Any]]:
    """Return a list of breaches: {metric, observed, threshold, detail}."""
    thresholds = {**DEFAULT_SLA, **(sla or {})}
    breaches: list[dict[str, Any]] = []
    if not frames and assertion_failures <= int(thresholds["assertion_failures"]):
        return breaches

    latencies = _values(frames, "loop_latency_ms")
    if latencies:
        p99 = percentile(latencies, 99)
        limit = float(thresholds["max_p99_latency_ms"])
        if p99 > limit:
            breaches.append(
                {
                    "metric": "p99_loop_latency_ms",
                    "observed": round(p99, 3),
                    "threshold": limit,
                    "detail": f"p99 loop latency {p99:.1f}ms exceeds {limit:.1f}ms",
                }
            )

    watchdog = _values(frames, "watchdog_age_ms")
    if watchdog:
        worst = max(watchdog)
        limit = float(thresholds["watchdog_timeout_ms"])
        if worst > limit:
            breaches.append(
                {
                    "metric": "watchdog_age_ms",
                    "observed": round(worst, 3),
                    "threshold": limit,
                    "detail": f"watchdog age {worst:.0f}ms exceeds timeout {limit:.0f}ms",
                }
            )

    error_rates = _values(frames, "bus_error_rate")
    if error_rates:
        mean_rate = sum(error_rates) / len(error_rates)
        limit = float(thresholds["max_error_frame_rate"])
        if mean_rate > limit:
            breaches.append(
                {
                    "metric": "bus_error_rate",
                    "observed": round(mean_rate, 6),
                    "threshold": limit,
                    "detail": f"mean bus error rate {mean_rate:.4f} exceeds {limit:.4f}",
                }
            )

    temps = _values(frames, "temp_c")
    if temps:
        hottest = max(temps)
        limit = float(thresholds["max_temp_c"])
        if hottest > limit:
            breaches.append(
                {
                    "metric": "temp_c",
                    "observed": round(hottest, 3),
                    "threshold": limit,
                    "detail": f"temperature {hottest:.1f}C exceeds {limit:.1f}C",
                }
            )

    allowed_failures = int(thresholds["assertion_failures"])
    if assertion_failures > allowed_failures:
        breaches.append(
            {
                "metric": "assertion_failures",
                "observed": assertion_failures,
                "threshold": allowed_failures,
                "detail": f"{assertion_failures} assertion failures exceed allowance "
                f"{allowed_failures}",
            }
        )

    return breaches
