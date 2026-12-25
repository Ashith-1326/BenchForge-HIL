"""Pub/sub + queue bus. REDIS_URL=memory:// selects an in-process substitute
with the identical interface, so local/test runs need no Redis server."""

from __future__ import annotations

import asyncio
import json
import logging
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

from app.config import settings

log = logging.getLogger("benchforge.bus")


def _encode(payload: Any) -> str:
    return payload if isinstance(payload, str) else json.dumps(payload, default=str)


def _decode(raw: Any) -> Any:
    if isinstance(raw, bytes):
        raw = raw.decode()
    if isinstance(raw, str):
        try:
            return json.loads(raw)
        except (ValueError, TypeError):
            return raw
    return raw


class MemoryBus:
    """In-process pub/sub + lists. Single-process only — use Redis in prod."""

    def __init__(self) -> None:
        self._subs: dict[str, set[asyncio.Queue]] = defaultdict(set)
        self._lists: dict[str, deque] = defaultdict(deque)
        self._list_events: dict[str, asyncio.Event] = {}

    async def ping(self) -> bool:
        return True

    async def publish(self, channel: str, payload: Any) -> int:
        message = _decode(_encode(payload))
        queues = list(self._subs.get(channel, ()))
        for queue in queues:
            queue.put_nowait(message)
        return len(queues)

    @asynccontextmanager
    async def subscription(self, channel: str) -> AsyncIterator[asyncio.Queue]:
        queue: asyncio.Queue = asyncio.Queue(maxsize=1000)
        self._subs[channel].add(queue)
        try:
            yield queue
        finally:
            self._subs[channel].discard(queue)

    async def enqueue(self, queue_name: str, payload: Any) -> int:
        self._lists[queue_name].append(_decode(_encode(payload)))
        event = self._list_events.get(queue_name)
        if event is not None:
            event.set()
        return len(self._lists[queue_name])

    async def dequeue(self, queue_name: str, timeout: float = 1.0) -> Any | None:
        deadline = asyncio.get_event_loop().time() + timeout
        while True:
            if self._lists[queue_name]:
                return self._lists[queue_name].popleft()
            remaining = deadline - asyncio.get_event_loop().time()
            if remaining <= 0:
                return None
            event = self._list_events.setdefault(queue_name, asyncio.Event())
            event.clear()
            if self._lists[queue_name]:
                continue
            try:
                await asyncio.wait_for(event.wait(), timeout=remaining)
            except asyncio.TimeoutError:
                return None

    async def queue_len(self, queue_name: str) -> int:
        return len(self._lists[queue_name])

    async def close(self) -> None:
        self._subs.clear()


class RedisBus:
    def __init__(self, url: str) -> None:
        import redis.asyncio as aioredis

        self._redis = aioredis.from_url(url, decode_responses=True)

    async def ping(self) -> bool:
        return bool(await self._redis.ping())

    async def publish(self, channel: str, payload: Any) -> int:
        return int(await self._redis.publish(channel, _encode(payload)))

    @asynccontextmanager
    async def subscription(self, channel: str) -> AsyncIterator[asyncio.Queue]:
        queue: asyncio.Queue = asyncio.Queue(maxsize=1000)
        pubsub = self._redis.pubsub()
        await pubsub.subscribe(channel)

        async def pump() -> None:
            try:
                async for message in pubsub.listen():
                    if message.get("type") == "message":
                        try:
                            queue.put_nowait(_decode(message["data"]))
                        except asyncio.QueueFull:
                            log.warning("dropping message on %s: consumer too slow", channel)
            except asyncio.CancelledError:
                raise
            except Exception:  # connection dropped; consumer sees silence + ping timeout
                log.exception("redis subscription pump failed for %s", channel)

        task = asyncio.create_task(pump())
        try:
            yield queue
        finally:
            task.cancel()
            try:
                await pubsub.unsubscribe(channel)
                await pubsub.aclose()
            except Exception:
                log.debug("redis pubsub close failed", exc_info=True)

    async def enqueue(self, queue_name: str, payload: Any) -> int:
        return int(await self._redis.rpush(queue_name, _encode(payload)))

    async def dequeue(self, queue_name: str, timeout: float = 1.0) -> Any | None:
        result = await self._redis.blpop([queue_name], timeout=max(1, int(timeout)))
        if not result:
            return None
        return _decode(result[1])

    async def queue_len(self, queue_name: str) -> int:
        return int(await self._redis.llen(queue_name))

    async def close(self) -> None:
        await self._redis.aclose()


_bus: MemoryBus | RedisBus | None = None


def get_bus() -> MemoryBus | RedisBus:
    global _bus
    if _bus is None:
        if settings.redis_url.startswith("memory://"):
            _bus = MemoryBus()
        else:
            _bus = RedisBus(settings.redis_url)
    return _bus


# Well-known channels / queues
def bench_telemetry_channel(bench_id: str) -> str:
    return f"bench:{bench_id}:telemetry"


def bench_commands_channel(bench_id: str) -> str:
    return f"bench:{bench_id}:commands"


def bench_state_channel(bench_id: str) -> str:
    return f"bench:{bench_id}:state"


ALERTS_QUEUE = "alerts"
JOBS_QUEUE = "jobs"
