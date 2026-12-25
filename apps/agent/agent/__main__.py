"""Entry point: python -m agent"""

from __future__ import annotations

import asyncio
import logging
import signal
import sys

from agent.adapters.serial_http import SerialHttpAdapter
from agent.adapters.virtual import VirtualTwinAdapter
from agent.client import AgentClient
from agent.config import AgentConfig
from agent.log import log, setup_logging
from agent.runner import Runner

logger = logging.getLogger("agent.main")


def build_runner(config: AgentConfig) -> Runner:
    if config.adapter == "serial":
        adapter = SerialHttpAdapter(
            serial_port=config.serial_port,
            serial_baud=config.serial_baud,
            device_http_url=config.device_http_url,
            mqtt_bridge_url=config.mqtt_bridge_url,
            mqtt_topic=config.mqtt_topic,
        )
    else:
        adapter = VirtualTwinAdapter(
            seed=config.virtual_seed, dt=1.0 / config.telemetry_hz)
    client = AgentClient(
        config.api_url,
        registration_token=config.registration_token,
        api_key=config.api_key,
    )
    return Runner(config, client, adapter)


async def _run(config: AgentConfig) -> None:
    runner = build_runner(config)
    loop = asyncio.get_running_loop()
    stop_requested = asyncio.Event()

    def _signal_handler() -> None:
        log(logger, logging.INFO, "shutdown signal received")
        stop_requested.set()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _signal_handler)
        except NotImplementedError:
            log(logger, logging.WARNING, 'signal handlers unsupported on this platform')
    start_task = asyncio.create_task(runner.start(), name="runner")
    stop_task = asyncio.create_task(stop_requested.wait(), name="stop-wait")
    done, _pending = await asyncio.wait(
        {start_task, stop_task}, return_when=asyncio.FIRST_COMPLETED)
    if stop_task in done and not start_task.done():
        await runner.stop()
        start_task.cancel()
        await asyncio.gather(start_task, return_exceptions=True)
    else:
        stop_task.cancel()
        exc = start_task.exception()
        if exc is not None:
            raise exc


def main() -> int:
    try:
        config = AgentConfig.from_env()
    except ValueError as exc:
        print(f"config error: {exc}", file=sys.stderr)
        return 2
    setup_logging(config.log_level)
    log(logger, logging.INFO, "BenchForge agent starting",
        api_url=config.api_url, bench_name=config.bench_name,
        adapter=config.adapter, demo_mode=config.demo_mode,
        telemetry_hz=config.telemetry_hz)
    try:
        asyncio.run(_run(config))
    except KeyboardInterrupt:
        log(logger, logging.INFO, 'interrupted')
    log(logger, logging.INFO, "BenchForge agent stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
