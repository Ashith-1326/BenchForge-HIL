"""Environment-driven settings. See packages/contracts/CONTRACTS.md for the locked env surface."""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass, field
from functools import lru_cache

log = logging.getLogger("benchforge.config")


def _normalize_database_url(url: str) -> str:
    """Render/Heroku hand out postgres:// URLs; SQLAlchemy async needs an async driver."""
    if url.startswith("postgres://"):
        url = "postgresql+asyncpg://" + url[len("postgres://") :]
    elif url.startswith("postgresql://"):
        url = "postgresql+asyncpg://" + url[len("postgresql://") :]
    elif url.startswith("sqlite://") and "+aiosqlite" not in url:
        url = "sqlite+aiosqlite://" + url[len("sqlite://") :]
    return url


@dataclass(frozen=True)
class Settings:
    database_url: str = "sqlite+aiosqlite:///./benchforge.db"
    redis_url: str = "memory://"
    jwt_secret: str = "dev-only-insecure-secret-change-me"
    jwt_access_minutes: int = 30
    jwt_refresh_days: int = 30
    stripe_secret_key: str = ""
    stripe_webhook_secret: str = ""
    stripe_price_id: str = ""
    bundle_signing_private_key: str = ""  # base64 Ed25519 32-byte seed
    agent_registration_token: str = ""
    github_webhook_secret: str = ""
    gitlab_webhook_secret: str = ""
    github_token: str = ""
    slack_webhook_url: str = ""
    render_external_url: str = ""
    cors_origins_extra: tuple[str, ...] = field(default_factory=tuple)
    port: int = 8000
    environment: str = "development"

    @property
    def cors_origins(self) -> list[str]:
        origins = ["http://localhost:3000", "http://127.0.0.1:3000"]
        if self.render_external_url:
            origins.append(self.render_external_url.rstrip("/"))
        origins.extend(o.rstrip("/") for o in self.cors_origins_extra if o)
        # de-dupe, preserve order
        return list(dict.fromkeys(origins))

    @property
    def billing_configured(self) -> bool:
        return bool(self.stripe_secret_key)


def _load() -> Settings:
    env = os.environ
    jwt_secret = env.get("JWT_SECRET", "")
    if not jwt_secret:
        log.warning("JWT_SECRET unset — using insecure dev secret. Set JWT_SECRET in production.")
        jwt_secret = "dev-only-insecure-secret-change-me"
    return Settings(
        database_url=_normalize_database_url(
            env.get("DATABASE_URL", "sqlite+aiosqlite:///./benchforge.db")
        ),
        redis_url=env.get("REDIS_URL", "memory://") or "memory://",
        jwt_secret=jwt_secret,
        jwt_access_minutes=int(env.get("JWT_ACCESS_MINUTES", "30")),
        jwt_refresh_days=int(env.get("JWT_REFRESH_DAYS", "30")),
        stripe_secret_key=env.get("STRIPE_SECRET_KEY", ""),
        stripe_webhook_secret=env.get("STRIPE_WEBHOOK_SECRET", ""),
        stripe_price_id=env.get("STRIPE_PRICE_ID", ""),
        bundle_signing_private_key=env.get("BUNDLE_SIGNING_PRIVATE_KEY", ""),
        agent_registration_token=env.get("AGENT_REGISTRATION_TOKEN", ""),
        github_webhook_secret=env.get("GITHUB_WEBHOOK_SECRET", ""),
        gitlab_webhook_secret=env.get("GITLAB_WEBHOOK_SECRET", ""),
        github_token=env.get("GITHUB_TOKEN", ""),
        slack_webhook_url=env.get("SLACK_WEBHOOK_URL", ""),
        render_external_url=env.get("RENDER_EXTERNAL_URL", ""),
        cors_origins_extra=tuple(
            o.strip() for o in env.get("CORS_ORIGINS", "").split(",") if o.strip()
        ),
        port=int(env.get("PORT", "8000")),
        environment=env.get("ENVIRONMENT", env.get("ENV", "development")),
    )


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return _load()


settings = get_settings()
