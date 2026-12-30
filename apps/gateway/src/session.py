"""Session Manager — Auth token and session cookie management.

Manages sessions per (app_id, tenant_id). Stores credentials encrypted
at rest using Fernet symmetric encryption.

Key management:
- If GATEWAY_FERNET_KEY env var is set, uses that key (survives restarts).
- Otherwise generates an ephemeral key (sessions lost on restart).

Persistence:
- If GATEWAY_SESSION_STORE env var is set (or ``store_path`` is passed),
  sessions and encrypted credentials are persisted to a JSON file so that
  active sessions survive gateway restarts. The file never contains
  plaintext credentials — only Fernet ciphertext.
"""

from __future__ import annotations

import json
import logging
import os
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

from cryptography.fernet import Fernet, InvalidToken
from pydantic import BaseModel, Field

from packages.core_schema.models.action_catalog import ActionCatalog

logger = logging.getLogger("shadow-apk-gateway.session")

# Response body keys that commonly carry an auth token, in priority order.
TOKEN_BODY_KEYS = (
    "access_token",
    "accessToken",
    "token",
    "jwt",
    "id_token",
    "idToken",
    "auth_token",
    "authToken",
    "session_token",
    "sessionToken",
)

# Cookie attribute names that must not be treated as cookie name=value pairs.
COOKIE_ATTRIBUTES = frozenset({
    "path",
    "domain",
    "expires",
    "max-age",
    "secure",
    "httponly",
    "samesite",
    "priority",
    "partitioned",
    "version",
    "comment",
})


class SessionStartRequest(BaseModel):
    """Request to start a new session."""

    tenant_id: str = "default"
    credentials: dict[str, str] = Field(default_factory=dict)


