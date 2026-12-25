"""Register / login / refresh / me. Rotating refresh tokens, hashed at rest."""

from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.db import get_session
from app.deps import AuthContext, get_auth
from app.schemas import LoginIn, RefreshIn, RegisterIn
from app.security import (
    create_access_token,
    hash_password,
    new_refresh_token,
    sha256_hex,
    verify_password,
)
from app.utils import audit, org_dict, slugify, user_dict

router = APIRouter(prefix="/auth", tags=["auth"])


async def _issue_tokens(
    session: AsyncSession, user: models.User, org: models.Org, role: str
) -> dict:
    plain, digest, expires_at = new_refresh_token()
    session.add(
        models.RefreshToken(
            org_id=org.id, user_id=user.id, token_hash=digest, expires_at=expires_at
        )
    )
    await session.commit()
    return {
        "access_token": create_access_token(user_id=user.id, org_id=org.id, role=role),
        "refresh_token": plain,
        "token_type": "bearer",
        "user": user_dict(user, role),
        "org": org_dict(org),
    }


async def _unique_slug(session: AsyncSession, base: str) -> str:
    slug, suffix = base, 2
    while True:
        result = await session.execute(select(models.Org).where(models.Org.slug == slug))
        if result.scalar_one_or_none() is None:
            return slug
        slug = f"{base}-{suffix}"
        suffix += 1


@router.post("/register", status_code=201)
async def register(body: RegisterIn, session: AsyncSession = Depends(get_session)):
    existing = await session.execute(select(models.User).where(models.User.email == body.email))
    if existing.scalar_one_or_none() is not None:
        raise HTTPException(status_code=409, detail="email already registered")
    org = models.Org(name=body.org_name, slug=await _unique_slug(session, slugify(body.org_name)))
    user = models.User(
        email=body.email, name=body.name, password_hash=hash_password(body.password)
    )
    session.add_all([org, user])
    await session.flush()
    session.add(models.Membership(org_id=org.id, user_id=user.id, role="owner"))
    session.add(models.Subscription(org_id=org.id, plan="free", status="active"))
    await audit(
        session, org_id=org.id, actor=user.id, action="org.registered",
        entity_type="org", entity_id=org.id, detail={"email": body.email},
    )
    await session.commit()
    await session.refresh(org)
    await session.refresh(user)
    return await _issue_tokens(session, user, org, "owner")


@router.post("/login")
async def login(body: LoginIn, session: AsyncSession = Depends(get_session)):
    result = await session.execute(select(models.User).where(models.User.email == body.email))
    user = result.scalar_one_or_none()
    if user is None or not user.is_active or not verify_password(body.password, user.password_hash):
        raise HTTPException(status_code=401, detail="invalid email or password")

    memberships_result = await session.execute(
        select(models.Membership, models.Org)
        .join(models.Org, models.Org.id == models.Membership.org_id)
        .where(models.Membership.user_id == user.id)
        .order_by(models.Membership.created_at)
    )
    rows = memberships_result.all()
    if not rows:
        raise HTTPException(status_code=403, detail="user has no org membership")
    chosen = None
    if body.org_slug:
        chosen = next((r for r in rows if r[1].slug == body.org_slug), None)
        if chosen is None:
            raise HTTPException(status_code=403, detail="not a member of that org")
    else:
        chosen = rows[0]
    membership, org = chosen
    await audit(
        session, org_id=org.id, actor=user.id, action="auth.login",
        entity_type="user", entity_id=user.id,
    )
    await session.commit()
    return await _issue_tokens(session, user, org, membership.role)


@router.post("/refresh")
async def refresh(body: RefreshIn, session: AsyncSession = Depends(get_session)):
    digest = sha256_hex(body.refresh_token)
    result = await session.execute(
        select(models.RefreshToken).where(models.RefreshToken.token_hash == digest)
    )
    stored = result.scalar_one_or_none()
    now = datetime.now(timezone.utc)
    if stored is None or stored.revoked_at is not None:
        raise HTTPException(status_code=401, detail="invalid refresh token")
    expires = stored.expires_at
    if expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    if expires < now:
        raise HTTPException(status_code=401, detail="refresh token expired")

    user_result = await session.execute(
        select(models.User).where(models.User.id == stored.user_id)
    )
    org_result = await session.execute(select(models.Org).where(models.Org.id == stored.org_id))
    membership_result = await session.execute(
        select(models.Membership).where(
            models.Membership.org_id == stored.org_id,
            models.Membership.user_id == stored.user_id,
        )
    )
    user, org, membership = (
        user_result.scalar_one_or_none(),
        org_result.scalar_one_or_none(),
        membership_result.scalar_one_or_none(),
    )
    if user is None or org is None or membership is None or not user.is_active:
        raise HTTPException(status_code=401, detail="refresh token no longer valid")

    # Rotate: revoke the presented token, issue a fresh pair.
    plain, new_digest, new_expires = new_refresh_token()
    replacement = models.RefreshToken(
        org_id=org.id, user_id=user.id, token_hash=new_digest, expires_at=new_expires
    )
    session.add(replacement)
    await session.flush()
    stored.revoked_at = now
    stored.replaced_by_id = replacement.id
    await session.commit()
    return {
        "access_token": create_access_token(user_id=user.id, org_id=org.id, role=membership.role),
        "refresh_token": plain,
        "token_type": "bearer",
        "user": user_dict(user, membership.role),
        "org": org_dict(org),
    }


@router.get("/me")
async def me(
    ctx: AuthContext = Depends(get_auth), session: AsyncSession = Depends(get_session)
):
    if ctx.user_id is None:
        raise HTTPException(status_code=403, detail="api keys have no user profile")
    user_result = await session.execute(select(models.User).where(models.User.id == ctx.user_id))
    org_result = await session.execute(select(models.Org).where(models.Org.id == ctx.org_id))
    user, org = user_result.scalar_one_or_none(), org_result.scalar_one_or_none()
    if user is None or org is None:
        raise HTTPException(status_code=404, detail="user not found")
    return {"user": user_dict(user, ctx.role), "org": org_dict(org), "role": ctx.role}
