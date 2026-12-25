"""Password hashing (stdlib PBKDF2), JWTs, API keys, refresh tokens."""

from __future__ import annotations

import base64
import hashlib
import hmac
import secrets
from datetime import datetime, timedelta, timezone

import jwt

from app.config import settings

PBKDF2_ITERATIONS = 600_000


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, PBKDF2_ITERATIONS)
    return "pbkdf2_sha256${}${}${}".format(
        PBKDF2_ITERATIONS,
        base64.b64encode(salt).decode(),
        base64.b64encode(digest).decode(),
    )


def verify_password(password: str, stored: str) -> bool:
    try:
        scheme, iterations, salt_b64, digest_b64 = stored.split("$", 3)
        if scheme != "pbkdf2_sha256":
            return False
        expected = base64.b64decode(digest_b64)
        actual = hashlib.pbkdf2_hmac(
            "sha256", password.encode(), base64.b64decode(salt_b64), int(iterations)
        )
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(actual, expected)


def create_access_token(*, user_id: str, org_id: str, role: str) -> str:
    now = datetime.now(timezone.utc)
    claims = {
        "sub": user_id,
        "org_id": org_id,
        "role": role,
        "iat": now,
        "exp": now + timedelta(minutes=settings.jwt_access_minutes),
        "type": "access",
    }
    return jwt.encode(claims, settings.jwt_secret, algorithm="HS256")


def decode_access_token(token: str) -> dict:
    """Raises jwt.PyJWTError on any problem."""
    claims = jwt.decode(token, settings.jwt_secret, algorithms=["HS256"])
    if claims.get("type") != "access":
        raise jwt.InvalidTokenError("not an access token")
    return claims


def new_refresh_token() -> tuple[str, str, datetime]:
    """Returns (plaintext, sha256_hash, expires_at). Only the hash is stored."""
    plain = secrets.token_urlsafe(48)
    return plain, sha256_hex(plain), datetime.now(timezone.utc) + timedelta(
        days=settings.jwt_refresh_days
    )


def sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def new_api_key() -> tuple[str, str, str]:
    """Returns (plaintext, prefix, sha256_hash). Format: bf_live_<prefix>_<secret>."""
    prefix = secrets.token_hex(4)
    secret = secrets.token_hex(24)
    plain = f"bf_live_{prefix}_{secret}"
    return plain, prefix, sha256_hex(plain)


def parse_api_key_prefix(plain: str) -> str | None:
    parts = plain.split("_")
    if len(parts) != 4 or parts[0] != "bf" or parts[1] != "live" or not parts[2]:
        return None
    return parts[2]