@dataclass
class Session:
    """Active session with auth credentials."""

    session_id: str
    app_id: str
    tenant_id: str
    created_at: float
    expires_at: float
    auth_headers: dict[str, str] = field(default_factory=dict)
    cookies: dict[str, str] = field(default_factory=dict)
    execution_count: int = 0

    @property
    def is_expired(self) -> bool:
        return time.time() > self.expires_at

    def to_dict(self) -> dict[str, Any]:
        """Serialize session metadata (never includes credentials)."""
        return {
            "session_id": self.session_id,
            "app_id": self.app_id,
            "tenant_id": self.tenant_id,
            "created_at": self.created_at,
            "expires_at": self.expires_at,
            "auth_headers": dict(self.auth_headers),
            "cookies": dict(self.cookies),
            "execution_count": self.execution_count,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "Session":
        """Reconstruct a Session from persisted metadata."""
        return cls(
            session_id=str(data.get("session_id", uuid.uuid4())),
            app_id=str(data.get("app_id", "")),
            tenant_id=str(data.get("tenant_id", "default")),
            created_at=float(data.get("created_at", time.time())),
            expires_at=float(data.get("expires_at", time.time())),
            auth_headers=dict(data.get("auth_headers") or {}),
            cookies=dict(data.get("cookies") or {}),
            execution_count=int(data.get("execution_count", 0)),
        )


def _resolve_fernet_key() -> bytes:
    """Resolve the Fernet encryption key from environment or generate one.

    Supports GATEWAY_FERNET_KEY env var for deterministic key injection,
    which ensures sessions survive gateway restarts.
    """
    env_key = os.environ.get("GATEWAY_FERNET_KEY", "")
    if env_key:
        # Validate the key is a valid Fernet key
        try:
            Fernet(env_key.encode("utf-8"))
            return env_key.encode("utf-8")
        except Exception:
            logger.warning(
                "GATEWAY_FERNET_KEY is not a valid Fernet key; generating an ephemeral key"
            )
    return Fernet.generate_key()


def parse_set_cookie_headers(raw: str) -> dict[str, str]:
    """Parse one or more Set-Cookie header values into a cookie name → value map.

    Handles multiple headers separated by newlines (as produced by the executor
    when a response carries several Set-Cookie headers) and strips cookie
    attributes such as Path, Domain, Expires, HttpOnly, Secure and SameSite.
    """
    cookies: dict[str, str] = {}
    if not raw:
        return cookies

    for header_value in raw.split("\n"):
        header_value = header_value.strip()
        if not header_value:
            continue
        # The first segment is always "name=value"; the rest are attributes.
        first_segment = header_value.split(";", 1)[0].strip()
        if "=" not in first_segment:
            continue
        name, value = first_segment.split("=", 1)
        name = name.strip()
        if not name or name.lower() in COOKIE_ATTRIBUTES:
            continue
        cookies[name] = value.strip()

    return cookies


def extract_token_from_body(body: Any, depth: int = 0) -> Optional[str]:
    """Recursively search a JSON response body for an auth token string.

    Looks for common token keys at the top level and inside nested objects
    (for example ``{"data": {"access_token": "..."}}``). Only string values
    are accepted; numeric or boolean values are ignored.
    """
    if depth > 4 or not isinstance(body, dict):
        return None

    for key in TOKEN_BODY_KEYS:
        value = body.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()

    for key, value in body.items():
        if isinstance(value, dict):
            nested = extract_token_from_body(value, depth + 1)
            if nested:
                return nested

    return None


class SessionManager:
    """Manages auth sessions per (app_id, tenant_id).

    Sessions expire after a configurable TTL (default: 3600s).
    Credentials are stored encrypted using Fernet.

    Features:
    - Fernet key persistence via GATEWAY_FERNET_KEY env var
    - Optional on-disk session store (GATEWAY_SESSION_STORE) for restarts
    - Session credential rotation after execution_count threshold
    - Session expiry and cleanup
    """

    def __init__(
        self,
        ttl_seconds: int = 3600,
        encryption_key: Optional[bytes] = None,
        rotation_threshold: int = 100,
        store_path: Optional[str | Path] = None,
    ):
        self.ttl_seconds = ttl_seconds
        self.rotation_threshold = rotation_threshold
        self._fernet = Fernet(encryption_key or _resolve_fernet_key())
        self._sessions: dict[str, Session] = {}  # key = f"{app_id}:{tenant_id}"
        self._encrypted_credentials: dict[str, bytes] = {}

        env_store = os.environ.get("GATEWAY_SESSION_STORE", "")
        resolved_store = store_path or (env_store if env_store else None)
        self.store_path: Optional[Path] = Path(resolved_store) if resolved_store else None
        if self.store_path is not None:
            self._load_store()

    # ------------------------------------------------------------------
    # Persistence
    # ------------------------------------------------------------------

    def _load_store(self) -> None:
        """Load persisted sessions and encrypted credentials from disk."""
        if self.store_path is None or not self.store_path.exists():
            return
        try:
            data = json.loads(self.store_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            logger.warning("Could not read session store %s: %s", self.store_path, exc)
            return

        for key, session_data in (data.get("sessions") or {}).items():
            try:
                self._sessions[key] = Session.from_dict(session_data)
            except (TypeError, ValueError) as exc:
                logger.warning("Skipping malformed persisted session %s: %s", key, exc)

        for key, token in (data.get("credentials") or {}).items():
            try:
                self._encrypted_credentials[key] = token.encode("utf-8")
            except AttributeError:
                logger.warning("Skipping malformed persisted credentials for %s", key)

    def _save_store(self) -> None:
        """Persist sessions and encrypted credentials to disk (atomic write)."""
        if self.store_path is None:
            return
        payload = {
            "version": 1,
            "sessions": {key: session.to_dict() for key, session in self._sessions.items()},
            "credentials": {
                key: token.decode("utf-8") for key, token in self._encrypted_credentials.items()
            },
        }
        try:
            self.store_path.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = self.store_path.with_suffix(self.store_path.suffix + ".tmp")
            tmp_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
            os.replace(tmp_path, self.store_path)
        except OSError as exc:
            logger.warning("Could not write session store %s: %s", self.store_path, exc)

    # ------------------------------------------------------------------
    # Session lifecycle
    # ------------------------------------------------------------------

    async def start_session(
        self,
        app_id: str,
        tenant_id: str,
        credentials: dict[str, str],
        catalog: Optional[ActionCatalog] = None,
        executor: Optional[Any] = None,
    ) -> Session:
        """Start a new session, optionally running a login action.

        If the catalog contains a 'login' risk-tagged action and credentials
        are provided, the session manager will execute the login action
        and store the resulting auth token.
        """
        session_id = str(uuid.uuid4())
        now = time.time()

        session = Session(
            session_id=session_id,
            app_id=app_id,
            tenant_id=tenant_id,
            created_at=now,
            expires_at=now + self.ttl_seconds,
        )

        # Store encrypted credentials
        if credentials:
            cred_json = json.dumps(credentials).encode()
            encrypted = self._fernet.encrypt(cred_json)
            self._encrypted_credentials[f"{app_id}:{tenant_id}"] = encrypted

        # If we have a catalog with login actions, try to authenticate
        if catalog and executor and credentials:
            login_actions = [
                a for a in catalog.actions
                if "login" in a.risk_tags and a.approved
            ]
            if login_actions:
                login_action = login_actions[0]
                try:
                    from apps.gateway.src.executor import ExecutionRequest

                    exec_req = ExecutionRequest(
                        action=login_action,
                        params=credentials,
                        tenant_id=tenant_id,
                    )
                    result = await executor.execute(exec_req)

                    if 200 <= result.status_code < 300:
                        token = extract_token_from_body(result.body)
                        if token:
                            session.auth_headers["Authorization"] = f"Bearer {token}"

                        # Extract cookies from response headers (may contain
                        # several Set-Cookie headers separated by newlines)
                        set_cookie = ""
                        for header_name, header_value in result.headers.items():
                            if header_name.lower() == "set-cookie":
                                set_cookie = header_value
                                break
                        if set_cookie:
                            session.cookies.update(parse_set_cookie_headers(set_cookie))

                        # Some backends return the token in a response header
                        if "Authorization" not in session.auth_headers:
                            for header_name, header_value in result.headers.items():
                                if header_name.lower() == "authorization" and header_value:
                                    session.auth_headers["Authorization"] = header_value
                                    break

                except Exception as exc:
                    # Login failed — session is created but unauthenticated
                    logger.warning(
                        "Login action %s failed for %s/%s: %s",
                        login_action.action_id, app_id, tenant_id, exc,
                    )

        key = f"{app_id}:{tenant_id}"
        self._sessions[key] = session
        self._save_store()
        return session

    def get_session(self, app_id: str, tenant_id: str) -> Optional[dict]:
        """Retrieve active session auth data.

        Returns a dict with Authorization header and cookies, or None.
        """
        key = f"{app_id}:{tenant_id}"
        session = self._sessions.get(key)

        if not session or session.is_expired:
            if session and session.is_expired:
                del self._sessions[key]
                self._save_store()
            return None

        result: dict[str, str] = {}
        result.update(session.auth_headers)

        if session.cookies:
            cookie_str = "; ".join(f"{k}={v}" for k, v in session.cookies.items())
            result["cookies"] = cookie_str

        return result

    def get_session_by_id(self, app_id: str, session_id: str) -> Optional[Session]:
        """Look up a session by its public session_id."""
        for session in self._sessions.values():
            if session.app_id == app_id and session.session_id == session_id:
                if session.is_expired:
                    return None
                return session
        return None

    def list_sessions(self, app_id: Optional[str] = None) -> list[dict[str, Any]]:
        """List active (non-expired) sessions, optionally filtered by app."""
        now = time.time()
        result: list[dict[str, Any]] = []
        for session in self._sessions.values():
            if session.expires_at <= now:
                continue
            if app_id and session.app_id != app_id:
                continue
            result.append({
                "session_id": session.session_id,
                "app_id": session.app_id,
                "tenant_id": session.tenant_id,
                "created_at": session.created_at,
                "expires_at": session.expires_at,
                "authenticated": bool(session.auth_headers or session.cookies),
                "execution_count": session.execution_count,
            })
        return result

    def record_execution(self, app_id: str, tenant_id: str) -> None:
        """Record an execution against this session and check rotation threshold."""
        key = f"{app_id}:{tenant_id}"
        session = self._sessions.get(key)
        if not session:
            return

        session.execution_count += 1

        # Rotate credentials encryption key after threshold
        if session.execution_count >= self.rotation_threshold:
            self._rotate_credentials(key)
            session.execution_count = 0

        self._save_store()

    def _rotate_credentials(self, key: str) -> None:
        """Re-encrypt every stored credential with a fresh Fernet key.

        The new key is applied atomically: all ciphertexts are decrypted with
        the current key, re-encrypted with the new key, and only then is the
        active Fernet instance swapped. If any ciphertext cannot be decrypted
        the rotation is aborted and the existing key is kept, so no stored
        credential is ever left undecryptable.
        """
        if not self._encrypted_credentials:
            return

        try:
            decrypted: dict[str, bytes] = {}
            for cred_key, encrypted in self._encrypted_credentials.items():
                decrypted[cred_key] = self._fernet.decrypt(encrypted)

            new_key = Fernet.generate_key()
            new_fernet = Fernet(new_key)
            re_encrypted = {
                cred_key: new_fernet.encrypt(plaintext)
                for cred_key, plaintext in decrypted.items()
            }
        except (InvalidToken, ValueError, TypeError) as exc:
            logger.warning("Credential rotation aborted for %s: %s", key, exc)
            return

        self._encrypted_credentials = re_encrypted
        self._fernet = new_fernet
        self._save_store()

    def clear_session(self, app_id: str, session_id: str) -> None:
        """Clear a session by session_id."""
        to_delete = []
        for key, session in self._sessions.items():
            if session.app_id == app_id and session.session_id == session_id:
                to_delete.append(key)

        for key in to_delete:
            del self._sessions[key]
            self._encrypted_credentials.pop(key, None)

        if to_delete:
            self._save_store()

    def clear_all_sessions(self, app_id: str) -> None:
        """Clear all sessions for an app."""
        to_delete = [
            key for key, session in self._sessions.items()
            if session.app_id == app_id
        ]
        for key in to_delete:
            del self._sessions[key]
            self._encrypted_credentials.pop(key, None)

        if to_delete:
            self._save_store()

    def _decrypt_credentials(self, app_id: str, tenant_id: str) -> Optional[dict]:
        """Retrieve and decrypt stored credentials."""
        key = f"{app_id}:{tenant_id}"
        encrypted = self._encrypted_credentials.get(key)
        if not encrypted:
            return None

        try:
            decrypted = self._fernet.decrypt(encrypted)
        except InvalidToken:
            logger.warning("Stored credentials for %s could not be decrypted", key)
            return None
        return json.loads(decrypted)
