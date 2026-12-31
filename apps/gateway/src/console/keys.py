"""API key authentication, scope enforcement and usage metering.

Mirrors the console's ``scopes.ts`` + ``ai/auth.ts`` contract:
  • ``GATEWAY_API_KEY`` set → every matched request must present a valid key
    (the env key grants every scope; issued keys are scope-checked per route).
  • open mode (no env key) → anonymous console traffic allowed; a presented
    key is still authenticated + usage-tracked, and its scopes are enforced.
"""

from __future__ import annotations

import hashlib
import secrets
import threading
import time
from dataclasses import dataclass, field
from typing import Any

from apps.gateway.src.console.store import ConsoleStore

VALID_SCOPES = frozenset({"read", "review", "execute", "admin"})

SCOPE_MATRIX: list[dict[str, str]] = [
    {
        "route": "GET  /apps · /actions · /spec · /audit · /diff · /jobs",
        "scope": "read",
        "note": "catalog + telemetry reads",
    },
    {
        "route": "GET  /apps/{id}/catalog · /apps/{id}/har",
        "scope": "read",
        "note": "exports (review-cli parity)",
    },
    {
        "route": "POST /apps/{id}/actions/{aid}/execute",
        "scope": "execute",
        "note": "gateway executor",
    },
    {
        "route": "POST /apps/{id}/actions/{aid}/replay-diff",
        "scope": "execute",
        "note": "HAR replay engine",
    },
    {
        "route": "POST /apps/{id}/sessions/start · PATCH session",
        "scope": "execute",
        "note": "credential bootstrap",
    },
    {
        "route": "PATCH /actions/{aid} · POST /review (bulk)",
        "scope": "review",
        "note": "approve / reject workflow",
    },
    {
        "route": "POST/PATCH/DELETE /scenarios (mock lab)",
        "scope": "review",
        "note": "mock response overrides",
    },
    {
        "route": "POST /jobs (pipeline submit)",
        "scope": "execute",
        "note": "APK analysis submission",
    },
    {
        "route": "POST /api/keys · DELETE /api/keys/{id}",
        "scope": "admin",
        "note": "credential management",
    },
]


def hash_key(raw: str) -> str:
    """SHA-256 hex digest of a presented key."""
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def generate_key() -> tuple[str, str, str]:
    """Return ``(raw_secret, prefix, hash)`` for a new key."""
    raw = f"sk_live_{secrets.token_hex(18)}"
    return raw, raw[:16], hash_key(raw)


def serialize_key(row: dict[str, Any]) -> dict[str, Any]:
    """Map a key row into the console ApiKeyDTO."""
    return {
        "id": row["id"],
        "name": row["name"],
        "prefix": row["prefix"],
        "scopes": row.get("scopes") or [],
        "createdAt": row["created_at"],
        "lastUsedAt": row.get("last_used_at"),
        "revokedAt": row.get("revoked_at"),
        "callCount": int(row.get("call_count") or 0),
        "active": not row.get("revoked_at"),
    }


@dataclass
class AuthContext:
    """Result of authenticating one request."""

    presented: bool = False
    key: dict[str, Any] | None = None
    env_matched: bool = False
    source_ip: str = "127.0.0.1"
    scopes: list[str] = field(default_factory=list)


def authenticate(
    store: ConsoleStore, presented_key: str | None, env_key: str, source_ip: str = "127.0.0.1"
) -> AuthContext:
    """Authenticate a presented key against the env key and issued keys."""
    if not presented_key:
        return AuthContext(source_ip=source_ip)
    if env_key and secrets.compare_digest(presented_key, env_key):
        return AuthContext(
            presented=True,
            env_matched=True,
            source_ip=source_ip,
            scopes=sorted(VALID_SCOPES),
        )
    matched = store.get_key_by_hash(hash_key(presented_key))
    if matched is None or matched.get("revoked_at"):
        return AuthContext(presented=True, source_ip=source_ip)
    store.touch_key(matched["id"])
    return AuthContext(
        presented=True,
        key=matched,
        source_ip=source_ip,
        scopes=list(matched.get("scopes") or []),
    )


