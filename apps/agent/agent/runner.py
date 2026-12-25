"""Runner: claim loop, plan execution, SLA evaluation, rollback, telemetry.

State machine driven via API transitions (contract run states):
  PROVISIONING -> FLASHING_CANDIDATE -> BASELINE_WARMUP -> EXECUTING_SUITE
    -> PASSED
    -> FAULT_DETECTED -> ROLLBACK_INITIATED -> (flash last-known-good)
       -> VERIFYING_KNOWN_GOOD -> QUARANTINED | ROLLBACK_FAILED

Telemetry: a producer task is the sole adapter reader (20 Hz default),
stamping bench_id/run_id/seq onto frames and keeping a rolling hub the
runner evaluates SLA against. A consumer streams frames over
WS /ws/agent/{bench_id} with exponential-backoff reconnect + resync
(hello with last_seq, buffered frames flushed); while the WS is down it
falls back to HTTP POST /agent/runs/{id}/telemetry batches. The same WS
carries server->agent fault-injection commands, applied to the adapter.

On startup the runner queries the API for in-flight runs on this bench
and resumes them safely: rollback-phase runs are re-flashed with the
known-good image and verified; interrupted execution is treated as a
fault and rolled back. QUARANTINED/PASSED/etc. are terminal.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import logging
import math
import threading
import time
from collections import deque
from typing import Any

import yaml

from agent.adapters.base import FAULTS, AdapterError, HardwareAdapter
from agent.client import ApiError, backoff_delay
from agent.config import AgentConfig
from agent.log import log

logger = logging.getLogger("agent.runner")

TERMINAL_STATES = {"PASSED", "QUARANTINED", "ROLLBACK_FAILED", "CANCELLED"}
ROLLBACK_STATES = {"FAULT_DETECTED", "ROLLBACK_INITIATED", "VERIFYING_KNOWN_GOOD"}
EXECUTION_STATES = {"QUEUED", "PROVISIONING", "FLASHING_CANDIDATE",
                    "BASELINE_WARMUP", "EXECUTING_SUITE"}

DEFAULT_SLA: dict[str, float] = {
    "max_p99_latency_ms": 30.0,
    "watchdog_timeout_ms": 500.0,
    "max_error_frame_rate": 0.02,
    "max_temp_c": 85.0,
    "assertion_failures": 0,
}

DEMO_PLAN_YAML = """\
name: demo-regression
steps:
  - {name: settle, type: wait, duration_s: 3}
  - {name: loop-latency, type: measure, metric: loop_latency_ms, op: lt, threshold: 30, duration_s: 3}
  - {name: rail-voltage, type: assert, metric: voltage_v, op: gt, threshold: 11}
  - {name: soak, type: wait, duration_s: 4}
  - {name: bus-health, type: measure, metric: bus_error_rate, op: lt, threshold: 0.02, duration_s: 2}
sla: {max_p99_latency_ms: 30, watchdog_timeout_ms: 500, max_error_frame_rate: 0.02, max_temp_c: 85, assertion_failures: 0}
"""


def percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    rank = max(1, math.ceil(pct / 100.0 * len(ordered)))
    return ordered[min(rank, len(ordered)) - 1]


def evaluate_sla(frames: list[dict[str, Any]], sla: dict[str, Any],
                 step_assertion_failures: int = 0) -> list[dict[str, Any]]:
    """Return SLA breaches over a frame window (empty list = healthy)."""
    breaches: list[dict[str, Any]] = []
    if frames:
        p99 = percentile([float(f["loop_latency_ms"]) for f in frames], 99)
        if p99 > float(sla["max_p99_latency_ms"]):
            breaches.append({"metric": "p99_loop_latency_ms", "value": round(p99, 3),
                             "limit": sla["max_p99_latency_ms"]})
        watchdog = max(float(f["watchdog_age_ms"]) for f in frames)
        if watchdog > float(sla["watchdog_timeout_ms"]):
            breaches.append({"metric": "watchdog_age_ms", "value": round(watchdog, 3),
                             "limit": sla["watchdog_timeout_ms"]})
        error_rate = sum(float(f["bus_error_rate"]) for f in frames) / len(frames)
        if error_rate > float(sla["max_error_frame_rate"]):
            breaches.append({"metric": "bus_error_rate", "value": round(error_rate, 6),
                             "limit": sla["max_error_frame_rate"]})
        temp = max(float(f["temp_c"]) for f in frames)
        if temp > float(sla["max_temp_c"]):
            breaches.append({"metric": "temp_c", "value": round(temp, 3),
                             "limit": sla["max_temp_c"]})
        device_assertions = max(
            int((f.get("metrics") or {}).get("assertion_failures", 0)) for f in frames
        )
    else:
        device_assertions = 0
    total_assertions = device_assertions + step_assertion_failures
    if total_assertions > int(sla["assertion_failures"]):
        breaches.append({"metric": "assertion_failures", "value": total_assertions,
                         "limit": sla["assertion_failures"]})
    return breaches


def parse_plan(suite: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Extract (steps, sla) from a suite dict with plan_json and/or plan_yaml."""
    plan: dict[str, Any] = {}
    raw_json = suite.get("plan_json")
    if isinstance(raw_json, dict):
        plan = raw_json
    elif isinstance(raw_json, str) and raw_json.strip():
        plan = yaml.safe_load(raw_json) or {}
    if not plan.get("steps") and suite.get("plan_yaml"):
        plan = yaml.safe_load(str(suite["plan_yaml"])) or {}
    steps = [s for s in (plan.get("steps") or []) if isinstance(s, dict)]
    sla = dict(DEFAULT_SLA)
    for source in (plan.get("sla"), suite.get("sla")):
        if isinstance(source, dict):
            sla.update({k: v for k, v in source.items() if v is not None})
    return steps, sla


