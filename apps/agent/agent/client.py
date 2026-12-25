"""Async HTTP client for the BenchForge API (agent-facing endpoints).

Contract (prefix /api/v1):
  POST /agent/register   {bench_name, capabilities, adapter_type, org_slug?}
                         header X-Agent-Token or X-API-Key -> {bench_id, api_key?}
  POST /agent/heartbeat  {bench_id, status}
  POST /agent/runs/claim {bench_id} -> run assignment | 204
  POST /agent/runs/{id}/transition {to_state, detail}
  POST /agent/runs/{id}/steps      {steps:[...]}
  POST /agent/runs/{id}/telemetry  {frames:[...]}
  GET  /agent/runs/{id}/state      (resume)
Plus read/write helpers used by demo mode (projects/firmware/suites/runs,
fault-injection). All requests retry transient failures with exponential
backoff + jitter; 4xx (except 429) fail fast as ApiError.
"""

from __future__ import annotations

import asyncio
import logging
import random
import uuid
from typing import Any
from urllib.parse import quote, urlparse

import httpx

from agent.log import log

logger = logging.getLogger("agent.client")


class ApiError(RuntimeError):
    def __init__(self, status: int, detail: str) -> None:
        super().__init__(f"API HTTP {status}: {detail}")
        self.status = status
        self.detail = detail


def backoff_delay(attempt: int, base: float = 0.5, cap: float = 30.0,
                  rng: random.Random | None = None) -> float:
    """Exponential backoff with full jitter."""
    ceiling = min(cap, base * (2 ** attempt))
    return (rng or random).uniform(0.0, ceiling)