def authorize(
    store: ConsoleStore,
    presented_key: str | None,
    required_scope: str,
    env_key: str,
    *,
    source_ip: str = "127.0.0.1",
    path: str = "",
    app_id: str | None = None,
    action_name: str | None = None,
    method: str = "",
) -> tuple[AuthContext | None, dict[str, Any] | None]:
    """Enforce the console's scope model.

    Returns ``(auth, error)``. When ``error`` is not None it is a JSON-ready
    body with an ``status`` key; the caller should return it with that status.
    """
    auth = authenticate(store, presented_key, env_key, source_ip)

    if env_key and not auth.presented:
        store.add_audit(
            event="auth",
            method=method or "AUTH",
            path=path,
            status_code=401,
            app_id=app_id,
            action_name=action_name or "",
            source_ip=source_ip,
            params_masked={"reason": "missing_key"},
        )
        return auth, {
            "status": 401,
            "error": "unauthorized",
            "detail": "Missing or invalid X-Api-Key header",
        }

    if auth.presented and not auth.env_matched and auth.key is None:
        store.add_audit(
            event="auth",
            method=method or "AUTH",
            path=path,
            status_code=401,
            app_id=app_id,
            action_name=action_name or "",
            source_ip=source_ip,
            params_masked={"reason": "invalid_key"},
        )
        return auth, {
            "status": 401,
            "error": "unauthorized",
            "detail": "Invalid API key",
        }

    if auth.presented and required_scope not in auth.scopes:
        store.add_audit(
            event="auth",
            method=method or "AUTH",
            path=path,
            status_code=403,
            app_id=app_id,
            action_name=action_name or "",
            source_ip=source_ip,
            params_masked={
                "reason": "scope_denied",
                "requiredScope": required_scope,
                "keyScopes": auth.scopes,
            },
        )
        return auth, {
            "status": 403,
            "error": "scope_denied",
            "detail": f"Presented API key is missing the '{required_scope}' scope for this route.",
            "requiredScope": required_scope,
            "keyScopes": auth.scopes,
        }

    return auth, None


# ── Sliding-window rate limiter for the AI gateway ───────────────────────────

_WINDOW_SECONDS = 60.0
_DEFAULT_LIMIT = 60
_rate_lock = threading.Lock()
_rate_windows: dict[str, list[float]] = {}


def check_rate_limit(key_id: str, limit: int | None = None) -> dict[str, Any]:
    """Sliding-window per-key rate limit (requests / minute)."""
    resolved_limit = limit or _DEFAULT_LIMIT
    now = time.time()
    cutoff = now - _WINDOW_SECONDS
    with _rate_lock:
        hits = [t for t in _rate_windows.get(key_id, []) if t > cutoff]
        if len(hits) >= resolved_limit:
            _rate_windows[key_id] = hits
            retry_after = max(1, int(_WINDOW_SECONDS - (now - hits[0])) + 1)
            return {
                "allowed": False,
                "limit": resolved_limit,
                "remaining": 0,
                "retryAfterSec": retry_after,
            }
        hits.append(now)
        _rate_windows[key_id] = hits
        if len(_rate_windows) > 500:
            for stale in [
                k for k, v in _rate_windows.items() if all(now - t >= _WINDOW_SECONDS for t in v)
            ]:
                _rate_windows.pop(stale, None)
        return {
            "allowed": True,
            "limit": resolved_limit,
            "remaining": resolved_limit - len(hits),
            "retryAfterSec": 0,
        }


def meter_usage(store: ConsoleStore, key: dict[str, Any] | None, usage: dict[str, Any]) -> None:
    """Persist one usage row and bump the key's call count."""
    if key is None:
        return
    try:
        store.add_usage(key["id"], usage)
        store.increment_key_calls(key["id"])
    except Exception:  # pragma: no cover - metering must never break responses
        pass
