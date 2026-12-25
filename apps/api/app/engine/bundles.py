"""Ed25519-signed run bundles: manifest + payload, canonical-JSON signature."""

from __future__ import annotations

import base64
import csv
import hashlib
import io
import json
import logging
from datetime import datetime, timezone

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.config import settings
from app.utils import audit, rollback_dict, run_dict, step_dict, transition_dict

log = logging.getLogger("benchforge.bundles")

_ephemeral_key: Ed25519PrivateKey | None = None


def signing_key() -> Ed25519PrivateKey:
    """BUNDLE_SIGNING_PRIVATE_KEY is a base64 Ed25519 32-byte seed.

    Unset in dev: generate an ephemeral key and warn. Bundles store their
    public key, so verification works regardless of key rotation.
    """
    global _ephemeral_key
    raw = settings.bundle_signing_private_key.strip()
    if raw:
        seed = base64.b64decode(raw)
        if len(seed) != 32:
            raise ValueError("BUNDLE_SIGNING_PRIVATE_KEY must decode to a 32-byte Ed25519 seed")
        return Ed25519PrivateKey.from_private_bytes(seed)
    if _ephemeral_key is None:
        _ephemeral_key = Ed25519PrivateKey.generate()
        log.warning(
            "BUNDLE_SIGNING_PRIVATE_KEY unset — using ephemeral signing key. "
            "Set it in production so bundle signatures survive restarts under one key."
        )
    return _ephemeral_key


def public_key_b64(key: Ed25519PrivateKey | None = None) -> str:
    pub = (key or signing_key()).public_key()
    raw = pub.public_bytes(Encoding.Raw, PublicFormat.Raw)
    return base64.b64encode(raw).decode()


def canonical_json(data: object) -> bytes:
    return json.dumps(data, sort_keys=True, separators=(",", ":"), default=str).encode()


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _traces_csv(chunks: list[models.TelemetryChunk]) -> str:
    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow(
        [
            "ts", "bench_id", "run_id", "loop_latency_ms", "bus_error_rate",
            "temp_c", "current_a", "watchdog_age_ms", "voltage_v", "fault",
        ]
    )
    for chunk in chunks:
        for frame in chunk.frames or []:
            writer.writerow(
                [
                    frame.get("ts", ""),
                    frame.get("bench_id", chunk.bench_id),
                    frame.get("run_id", chunk.run_id or ""),
                    frame.get("loop_latency_ms", ""),
                    frame.get("bus_error_rate", ""),
                    frame.get("temp_c", ""),
                    frame.get("current_a", ""),
                    frame.get("watchdog_age_ms", ""),
                    frame.get("voltage_v", ""),
                    frame.get("fault") or "",
                ]
            )
    return buffer.getvalue()


