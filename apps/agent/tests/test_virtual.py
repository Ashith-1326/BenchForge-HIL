import statistics

import pytest

from agent.adapters.base import AdapterError
from agent.adapters.virtual import VirtualTwinAdapter


def make(seed=42):
    twin = VirtualTwinAdapter(seed=seed, dt=0.05, start_ts=1_700_000_000.0)
    twin.connect()
    return twin


def frames(twin, n=200):
    return [twin.read_frame() for _ in range(n)]


def test_deterministic_frames():
    a = frames(make(), 100)
    b = frames(make(), 100)
    assert a == b
    c = frames(make(seed=7), 100)
    assert a != c


def test_baseline_physics():
    fs = frames(make(), 400)
    assert 6.5 < statistics.median(f["loop_latency_ms"] for f in fs) < 9.5
    assert all(11.5 < f["voltage_v"] < 12.5 for f in fs)
    assert statistics.mean(f["bus_error_rate"] for f in fs) < 0.005
    assert fs[-1]["temp_c"] > fs[0]["temp_c"]  # ramp toward operating temp
    assert all(f["fault"] is None for f in fs)
    assert all(f["watchdog_age_ms"] < 100 for f in fs)


def test_brownout_sags_voltage_and_watchdog_grows():
    twin = make()
    frames(twin, 20)
    twin.inject_fault("brownout")
    fs = frames(twin, 40)
    assert statistics.mean(f["voltage_v"] for f in fs) < 9.0
    assert fs[-1]["watchdog_age_ms"] > 1000  # 40 steps * 50ms unkicked
    assert twin.health_check() is False


def test_bus_off_error_rate_spike():
    twin = make()
    base = statistics.mean(f["bus_error_rate"] for f in frames(twin, 50))
    twin.inject_fault("bus_off")
    faulted = statistics.mean(f["bus_error_rate"] for f in frames(twin, 50))
    assert faulted > 0.2 > base


def test_latency_spike_breaches_p99():
    twin = make()
    twin.inject_fault("latency_spike")
    fs = frames(twin, 100)
    assert statistics.median(f["loop_latency_ms"] for f in fs) > 40


def test_sensor_stuck_freezes_temp_and_counts_assertions():
    twin = make()
    frames(twin, 20)
    twin.inject_fault("sensor_stuck")
    fs = frames(twin, 30)
    assert len({f["temp_c"] for f in fs}) == 1
    assert fs[-1]["metrics"]["assertion_failures"] == 30


def test_known_good_flash_recovers_candidate_flash_does_not():
    twin = make()
    twin.inject_fault("brownout")
    frames(twin, 20)
    assert twin.flash({"version": "1.5.0-rc1", "slot": "B"}) is True
    assert frames(twin, 5)[-1]["fault"] == "brownout"
    assert twin.flash({"version": "1.4.2", "slot": "A", "known_good": True}) is True
    fs = frames(twin, 20)
    assert all(f["fault"] is None for f in fs)
    assert statistics.mean(f["voltage_v"] for f in fs) > 11.5
    assert twin.health_check() is True


def test_invalid_fault_and_slot_rejected():
    twin = make()
    with pytest.raises(AdapterError):
        twin.inject_fault("explode")
    with pytest.raises(AdapterError):
        twin.set_slot("C")
