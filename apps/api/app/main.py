"""FastAPI app factory. Bind 0.0.0.0:$PORT (see __main__ / Dockerfile)."""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import text

from app import __version__
from app.config import settings
from app.db import SessionLocal, engine
from app.engine import state_machine as sm
from app.redis_bus import get_bus
from app.routers import agent, auth, misc, orgs, resources, runs, webhooks, ws

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger("benchforge.main")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # Crash recovery: resume runs interrupted mid-rollback. Never block boot
    # (e.g. migrations not yet applied) — healthz reports db state.
    try:
        async with SessionLocal() as session:
            await sm.resume_scan(session)
    except Exception:
        log.exception("resume scan failed; continuing startup")
    yield
    try:
        await get_bus().close()
    except Exception:
        log.debug("bus close failed", exc_info=True)
    await engine.dispose()


def create_app() -> FastAPI:
    app = FastAPI(title="BenchForge HIL API", version=__version__, lifespan=lifespan)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/healthz", tags=["health"])
    async def healthz():
        db_ok = False
        try:
            async with SessionLocal() as session:
                await session.execute(text("SELECT 1"))
            db_ok = True
        except Exception:
            log.exception("healthz db check failed")
        redis_ok = False
        try:
            redis_ok = await get_bus().ping()
        except Exception:
            log.exception("healthz redis check failed")
        return {
            "status": "ok" if (db_ok and redis_ok) else "degraded",
            "db": "ok" if db_ok else "error",
            "redis": "ok" if redis_ok else "error",
            "version": __version__,
        }

    prefix = "/api/v1"
    app.include_router(auth.router, prefix=prefix)
    app.include_router(orgs.router, prefix=prefix)
    app.include_router(resources.projects_router, prefix=prefix)
    app.include_router(resources.benches_router, prefix=prefix)
    app.include_router(resources.firmware_router, prefix=prefix)
    app.include_router(resources.suites_router, prefix=prefix)
    app.include_router(runs.router, prefix=prefix)
    app.include_router(misc.audit_router, prefix=prefix)
    app.include_router(misc.usage_router, prefix=prefix)
    app.include_router(misc.billing_router, prefix=prefix)
    app.include_router(misc.api_keys_router, prefix=prefix)
    app.include_router(agent.router, prefix=prefix)
    app.include_router(webhooks.router, prefix=prefix)
    app.include_router(ws.router)  # /ws/benches/{id}, /ws/agent/{id}
    return app


app = create_app()
