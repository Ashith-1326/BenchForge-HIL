"""Org profile + members."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.db import get_session
from app.deps import AuthContext, get_auth, require_role
from app.schemas import MemberIn, OrgPatchIn
from app.security import hash_password
from app.utils import audit, org_dict, slugify, user_dict

router = APIRouter(prefix="/orgs", tags=["orgs"])


@router.get("/me")
async def get_my_org(
    ctx: AuthContext = Depends(get_auth), session: AsyncSession = Depends(get_session)
):
    result = await session.execute(select(models.Org).where(models.Org.id == ctx.org_id))
    org = result.scalar_one_or_none()
    if org is None:
        raise HTTPException(status_code=404, detail="org not found")
    return org_dict(org)


@router.patch("/me")
async def patch_my_org(
    body: OrgPatchIn,
    ctx: AuthContext = Depends(require_role("owner")),
    session: AsyncSession = Depends(get_session),
):
    result = await session.execute(select(models.Org).where(models.Org.id == ctx.org_id))
    org = result.scalar_one_or_none()
    if org is None:
        raise HTTPException(status_code=404, detail="org not found")
    if body.name is not None:
        org.name = body.name
    if body.slug is not None:
        new_slug = slugify(body.slug)
        clash = await session.execute(
            select(models.Org).where(models.Org.slug == new_slug, models.Org.id != org.id)
        )
        if clash.scalar_one_or_none() is not None:
            raise HTTPException(status_code=409, detail="slug already taken")
        org.slug = new_slug
    await audit(
        session, org_id=org.id, actor=ctx.actor, actor_type=ctx.actor_type,
        action="org.updated", entity_type="org", entity_id=org.id,
        detail=body.model_dump(exclude_none=True),
    )
    await session.commit()
    await session.refresh(org)
    return org_dict(org)


@router.get("/me/members")
async def list_members(
    ctx: AuthContext = Depends(get_auth), session: AsyncSession = Depends(get_session)
):
    result = await session.execute(
        select(models.Membership, models.User)
        .join(models.User, models.User.id == models.Membership.user_id)
        .where(models.Membership.org_id == ctx.org_id)
        .order_by(models.Membership.created_at)
    )
    return [
        {"membership_id": m.id, "role": m.role, "user": user_dict(u, m.role)}
        for m, u in result.all()
    ]


@router.post("/me/members", status_code=201)
async def add_member(
    body: MemberIn,
    ctx: AuthContext = Depends(require_role("owner")),
    session: AsyncSession = Depends(get_session),
):
    result = await session.execute(select(models.User).where(models.User.email == body.email))
    user = result.scalar_one_or_none()
    if user is None:
        if not body.password or len(body.password) < 8:
            raise HTTPException(
                status_code=422,
                detail="password (min 8 chars) required to create a new user",
            )
        user = models.User(
            email=body.email, name=body.name, password_hash=hash_password(body.password)
        )
        session.add(user)
        await session.flush()
    existing = await session.execute(
        select(models.Membership).where(
            models.Membership.org_id == ctx.org_id,
            models.Membership.user_id == user.id,
        )
    )
    membership = existing.scalar_one_or_none()
    if membership is None:
        membership = models.Membership(org_id=ctx.org_id, user_id=user.id, role=body.role)
        session.add(membership)
    else:
        membership.role = body.role
    await audit(
        session, org_id=ctx.org_id, actor=ctx.actor, actor_type=ctx.actor_type,
        action="org.member_upserted", entity_type="user", entity_id=user.id,
        detail={"email": body.email, "role": body.role},
    )
    await session.commit()
    await session.refresh(membership)
    await session.refresh(user)
    return {"membership_id": membership.id, "role": membership.role,
            "user": user_dict(user, membership.role)}
