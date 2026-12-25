"""Auth context + RBAC dependency factory. Every tenant query filters by ctx.org_id."""

from __future__ import annotations

import hmac
from dataclasses import dataclass, field
from datetime import datetime, timezone

import jwt as pyjwt
from fastapi import Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.db import get_session
from app.security import decode_access_token, parse_api_key_prefix, sha256_hex

ROLE_RANK = {"viewer": 1, "qa_engineer": 2, "maintainer": 3, "owner": 4}
VALID_ROLES = tuple(ROLE_RANK)
VALID_SCOPES = ("read", "write", "agent", "admin")


@dataclass
class AuthContext:
    org_id: str
    role: str  # owner|maintainer|qa_engineer|viewer|agent
    user_id: str | None = None
    api_key_id: str | None = None
    bench_id: str | None = None
    scopes: list[str] = field(default_factory=list)
    auth_type: str = "jwt"  # jwt | api_key

    @property
    def actor(self) -> str:
        if self.user_id:
            return self.user_id
        if self.api_key_id:
            return f"api_key:{self.api_key_id}"
        return "system"

    @property
    def actor_type(self) -> str:
        return "agent" if self.role == "agent" else ("api_key" if self.api_key_id else "user")

    def has_role(self, minimum: str) -> bool:
        if "admin" in self.scopes:
            return True
        return ROLE_RANK.get(self.role, 0) >= ROLE_RANK[minimum]


def _unauthorized(detail: str = "unauthorized") -> HTTPException:
    return HTTPException(status_code=401, detail=detail)


async def authenticate_api_key(session: AsyncSession, plain: str) -> AuthContext:
    prefix = parse_api_key_prefix(plain)
    if prefix is None:
        raise _unauthorized("invalid api key")
    result = await session.execute(
        select(models.ApiKey).where(models.ApiKey.prefix == prefix)
    )
    candidates = result.scalars().all()
    digest = sha256_hex(plain)
    matched: models.ApiKey | None = None
    for candidate in candidates:
        if hmac.compare_digest(candidate.key_hash, digest):
            matched = candidate
            break
    if matched is None:
        raise _unauthorized("invalid api key")
    now = datetime.now(timezone.utc)
    if matched.revoked_at is not None:
        raise _unauthorized("api key revoked")
    if matched.expires_at is not None:
        expires = matched.expires_at
        if expires.tzinfo is None:
            expires = expires.replace(tzinfo=timezone.utc)
        if expires < now:
            raise _unauthorized("api key expired")
    matched.last_used_at = now
    await session.commit()
    return AuthContext(
        org_id=matched.org_id,
        role=matched.role,
        user_id=matched.user_id,
        api_key_id=matched.id,
        bench_id=matched.bench_id,
        scopes=list(matched.scopes or []),
        auth_type="api_key",
    )


async def authenticate_bearer(session: AsyncSession, token: str) -> AuthContext:
    try:
        claims = decode_access_token(token)
    except pyjwt.PyJWTError:
        raise _unauthorized("invalid or expired token") from None
    user_id, org_id, role = claims.get("sub"), claims.get("org_id"), claims.get("role")
    if not user_id or not org_id or role not in ROLE_RANK:
        raise _unauthorized("invalid token claims")
    # Re-check membership so role changes / removals take effect immediately.
    result = await session.execute(
        select(models.Membership).where(
            models.Membership.org_id == org_id,
            models.Membership.user_id == user_id,
        )
    )
    membership = result.scalar_one_or_none()
    if membership is None:
        raise _unauthorized("not a member of this org")
    return AuthContext(
        org_id=org_id,
        role=membership.role,
        user_id=user_id,
        scopes=["read", "write", "admin"] if membership.role == "owner" else ["read", "write"],
        auth_type="jwt",
    )


async def get_auth(
    request: Request, session: AsyncSession = Depends(get_session)
) -> AuthContext:
    api_key = request.headers.get("x-api-key")
    if api_key:
        ctx = await authenticate_api_key(session, api_key.strip())
    else:
        header = request.headers.get("authorization", "")
        if not header.lower().startswith("bearer "):
            raise _unauthorized("missing bearer token or X-API-Key")
        ctx = await authenticate_bearer(session, header[7:].strip())
    _enforce_scope_for_method(request, ctx)
    return ctx


def _enforce_scope_for_method(request: Request, ctx: AuthContext) -> None:
    """API-key scope gate. JWT users are governed by role checks instead."""
    if ctx.auth_type != "api_key":
        return
    if "admin" in ctx.scopes:
        return
    path = request.url.path
    is_agent_path = "/agent/" in path or path.endswith("/agent/register")
    if "agent" in ctx.scopes and not is_agent_path and "write" not in ctx.scopes and "read" not in ctx.scopes:
        raise HTTPException(status_code=403, detail="agent keys may only call agent endpoints")
    if request.method not in ("GET", "HEAD", "OPTIONS"):
        if not ({"write", "agent", "admin"} & set(ctx.scopes)):
            raise HTTPException(status_code=403, detail="api key lacks write scope")


def require_role(minimum: str):
    """Dependency factory: require_role('maintainer') etc. Writes need qa_engineer+."""

    async def dependency(ctx: AuthContext = Depends(get_auth)) -> AuthContext:
        if not ctx.has_role(minimum):
            raise HTTPException(status_code=403, detail=f"requires role {minimum} or above")
        return ctx

    return dependency


async def require_agent(ctx: AuthContext = Depends(get_auth)) -> AuthContext:
    if ctx.role == "agent" or "agent" in ctx.scopes or "admin" in ctx.scopes:
        return ctx
    if ctx.auth_type == "jwt" and ctx.has_role("qa_engineer"):
        return ctx  # humans may drive agent endpoints in dev/debugging
    raise HTTPException(status_code=403, detail="requires an agent API key")


async def get_scoped_or_404(
    session: AsyncSession, model: type, entity_id: str, org_id: str, label: str
):
    """Org-isolated fetch: another org's row is indistinguishable from missing."""
    result = await session.execute(
        select(model).where(model.id == entity_id, model.org_id == org_id)
    )
    obj = result.scalar_one_or_none()
    if obj is None:
        raise HTTPException(status_code=404, detail=f"{label} not found")
    return obj