class _FaultDetected(Exception):
    def __init__(self, breaches: list[dict[str, Any]], phase: str) -> None:
        super().__init__(f"SLA breach in {phase}: {breaches}")
        self.breaches = breaches
        self.phase = phase


class Runner:
    def __init__(self, config: AgentConfig, client: Any, adapter: HardwareAdapter,
                 ws_enabled: bool = True) -> None:
        self.config = config
        self.client = client
        self.adapter = adapter
        self.ws_enabled = ws_enabled
        self.bench_id: str | None = None
        self.status = "online"  # online | busy | quarantined
        self.current_run_id: str | None = None
        self._stop = asyncio.Event()
        self._tasks: list[asyncio.Task[Any]] = []
        self._adapter_lock = threading.Lock()
        self._hub: deque[dict[str, Any]] = deque(maxlen=4000)
        self._outbox: deque[dict[str, Any]] = deque(maxlen=4000)
        self._frame_ready = asyncio.Event()
        self._seq = 0
        self._dropped_frames = 0
        self._last_fault_applied: tuple[str, float] | None = None
        self._demo_assets: dict[str, Any] | None = None
        self._demo_disabled = False
        self._demo_cycle = 0
        self._known_good_firmware: dict[str, Any] | None = None

    # -- lifecycle ---------------------------------------------------------
    async def start(self) -> None:
        await asyncio.to_thread(self.adapter.connect)
        registration = await self.client.register(
            self.config.bench_name, self.adapter.capabilities(),
            self.adapter.name, self.config.org_slug,
        )
        self.bench_id = str(registration["bench_id"])
        self._spawn(self._producer_loop(), "telemetry-producer")
        self._spawn(self._consumer_loop(), "telemetry-consumer")
        self._spawn(self._heartbeat_loop(), "heartbeat")
        await self.resume_inflight()
        if self.config.demo_mode:
            self._spawn(self._demo_loop(), "demo")
        await self._claim_loop()

    async def stop(self) -> None:
        self._stop.set()
        for task in self._tasks:
            task.cancel()
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()
        await asyncio.to_thread(self.adapter.close)
        close = getattr(self.client, "close", None)
        if close is not None:
            await close()

    def _spawn(self, coro: Any, name: str) -> asyncio.Task[Any]:
        task = asyncio.create_task(coro, name=name)
        self._tasks.append(task)
        return task

    def _ensure_telemetry(self) -> None:
        if not any(t.get_name() == "telemetry-producer" and not t.done() for t in self._tasks):
            self._spawn(self._producer_loop(), "telemetry-producer")
            self._spawn(self._consumer_loop(), "telemetry-consumer")

    # -- adapter access (serialized; telemetry is sole reader) -------------
    def _adapter_call_sync(self, fn: Any, *args: Any) -> Any:
        with self._adapter_lock:
            return fn(*args)

    async def _adapter_call(self, fn: Any, *args: Any) -> Any:
        return await asyncio.to_thread(self._adapter_call_sync, fn, *args)

    async def apply_fault(self, fault: str, source: str) -> None:
        await self._adapter_call(self.adapter.inject_fault, fault)
        self._last_fault_applied = (fault, time.time())
        log(logger, logging.WARNING, "fault applied", fault=fault, source=source,
            run_id=self.current_run_id)

    # -- heartbeat ---------------------------------------------------------
    async def _heartbeat_loop(self) -> None:
        while not self._stop.is_set():
            try:
                if self.bench_id:
                    await self.client.heartbeat(self.bench_id, self.status)
            except Exception as exc:
                log(logger, logging.WARNING, "heartbeat failed", error=str(exc))
            await self._sleep(self.config.heartbeat_s)

    async def _sleep(self, seconds: float) -> None:
        try:
            await asyncio.wait_for(self._stop.wait(), timeout=seconds)
        except asyncio.TimeoutError:
            return

    # -- telemetry producer / consumer --------------------------------------
    async def _producer_loop(self) -> None:
        dt = 1.0 / self.config.telemetry_hz
        while not self._stop.is_set():
            started = time.monotonic()
            if self._adapter_lock.acquire(blocking=False):
                try:
                    frame = self.adapter.read_frame()
                except AdapterError as exc:
                    log(logger, logging.ERROR, "adapter read_frame failed", error=str(exc))
                    frame = None
                finally:
                    self._adapter_lock.release()
                if frame is not None:
                    self._seq += 1
                    frame["bench_id"] = self.bench_id
                    frame["run_id"] = self.current_run_id
                    frame.setdefault("metrics", {})["seq"] = self._seq
                    if len(self._outbox) == self._outbox.maxlen:
                        self._dropped_frames += 1
                    self._hub.append(frame)
                    self._outbox.append(frame)
                    self._frame_ready.set()
            elapsed = time.monotonic() - started
            await self._sleep(max(0.0, dt - elapsed))

    async def _consumer_loop(self) -> None:
        attempt = 0
        while not self._stop.is_set():
            if not self.ws_enabled:
                await self._http_fallback_drain(seconds=1.0)
                continue
            try:
                await self._ws_session()
                attempt = 0
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                delay = backoff_delay(attempt, base=1.0, cap=30.0)
                attempt += 1
                log(logger, logging.WARNING,
                    "telemetry WS down; HTTP fallback until reconnect",
                    error=str(exc), retry_in_s=round(delay, 2),
                    buffered=len(self._outbox), dropped=self._dropped_frames)
                await self._http_fallback_drain(seconds=delay)

    async def _ws_session(self) -> None:
        import websockets  # local import: tests may run HTTP-only

        url = self.client.ws_agent_url(self.bench_id)
        async with websockets.connect(url, ping_interval=25, ping_timeout=20,
                                      close_timeout=5) as ws:
            log(logger, logging.INFO, "telemetry WS connected", bench_id=self.bench_id)
            await ws.send(_json_dumps({
                "type": "resync", "bench_id": self.bench_id,
                "run_id": self.current_run_id, "last_seq": self._seq,
            }))
            sender = asyncio.create_task(self._ws_sender(ws), name="ws-sender")
            receiver = asyncio.create_task(self._ws_receiver(ws), name="ws-receiver")
            try:
                done, pending = await asyncio.wait(
                    {sender, receiver}, return_when=asyncio.FIRST_EXCEPTION)
                for task in pending:
                    task.cancel()
                await asyncio.gather(*pending, return_exceptions=True)
                for task in done:
                    exc = task.exception()
                    if exc is not None:
                        raise exc
                raise ConnectionError("telemetry WS closed by server")
            finally:
                sender.cancel()
                receiver.cancel()

    async def _ws_sender(self, ws: Any) -> None:
        while not self._stop.is_set():
            if not self._outbox:
                self._frame_ready.clear()
                try:
                    await asyncio.wait_for(self._frame_ready.wait(), timeout=1.0)
                except asyncio.TimeoutError:
                    continue
            while self._outbox:
                frame = self._outbox[0]
                await ws.send(_json_dumps(frame))
                self._outbox.popleft()

    async def _ws_receiver(self, ws: Any) -> None:
        async for raw in ws:
            try:
                msg = _json_loads(raw)
            except ValueError:
                log(logger, logging.WARNING, "non-JSON WS message ignored", raw=str(raw)[:120])
                continue
            if not isinstance(msg, dict):
                continue
            msg_type = str(msg.get("type") or "")
            if msg_type == "ping":
                await ws.send(_json_dumps({"type": "pong"}))
            elif msg_type in {"fault_injection", "fault", "command", "inject_fault"}:
                fault = str(msg.get("fault") or (msg.get("payload") or {}).get("fault") or "none")
                try:
                    await self.apply_fault(fault, source="ws-command")
                except AdapterError as exc:
                    log(logger, logging.ERROR, "fault command rejected", fault=fault, error=str(exc))
            else:
                log(logger, logging.DEBUG, "WS message", msg_type=msg_type)

    async def _http_fallback_drain(self, seconds: float) -> None:
        """Drain outbox via HTTP telemetry POSTs for `seconds` (WS down)."""
        deadline = time.monotonic() + seconds
        while not self._stop.is_set() and time.monotonic() < deadline:
            batch: list[dict[str, Any]] = []
            run_id: str | None = None
            while self._outbox and len(batch) < 100:
                frame = self._outbox[0]
                if not frame.get("run_id"):
                    self._outbox.popleft()  # no per-run endpoint for idle frames
                    continue
                if run_id is None:
                    run_id = str(frame["run_id"])
                if str(frame["run_id"]) != run_id:
                    break
                batch.append(self._outbox.popleft())
            if batch and run_id:
                try:
                    await self.client.post_telemetry(run_id, batch)
                except Exception as exc:
                    log(logger, logging.WARNING, "HTTP telemetry fallback failed; requeueing",
                        run_id=run_id, frames=len(batch), error=str(exc))
                    for frame in reversed(batch):
                        self._outbox.appendleft(frame)
                    await self._sleep(0.5)
                    break
            else:
                await self._sleep(0.1)

    # -- claim loop ----------------------------------------------------------
    async def _claim_loop(self) -> None:
        while not self._stop.is_set():
            try:
                assignment = await self.client.claim_run(self.bench_id)
            except Exception as exc:
                log(logger, logging.WARNING, "claim failed", error=str(exc))
                await self._sleep(max(self.config.claim_poll_s, 2.0))
                continue
            if not assignment:
                await self._sleep(self.config.claim_poll_s)
                continue
            try:
                await self.execute_run(assignment)
            except Exception:
                logger.exception("run execution crashed; continuing claim loop")
                self.current_run_id = None
                self.status = "online"

    # -- run execution --------------------------------------------------------
    async def execute_run(self, assignment: dict[str, Any]) -> str:
        self._ensure_telemetry()
        run, firmware, suite, known_good = _normalize_assignment(assignment)
        run_id = str(run.get("id") or run.get("run_id") or "")
        if not run_id:
            raise ValueError(f"claim assignment missing run id: {assignment!r}")
        if not suite.get("plan_yaml") and not suite.get("plan_json"):
            fetched = await self._safe_get_run(run_id)
            if fetched:
                run2, fw2, suite2, kg2 = _normalize_assignment(fetched)
                firmware = firmware or fw2
                suite = suite2 or suite
                known_good = known_good or kg2
                run = {**run2, **run}
        if known_good:
            self._known_good_firmware = known_good
        known_good = known_good or self._known_good_firmware or {
            "version": "last-known-good", "known_good": True}
        steps, sla = parse_plan(suite)
        if not steps:
            log(logger, logging.WARNING,
                "no plan steps in assignment; executing SLA-only soak window",
                run_id=run_id)
            steps = [{"name": "sla-soak", "type": "wait", "duration_s": 5}]

        self.current_run_id = run_id
        self.status = "busy"
        step_results: list[dict[str, Any]] = []
        assertion_failures = 0
        log(logger, logging.INFO, "run claimed", run_id=run_id,
            firmware=firmware.get("version") or firmware.get("id"),
            steps=len(steps), sla=sla)
        try:
            await self._transition(run_id, "PROVISIONING",
                                   {"bench_id": self.bench_id, "adapter": self.adapter.name})
            if firmware.get("slot"):
                await self._adapter_call(self.adapter.set_slot, str(firmware["slot"]))

            await self._transition(run_id, "FLASHING_CANDIDATE",
                                   {"firmware": _firmware_summary(firmware)})
            flashed = await self._flash(firmware)
            if not flashed:
                raise _FaultDetected(
                    [{"metric": "flash_candidate", "value": "failed", "limit": "ok"}],
                    phase="FLASHING_CANDIDATE")

            await self._transition(run_id, "BASELINE_WARMUP",
                                   {"warmup_s": self.config.warmup_s})
            await self._monitored_wait(self.config.warmup_s, sla, assertion_failures,
                                       phase="BASELINE_WARMUP")

            await self._transition(run_id, "EXECUTING_SUITE", {"steps": len(steps)})
            for step in steps:
                result, failed = await self._execute_step(step, sla, assertion_failures)
                step_results.append(result)
                if failed:
                    assertion_failures += 1
                    breaches = evaluate_sla(self._window_frames(), sla, assertion_failures)
                    if breaches:
                        raise _FaultDetected(breaches, phase="EXECUTING_SUITE")
            breaches = evaluate_sla(self._window_frames(), sla, assertion_failures)
            if breaches:
                raise _FaultDetected(breaches, phase="EXECUTING_SUITE")
        except _FaultDetected as fault:
            return await self._rollback(run_id, fault.breaches, fault.phase,
                                        known_good, sla, step_results)
        except AdapterError as exc:
            breaches = [{"metric": "adapter_error", "value": str(exc), "limit": "none"}]
            return await self._rollback(run_id, breaches, "EXECUTING_SUITE",
                                        known_good, sla, step_results)

        await self._post_steps(run_id, step_results)
        await self._transition(run_id, "PASSED",
                               {"steps": len(step_results),
                                "assertion_failures": assertion_failures})
        self.current_run_id = None
        self.status = "online"
        log(logger, logging.INFO, "run passed", run_id=run_id)
        return "PASSED"

    async def _execute_step(self, step: dict[str, Any], sla: dict[str, Any],
                            assertion_failures: int) -> tuple[dict[str, Any], bool]:
        name = str(step.get("name") or step.get("type") or "step")
        step_type = str(step.get("type") or "wait").lower()
        started = time.time()
        detail: dict[str, Any] = {}
        passed = True
        if step_type == "wait":
            await self._monitored_wait(float(step.get("duration_s") or 1.0), sla,
                                       assertion_failures, phase="EXECUTING_SUITE")
            detail = {"duration_s": step.get("duration_s")}
        elif step_type == "stimulus":
            stimulus = step.get("stimulus") or {}
            if stimulus.get("fault"):
                await self.apply_fault(str(stimulus["fault"]), source="plan-stimulus")
            if stimulus.get("slot"):
                await self._adapter_call(self.adapter.set_slot, str(stimulus["slot"]))
            detail = {"stimulus": stimulus}
            if step.get("duration_s"):
                await self._monitored_wait(float(step["duration_s"]), sla,
                                           assertion_failures, phase="EXECUTING_SUITE")
        elif step_type in {"assert", "measure"}:
            metric = str(step.get("metric") or "")
            if step_type == "measure":
                mark = self._seq
                await self._monitored_wait(float(step.get("duration_s") or 1.0), sla,
                                           assertion_failures, phase="EXECUTING_SUITE")
                values = [_metric_value(f, metric) for f in self._hub
                          if (f.get("metrics") or {}).get("seq", 0) > mark]
                values = [v for v in values if v is not None]
                value = percentile(values, 99) if metric == "loop_latency_ms" else (
                    sum(values) / len(values) if values else None)
                detail = {"samples": len(values), "p99_or_mean": value}
            else:
                frame = self._hub[-1] if self._hub else {}
                value = _metric_value(frame, metric)
                detail = {"value": value}
            if step.get("threshold") is not None or step.get("op"):
                passed = _compare(value, str(step.get("op") or "lt"), step.get("threshold"),
                                  step.get("threshold_high"))
                detail.update({"metric": metric, "op": step.get("op"),
                               "threshold": step.get("threshold"), "value": value})
        else:
            passed = False
            detail = {"error": f"unknown step type {step_type!r}"}
            log(logger, logging.WARNING, "unknown plan step type", step=name, type=step_type)
        result = {
            "name": name, "type": step_type,
            "status": "passed" if passed else "failed",
            "detail": detail, "started_at": started, "finished_at": time.time(),
        }
        log(logger, logging.INFO, "step done", step=name, type=step_type,
            status=result["status"], run_id=self.current_run_id)
        return result, not passed

    def _window_frames(self, window_s: float = 2.0) -> list[dict[str, Any]]:
        """Rolling SLA window: last `window_s` of frames for the current run."""
        count = max(10, int(window_s * self.config.telemetry_hz))
        frames = [f for f in self._hub if f.get("run_id") == self.current_run_id]
        return frames[-count:]

    async def _monitored_wait(self, duration_s: float, sla: dict[str, Any],
                              assertion_failures: int, phase: str) -> None:
        """Wait while evaluating SLA on the rolling window; raise on breach."""
        deadline = time.monotonic() + duration_s
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            await asyncio.sleep(min(0.1, remaining))
            frames = self._window_frames()
            if len(frames) >= 10:
                breaches = evaluate_sla(frames, sla, assertion_failures)
                if breaches:
                    raise _FaultDetected(breaches, phase=phase)

    async def _flash(self, firmware: dict[str, Any]) -> bool:
        try:
            return bool(await self._adapter_call(self.adapter.flash, firmware))
        except AdapterError as exc:
            log(logger, logging.ERROR, "flash failed", firmware=_firmware_summary(firmware),
                error=str(exc))
            return False

    async def _rollback(self, run_id: str, breaches: list[dict[str, Any]], phase: str,
                        known_good: dict[str, Any], sla: dict[str, Any],
                        step_results: list[dict[str, Any]],
                        already_fault_detected: bool = False,
                        already_rollback_initiated: bool = False,
                        already_verifying: bool = False) -> str:
        log(logger, logging.WARNING, "fault detected; rolling back", run_id=run_id,
            phase=phase, breaches=breaches)
        await self._post_steps(run_id, step_results)
        if not already_fault_detected:
            await self._transition(run_id, "FAULT_DETECTED",
                                   {"phase": phase, "breaches": breaches})
        if not already_rollback_initiated and not already_verifying:
            await self._transition(run_id, "ROLLBACK_INITIATED",
                                   {"known_good": _firmware_summary(known_good)})
        kg = dict(known_good)
        kg["known_good"] = True
        flashed = await self._flash(kg)
        if not flashed:
            await self._transition(run_id, "ROLLBACK_FAILED",
                                   {"reason": "known-good flash failed",
                                    "known_good": _firmware_summary(kg)})
            self.current_run_id = None
            self.status = "quarantined"
            return "ROLLBACK_FAILED"
        if not already_verifying:
            await self._transition(run_id, "VERIFYING_KNOWN_GOOD",
                                   {"verify_s": self.config.verify_s})
        verified, verify_detail = await self._verify_known_good(sla)
        final = "QUARANTINED" if verified else "ROLLBACK_FAILED"
        await self._transition(run_id, final, verify_detail)
        self.current_run_id = None
        self.status = "quarantined"
        log(logger, logging.WARNING, "rollback finished", run_id=run_id, final_state=final,
            detail=verify_detail)
        return final

    async def _verify_known_good(self, sla: dict[str, Any]) -> tuple[bool, dict[str, Any]]:
        mark = self._seq
        await asyncio.sleep(self.config.verify_s)
        frames = [f for f in self._hub if (f.get("metrics") or {}).get("seq", 0) > mark]
        # Judge the latter half: the first frames may predate flash completion.
        judged = frames[len(frames) // 2:] if len(frames) > 4 else frames
        healthy = await self._adapter_call(self.adapter.health_check)
        faults = sorted({str(f["fault"]) for f in judged if f.get("fault")})
        min_voltage = min((float(f["voltage_v"]) for f in judged), default=0.0)
        max_watchdog = max((float(f["watchdog_age_ms"]) for f in judged), default=0.0)
        breaches = evaluate_sla(judged, sla) if judged else [
            {"metric": "telemetry", "value": "no frames", "limit": ">0"}]
        ok = bool(healthy and not faults and min_voltage >= 11.0 and not breaches)
        return ok, {"healthy": bool(healthy), "faults": faults,
                    "min_voltage_v": round(min_voltage, 3),
                    "max_watchdog_age_ms": round(max_watchdog, 3),
                    "frames_judged": len(judged), "breaches": breaches}

    # -- resume ---------------------------------------------------------------
    async def resume_inflight(self) -> None:
        if not self.bench_id:
            return
        try:
            runs = await self.client.list_runs(self.bench_id)
        except Exception as exc:
            log(logger, logging.WARNING, "resume check failed (list runs)", error=str(exc))
            return
        for run in runs:
            run_id = str(run.get("id") or run.get("run_id") or "")
            if not run_id:
                continue
            try:
                state_data = await self.client.get_run_state(run_id)
            except Exception as exc:
                log(logger, logging.WARNING, "resume state fetch failed",
                    run_id=run_id, error=str(exc))
                continue
            state = str(state_data.get("state") or state_data.get("status")
                        or run.get("status") or run.get("state") or "").upper()
            if state in TERMINAL_STATES or state == "":
                if state == "QUARANTINED":
                    self.status = "quarantined"
                continue
            log(logger, logging.WARNING, "resuming in-flight run", run_id=run_id, state=state)
            _, _, suite, known_good = _normalize_assignment({**run, **state_data})
            _, sla = parse_plan(suite)
            known_good = known_good or self._known_good_firmware or {
                "version": "last-known-good", "known_good": True}
            self.current_run_id = run_id
            self.status = "busy"
            breaches = [{"metric": "agent_restart", "value": state, "limit": "terminal"}]
            await self._rollback(
                run_id, breaches, phase=f"resume:{state}", known_good=known_good,
                sla=sla, step_results=[],
                already_fault_detected=state in ROLLBACK_STATES,
                already_rollback_initiated=state in {"ROLLBACK_INITIATED", "VERIFYING_KNOWN_GOOD"},
                already_verifying=state == "VERIFYING_KNOWN_GOOD",
            )

    # -- demo mode --------------------------------------------------------------
    async def _demo_loop(self) -> None:
        await self._sleep(2.0)
        while not self._stop.is_set() and not self._demo_disabled:
            try:
                await self._demo_cycle_once()
            except ApiError as exc:
                if exc.status in (401, 403):
                    self._demo_disabled = True
                    log(logger, logging.ERROR,
                        "demo mode disabled: API key lacks write scope for "
                        "firmware/suite/run creation; agent will only stream "
                        "telemetry and claim runs. Use a key with write+agent "
                        "scopes for AGENT_DEMO_MODE.",
                        status=exc.status, detail=exc.detail)
                    return
                log(logger, logging.WARNING, "demo cycle failed", error=str(exc))
            except Exception:
                logger.exception("demo cycle crashed")
            await self._sleep(self.config.demo_interval_s)

    async def _demo_cycle_once(self) -> None:
        assets = await self._ensure_demo_assets()
        if self.status == "quarantined":
            # Demo-only: a quarantined bench cannot take the next cycle's
            # run, so ask for release (needs maintainer+; logged if denied).
            try:
                await self.client.quarantine_release(
                    self.bench_id, "demo mode: next rollback cycle")
                self.status = "online"
                log(logger, logging.INFO, "demo quarantine released", bench_id=self.bench_id)
            except ApiError as exc:
                log(logger, logging.WARNING,
                    "demo quarantine release denied; run creation may fail",
                    status=exc.status, detail=exc.detail)
        run = await self.client.create_run(
            self.bench_id, assets["candidate_id"], assets["suite_id"], trigger="demo")
        run_id = str(run.get("id") or run.get("run_id") or "")
        fault = FAULTS[self._demo_cycle % len(FAULTS)]
        self._demo_cycle += 1
        log(logger, logging.INFO, "demo run triggered", run_id=run_id, fault=fault,
            fault_delay_s=self.config.demo_fault_delay_s)
        self._spawn(self._demo_inject(fault), "demo-inject")

    async def _demo_inject(self, fault: str) -> None:
        await self._sleep(self.config.demo_fault_delay_s)
        if self._stop.is_set():
            return
        applied_before = self._last_fault_applied
        try:
            await self.client.inject_fault(self.bench_id, fault)
            log(logger, logging.INFO, "demo fault requested via API", fault=fault)
        except Exception as exc:
            log(logger, logging.WARNING,
                "demo fault-injection API failed; injecting locally",
                fault=fault, error=str(exc))
            await self.apply_fault(fault, source="demo-local")
            return
        # The server should relay via the agent WS; if nothing arrives
        # shortly, inject locally so the rollback cycle still happens.
        await self._sleep(2.0)
        if self._last_fault_applied == applied_before and not self._stop.is_set():
            log(logger, logging.WARNING,
                "fault relay not observed on agent WS; injecting locally (demo)",
                fault=fault)
            await self.apply_fault(fault, source="demo-local-fallback")

    async def _ensure_demo_assets(self) -> dict[str, Any]:
        if self._demo_assets:
            return self._demo_assets
        projects = await self.client.list_projects()
        project = next((p for p in projects if p.get("slug") == "benchforge-demo"), None)
        if project is None:
            project = await self.client.create_project(
                "BenchForge Demo", "benchforge-demo", "Auto-created by agent demo mode")
        project_id = str(project["id"])

        firmware = await self.client.list_firmware(project_id)
        by_version = {str(f.get("version")): f for f in firmware}

        async def ensure_firmware(version: str, slot: str) -> dict[str, Any]:
            if version in by_version:
                return by_version[version]
            content = f"benchforge-demo-firmware:{version}".encode()
            created = await self.client.create_firmware({
                "project_id": project_id, "version": version, "slot": slot,
                "sha256": hashlib.sha256(content).hexdigest(),
                "artifact_uri": f"demo://firmware/{version}",
                "content_b64": base64.b64encode(content).decode(),
                "notes": "Auto-created by agent demo mode",
            })
            return created

        known_good = await ensure_firmware("1.4.2", "A")
        candidate = await ensure_firmware("1.5.0-rc1", "B")
        self._known_good_firmware = {**known_good, "known_good": True}

        suites = await self.client.list_suites(project_id)
        suite = next((s for s in suites if s.get("name") == "demo-regression"), None)
        if suite is None:
            suite = await self.client.create_suite({
                "project_id": project_id, "name": "demo-regression",
                "plan_yaml": DEMO_PLAN_YAML, "sla": dict(DEFAULT_SLA),
            })
        self._demo_assets = {
            "project_id": project_id,
            "candidate_id": str(candidate["id"]),
            "known_good_id": str(known_good["id"]),
            "suite_id": str(suite["id"]),
        }
        log(logger, logging.INFO, "demo assets ready", **self._demo_assets)
        return self._demo_assets

    # -- helpers ------------------------------------------------------------------
    async def _transition(self, run_id: str, to_state: str, detail: dict[str, Any]) -> None:
        try:
            await self.client.transition(run_id, to_state, detail)
            log(logger, logging.INFO, "run transition", run_id=run_id, to_state=to_state)
        except Exception as exc:
            log(logger, logging.ERROR, "transition POST failed (continuing locally)",
                run_id=run_id, to_state=to_state, error=str(exc))

    async def _post_steps(self, run_id: str, steps: list[dict[str, Any]]) -> None:
        if not steps:
            return
        try:
            await self.client.post_steps(run_id, steps)
        except Exception as exc:
            log(logger, logging.ERROR, "steps POST failed", run_id=run_id, error=str(exc))

    async def _safe_get_run(self, run_id: str) -> dict[str, Any] | None:
        try:
            return await self.client.get_run(run_id)
        except Exception as exc:
            log(logger, logging.WARNING, "get run failed", run_id=run_id, error=str(exc))
            return None


def _normalize_assignment(data: dict[str, Any]) -> tuple[dict, dict, dict, dict | None]:
    """Tolerate claim payload shapes: flat run, {run,firmware,suite}, nested."""
    run = data.get("run") if isinstance(data.get("run"), dict) else data
    firmware = data.get("firmware") or run.get("firmware") or {}
    suite = data.get("suite") or run.get("suite") or {}
    if not isinstance(firmware, dict):
        firmware = {}
    if not isinstance(suite, dict):
        suite = {}
    if not firmware and (run.get("firmware_id") or data.get("firmware_id")):
        firmware = {"id": run.get("firmware_id") or data.get("firmware_id")}
    if not suite and (run.get("suite_id") or data.get("suite_id")):
        suite = {"id": run.get("suite_id") or data.get("suite_id")}
    known_good = (
        data.get("last_known_good_firmware") or run.get("last_known_good_firmware")
        or data.get("known_good_firmware") or run.get("known_good_firmware")
    )
    if not isinstance(known_good, dict) or not known_good:
        kg_id = (run.get("last_known_good_firmware_id")
                 or data.get("last_known_good_firmware_id")
                 or (data.get("bench") or {}).get("last_known_good_firmware_id")
                 if isinstance(data.get("bench"), dict) else None)
        known_good = {"id": kg_id, "known_good": True} if kg_id else None
    return run, firmware, suite, known_good


def _firmware_summary(firmware: dict[str, Any]) -> dict[str, Any]:
    return {k: firmware.get(k) for k in ("id", "version", "slot", "sha256")
            if firmware.get(k) is not None}


def _metric_value(frame: dict[str, Any], metric: str) -> float | None:
    if metric in frame and isinstance(frame[metric], (int, float)):
        return float(frame[metric])
    metrics = frame.get("metrics") or {}
    if metric in metrics and isinstance(metrics[metric], (int, float)):
        return float(metrics[metric])
    return None


def _compare(value: float | None, op: str, threshold: Any, threshold_high: Any) -> bool:
    if value is None or threshold is None:
        return False
    if op == "lt":
        return value < float(threshold)
    if op == "gt":
        return value > float(threshold)
    if op == "between":
        if isinstance(threshold, (list, tuple)) and len(threshold) == 2:
            low, high = float(threshold[0]), float(threshold[1])
        elif threshold_high is not None:
            low, high = float(threshold), float(threshold_high)
        else:
            return False
        return low <= value <= high
    return False


def _json_dumps(obj: Any) -> str:
    import json
    return json.dumps(obj, default=str)


def _json_loads(raw: Any) -> Any:
    import json
    return json.loads(raw)