async def build_bundle(
    session: AsyncSession,
    run: models.TestRun,
    *,
    actor: str = "system",
    actor_type: str = "system",
) -> models.SignedBundle:
    """Build (or rebuild) and persist the signed bundle for a run."""
    steps_result = await session.execute(
        select(models.RunStep)
        .where(models.RunStep.run_id == run.id)
        .order_by(models.RunStep.sequence, models.RunStep.created_at)
    )
    steps = steps_result.scalars().all()
    transitions_result = await session.execute(
        select(models.RunTransition)
        .where(models.RunTransition.run_id == run.id)
        .order_by(models.RunTransition.at)
    )
    transitions = transitions_result.scalars().all()
    rollbacks_result = await session.execute(
        select(models.RollbackEvent)
        .where(models.RollbackEvent.run_id == run.id)
        .order_by(models.RollbackEvent.created_at)
    )
    rollbacks = rollbacks_result.scalars().all()
    chunks_result = await session.execute(
        select(models.TelemetryChunk)
        .where(models.TelemetryChunk.run_id == run.id)
        .order_by(models.TelemetryChunk.window_start)
    )
    chunks = chunks_result.scalars().all()
    firmware_result = await session.execute(
        select(models.FirmwareRelease).where(models.FirmwareRelease.id == run.firmware_id)
    )
    firmware = firmware_result.scalar_one_or_none()
    bench_result = await session.execute(
        select(models.Bench).where(models.Bench.id == run.bench_id)
    )
    bench = bench_result.scalar_one_or_none()
    lkg = None
    if bench and bench.last_known_good_firmware_id:
        lkg_result = await session.execute(
            select(models.FirmwareRelease).where(
                models.FirmwareRelease.id == bench.last_known_good_firmware_id
            )
        )
        lkg = lkg_result.scalar_one_or_none()

    passed = [s for s in steps if s.status == "passed"]
    failed = [s for s in steps if s.status == "failed"]
    diff = {
        "assertions_total": len(steps),
        "assertions_passed": len(passed),
        "assertions_failed": len(failed),
        "failed_assertions": [
            {
                "name": s.name,
                "metric": s.metric,
                "op": s.op,
                "threshold": s.threshold,
                "measured_value": s.measured_value,
            }
            for s in failed
        ],
        "candidate_firmware": (
            {"id": firmware.id, "version": firmware.version, "sha256": firmware.sha256}
            if firmware
            else None
        ),
        "last_known_good_firmware": (
            {"id": lkg.id, "version": lkg.version, "sha256": lkg.sha256} if lkg else None
        ),
        "final_status": run.status,
    }
    traces_csv = _traces_csv(chunks)
    payload = {
        "run": run_dict(run),
        "steps": [step_dict(s) for s in steps],
        "transitions": [transition_dict(t) for t in transitions],
        "rollback_timeline": [rollback_dict(e) for e in rollbacks],
        "diff": diff,
        "traces_csv": traces_csv,
    }
    files = {
        "run.json": _sha256_hex(canonical_json(payload["run"])),
        "steps.json": _sha256_hex(canonical_json(payload["steps"])),
        "transitions.json": _sha256_hex(canonical_json(payload["transitions"])),
        "rollback_timeline.json": _sha256_hex(canonical_json(payload["rollback_timeline"])),
        "diff.json": _sha256_hex(canonical_json(payload["diff"])),
        "traces.csv": _sha256_hex(traces_csv.encode()),
    }
    manifest = {
        "run_id": run.id,
        "org_id": run.org_id,
        "bench_id": run.bench_id,
        "firmware_sha256": firmware.sha256 if firmware else "",
        "suite_id": run.suite_id,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "files": files,
    }
    key = signing_key()
    signature = key.sign(canonical_json(manifest))

    existing_result = await session.execute(
        select(models.SignedBundle).where(models.SignedBundle.run_id == run.id)
    )
    bundle = existing_result.scalar_one_or_none()
    if bundle is None:
        bundle = models.SignedBundle(org_id=run.org_id, run_id=run.id)
        session.add(bundle)
    bundle.manifest = manifest
    bundle.payload = payload
    bundle.signature_b64 = base64.b64encode(signature).decode()
    bundle.public_key_b64 = public_key_b64(key)

    await audit(
        session,
        org_id=run.org_id,
        actor=actor,
        actor_type=actor_type,
        action="run.bundle_generated",
        entity_type="run",
        entity_id=run.id,
        detail={"files": list(files)},
    )
    await session.commit()
    await session.refresh(bundle)
    return bundle


def bundle_dict(bundle: models.SignedBundle) -> dict:
    return {
        "manifest": bundle.manifest,
        "signature_b64": bundle.signature_b64,
        "public_key_b64": bundle.public_key_b64,
        "payload": bundle.payload,
    }


def verify_bundle(bundle: dict) -> bool:
    """Verify Ed25519 signature over canonical manifest + payload file hashes."""
    try:
        manifest = bundle["manifest"]
        public_key = Ed25519PublicKey.from_public_bytes(
            base64.b64decode(bundle["public_key_b64"])
        )
        public_key.verify(base64.b64decode(bundle["signature_b64"]), canonical_json(manifest))
    except (KeyError, ValueError, InvalidSignature):
        return False
    payload = bundle.get("payload") or {}
    files = manifest.get("files") or {}
    checks = {
        "run.json": canonical_json(payload.get("run")),
        "steps.json": canonical_json(payload.get("steps")),
        "transitions.json": canonical_json(payload.get("transitions")),
        "rollback_timeline.json": canonical_json(payload.get("rollback_timeline")),
        "diff.json": canonical_json(payload.get("diff")),
        "traces.csv": str(payload.get("traces_csv", "")).encode(),
    }
    return all(files.get(name) == _sha256_hex(data) for name, data in checks.items())
