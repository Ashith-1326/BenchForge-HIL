"""WebSockets: bench telemetry/state fanout for the UI, agent telemetry ingest."""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Any

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from sqlalchemy import select

from app import models
from app.db import SessionLocal
from app.deps import AuthContext, authenticate_api_key, authenticate_bearer
from app.engine import orchestrator
from app.redis_bus import (
    bench_commands_channel,
    bench_state_channel,
    bench_telemetry_channel,
    get_bus,
)
from app.utils import bench_dict

log = logging.getLogger("benchforge.ws")
router = APIRouter(tags=["websockets"])

PING_INTERVAL_S = 25


async def _authenticate_token(token: str) -> AuthContext | None:
    """Token may be a JWT or an API key (bf_live_...)."""
    async with SessionLocal() as session:
        try:
            if token.startswith("bf_live_"):
                return await authenticate_api_key(session, token)
            return await authenticate_bearer(session, token)
        except Exception:
            return None


async def _get_bench(bench_id: str, org_id: str) -> models.Bench | None:
    async with SessionLocal() as session:
        result = await session.execute(
            select(models.Bench).where(
                models.Bench.id == bench_id, models.Bench.org_id == org_id
            )
        )
        return result.scalar_one_or_none()


@router.websocket("/ws/benches/{bench_id}")
async def bench_ws(websocket: WebSocket, bench_id: str):
    token = websocket.query_params.get("token", "")
    ctx = await _authenticate_token(token) if token else None
    if ctx is None:
        await websocket.close(code=4401)
        return
    bench = await _get_bench(bench_id, ctx.org_id)
    if bench is None:
        await websocket.close(code=4404)
        return
    await websocket.accept()
    await websocket.send_json(
        {"type": "state", "bench_id": bench_id, "bench": bench_dict(bench)}
    )

    bus = get_bus()
    merged: asyncio.Queue = asyncio.Queue(maxsize=1000)

    async def forward(channel: str) -> None:
        async with bus.subscription(channel) as queue:
            while True:
                message = await queue.get()
                try:
                    merged.put_nowait(message)
                except asyncio.QueueFull:
                    log.warning("ws fanout queue full for bench %s", bench_id)

    async def sender() -> None:
        while True:
            message = await merged.get()
            await websocket.send_json(message if isinstance(message, dict) else {"data": message})

    async def pinger() -> None:
        while True:
            await asyncio.sleep(PING_INTERVAL_S)
            await websocket.send_json({"type": "ping", "ts": time.time()})

    async def receiver() -> None:
        while True:
            message = await websocket.receive_json()
            if isinstance(message, dict) and message.get("type") == "pong":
                continue
            # Other client messages are ignored (read-only fanout socket).

    tasks = [
        asyncio.create_task(forward(bench_telemetry_channel(bench_id))),
        asyncio.create_task(forward(bench_state_channel(bench_id))),
        asyncio.create_task(sender()),
        asyncio.create_task(pinger()),
        asyncio.create_task(receiver()),
    ]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            exc = task.exception()
            if exc and not isinstance(exc, WebSocketDisconnect):
                log.debug("bench ws task ended: %r", exc)
    finally:
        for task in tasks:
            task.cancel()


@router.websocket("/ws/agent/{bench_id}")
async def agent_ws(websocket: WebSocket, bench_id: str):
    """Agent telemetry ingest: frames at ~20Hz, persisted in 1s chunks,
    published to bench:{id}:telemetry, SLA-checked for the active run.
    Bench commands (fault injection / rollback) are forwarded back down."""
    api_key = websocket.headers.get("x-api-key") or websocket.query_params.get("api_key", "")
    token = websocket.query_params.get("token", "")
    ctx = None
    if api_key:
        ctx = await _authenticate_token(api_key)
    elif token:
        ctx = await _authenticate_token(token)
    if ctx is None or not (
        ctx.role == "agent" or {"agent", "write", "admin"} & set(ctx.scopes)
    ):
        await websocket.close(code=4401)
        return
    if ctx.bench_id and ctx.bench_id != bench_id:
        await websocket.close(code=4403)
        return
    bench = await _get_bench(bench_id, ctx.org_id)
    if bench is None:
        await websocket.close(code=4404)
        return
    await websocket.accept()
    await websocket.send_json({"type": "connected", "bench_id": bench_id})

    buffer: list[dict[str, Any]] = []
    buffer_lock = asyncio.Lock()

    async def flush() -> None:
        async with buffer_lock:
            frames, buffer_copy = list(buffer), buffer
            buffer_copy.clear()
        if not frames:
            return
        async with SessionLocal() as session:
            result = await orchestrator.ingest_telemetry(
                session,
                org_id=ctx.org_id,
                bench_id=bench_id,
                frames=frames,
                actor=ctx.actor,
                actor_type="agent",
            )
        if result["fault_triggered"]:
            await websocket.send_json(
                {"type": "fault", "run_id": result["run_id"],
                 "run_status": result["run_status"], "breaches": result["breaches"]}
            )

    async def flusher() -> None:
        while True:
            await asyncio.sleep(1.0)
            try:
                await flush()
            except Exception:
                log.exception("telemetry flush failed for bench %s", bench_id)

    async def command_forwarder() -> None:
        async with get_bus().subscription(bench_commands_channel(bench_id)) as queue:
            while True:
                message = await queue.get()
                await websocket.send_json(
                    message if isinstance(message, dict) else {"data": message}
                )

    async def pinger() -> None:
        while True:
            await asyncio.sleep(PING_INTERVAL_S)
            await websocket.send_json({"type": "ping", "ts": time.time()})

    tasks = [
        asyncio.create_task(flusher()),
        asyncio.create_task(command_forwarder()),
        asyncio.create_task(pinger()),
    ]
    try:
        while True:
            message = await websocket.receive_json()
            if not isinstance(message, dict):
                continue
            msg_type = message.get("type")
            if msg_type == "pong":
                continue
            frames: list[dict[str, Any]] = []
            if msg_type == "telemetry" and isinstance(message.get("frame"), dict):
                frames = [message["frame"]]
            elif isinstance(message.get("frames"), list):
                frames = [f for f in message["frames"] if isinstance(f, dict)]
            elif "loop_latency_ms" in message:  # bare telemetry frame
                frames = [message]
            if frames:
                async with buffer_lock:
                    for frame in frames:
                        enriched = dict(frame)
                        enriched.setdefault("bench_id", bench_id)
                        enriched.setdefault("ts", time.time())
                        buffer.append(enriched)
    except WebSocketDisconnect:
        log.info("agent ws disconnected for bench %s", bench_id)
    finally:
        for task in tasks:
            task.cancel()
        try:
            await flush()
        except Exception:
            log.exception("final telemetry flush failed for bench %s", bench_id)