class AgentClient:
    def __init__(
        self,
        api_url: str,
        registration_token: str | None = None,
        api_key: str | None = None,
        timeout_s: float = 15.0,
    ) -> None:
        base = api_url.rstrip("/")
        if not base.endswith("/api/v1"):
            base = f"{base}/api/v1"
        self._api_root = api_url.rstrip("/")[: -len("/api/v1")] if api_url.rstrip("/").endswith("/api/v1") else api_url.rstrip("/")
        self._base = base
        self._registration_token = registration_token
        self.api_key = api_key
        self.bench_id: str | None = None
        self._http = httpx.AsyncClient(timeout=timeout_s, trust_env=False)

    async def close(self) -> None:
        await self._http.aclose()

    # -- plumbing ---------------------------------------------------------
    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["X-API-Key"] = self.api_key
        elif self._registration_token:
            headers["X-Agent-Token"] = self._registration_token
        if extra:
            headers.update(extra)
        return headers

    async def _request(
        self,
        method: str,
        path: str,
        json_body: dict[str, Any] | None = None,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        attempts: int = 5,
    ) -> Any:
        url = f"{self._base}{path}"
        last_exc: Exception | None = None
        for attempt in range(attempts):
            try:
                resp = await self._http.request(
                    method, url, json=json_body, params=params,
                    headers=self._headers(headers),
                )
            except httpx.HTTPError as exc:
                last_exc = exc
                if attempt == attempts - 1:
                    break
                delay = backoff_delay(attempt)
                log(logger, logging.WARNING, "API unreachable, retrying",
                    method=method, path=path, attempt=attempt + 1, delay_s=round(delay, 2),
                    error=str(exc))
                await asyncio.sleep(delay)
                continue
            if resp.status_code == 204:
                return None
            if resp.status_code < 400:
                if not resp.content:
                    return {}
                return resp.json()
            detail = _detail_of(resp)
            if resp.status_code in (429, 502, 503, 504) and attempt < attempts - 1:
                delay = backoff_delay(attempt)
                log(logger, logging.WARNING, "API transient error, retrying",
                    method=method, path=path, status=resp.status_code,
                    attempt=attempt + 1, delay_s=round(delay, 2))
                await asyncio.sleep(delay)
                continue
            raise ApiError(resp.status_code, detail)
        raise ApiError(0, f"{method} {path} failed after {attempts} attempts: {last_exc}")

    def ws_agent_url(self, bench_id: str) -> str:
        parsed = urlparse(self._api_root)
        scheme = "wss" if parsed.scheme == "https" else "ws"
        url = f"{scheme}://{parsed.netloc}/ws/agent/{quote(bench_id, safe='')}"
        if self.api_key:
            url += f"?api_key={quote(self.api_key, safe='')}"
        return url

    # -- agent endpoints --------------------------------------------------
    async def register(self, bench_name: str, capabilities: dict[str, Any],
                       adapter_type: str, org_slug: str | None) -> dict[str, Any]:
        body: dict[str, Any] = {
            "bench_name": bench_name,
            "capabilities": capabilities,
            "adapter_type": adapter_type,
        }
        if org_slug:
            body["org_slug"] = org_slug
        data = await self._request("POST", "/agent/register", body, attempts=10)
        if not isinstance(data, dict) or not data.get("bench_id"):
            raise ApiError(0, f"register response missing bench_id: {data!r}")
        self.bench_id = str(data["bench_id"])
        if data.get("api_key"):
            # Server-issued agent key supersedes the registration token.
            self.api_key = str(data["api_key"])
        log(logger, logging.INFO, "bench registered", bench_id=self.bench_id,
            bench_name=bench_name, adapter_type=adapter_type)
        return data

    async def heartbeat(self, bench_id: str, status: str) -> Any:
        return await self._request(
            "POST", "/agent/heartbeat", {"bench_id": bench_id, "status": status},
            attempts=2,
        )

    async def claim_run(self, bench_id: str) -> dict[str, Any] | None:
        data = await self._request(
            "POST", "/agent/runs/claim", {"bench_id": bench_id}, attempts=2
        )
        return data if isinstance(data, dict) and data else None

    async def transition(self, run_id: str, to_state: str,
                         detail: dict[str, Any] | None = None) -> Any:
        return await self._request(
            "POST", f"/agent/runs/{quote(run_id, safe='')}/transition",
            {"to_state": to_state, "detail": detail or {}}, attempts=6,
        )

    async def post_steps(self, run_id: str, steps: list[dict[str, Any]]) -> Any:
        if not steps:
            return None
        return await self._request(
            "POST", f"/agent/runs/{quote(run_id, safe='')}/steps",
            {"steps": steps}, attempts=4,
        )

    async def post_telemetry(self, run_id: str, frames: list[dict[str, Any]]) -> Any:
        if not frames:
            return None
        return await self._request(
            "POST", f"/agent/runs/{quote(run_id, safe='')}/telemetry",
            {"frames": frames}, attempts=3,
        )

    async def get_run_state(self, run_id: str) -> dict[str, Any]:
        data = await self._request(
            "GET", f"/agent/runs/{quote(run_id, safe='')}/state", attempts=4
        )
        return data if isinstance(data, dict) else {}

    async def get_run(self, run_id: str) -> dict[str, Any]:
        data = await self._request("GET", f"/runs/{quote(run_id, safe='')}", attempts=4)
        return data if isinstance(data, dict) else {}

    async def list_runs(self, bench_id: str, status: str | None = None) -> list[dict[str, Any]]:
        params: dict[str, Any] = {"bench_id": bench_id}
        if status:
            params["status"] = status
        data = await self._request("GET", "/runs", params=params, attempts=3)
        return _as_list(data)

    # -- demo-mode / control helpers --------------------------------------
    async def list_projects(self) -> list[dict[str, Any]]:
        return _as_list(await self._request("GET", "/projects", attempts=3))

    async def create_project(self, name: str, slug: str, description: str = "") -> dict[str, Any]:
        data = await self._request(
            "POST", "/projects",
            {"name": name, "slug": slug, "description": description}, attempts=3,
        )
        return data if isinstance(data, dict) else {}

    async def list_firmware(self, project_id: str | None = None) -> list[dict[str, Any]]:
        params = {"project_id": project_id} if project_id else None
        return _as_list(await self._request("GET", "/firmware", params=params, attempts=3))

    async def create_firmware(self, body: dict[str, Any]) -> dict[str, Any]:
        data = await self._request("POST", "/firmware", body, attempts=3)
        return data if isinstance(data, dict) else {}

    async def list_suites(self, project_id: str | None = None) -> list[dict[str, Any]]:
        params = {"project_id": project_id} if project_id else None
        return _as_list(await self._request("GET", "/suites", params=params, attempts=3))

    async def create_suite(self, body: dict[str, Any]) -> dict[str, Any]:
        data = await self._request("POST", "/suites", body, attempts=3)
        return data if isinstance(data, dict) else {}

    async def create_run(self, bench_id: str, firmware_id: str, suite_id: str,
                         trigger: str = "demo") -> dict[str, Any]:
        data = await self._request(
            "POST", "/runs",
            {"bench_id": bench_id, "firmware_id": firmware_id,
             "suite_id": suite_id, "trigger": trigger},
            headers={"Idempotency-Key": str(uuid.uuid4())}, attempts=3,
        )
        return data if isinstance(data, dict) else {}

    async def quarantine_release(self, bench_id: str, reason: str) -> Any:
        return await self._request(
            "POST", f"/benches/{quote(bench_id, safe='')}/quarantine-release",
            {"reason": reason}, attempts=2,
        )

    async def inject_fault(self, bench_id: str, fault: str) -> Any:
        return await self._request(
            "POST", f"/benches/{quote(bench_id, safe='')}/fault-injection",
            {"fault": fault}, attempts=2,
        )


def _detail_of(resp: httpx.Response) -> str:
    try:
        data = resp.json()
        if isinstance(data, dict) and data.get("detail"):
            return str(data["detail"])
    except ValueError:
        return resp.text[:300] or resp.reason_phrase
    return resp.text[:300] or resp.reason_phrase


def _as_list(data: Any) -> list[dict[str, Any]]:
    if isinstance(data, list):
        return [d for d in data if isinstance(d, dict)]
    if isinstance(data, dict):
        for key in ("items", "results", "data"):
            if isinstance(data.get(key), list):
                return [d for d in data[key] if isinstance(d, dict)]
    return []
