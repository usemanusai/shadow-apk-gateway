"""Admin authentication for the console API.

Implements the ARTEX-style login portal contract (username + password + JWT
session + route guard) with a mandatory RFC 6238 Google Authenticator TOTP
second factor. The admin account can be bootstrapped through a one-time setup
token, or loaded from an existing Aether admin TOTP configuration file so the
same Google Authenticator entry and password work on both portals.

Security properties:
  * bcrypt password hashing for new/rotated passwords, constant-time SHA-256
    verification for legacy Aether configs;
  * TOTP verification with a +/-1 step clock-drift window and replay
    protection persisted in SQLite;
  * HS256 JWT sessions with issuer, expiry and jti, backed by a SQLite session
    table so logout and password/2FA rotation revoke every session;
  * per-IP and per-username sliding-window login rate limiting;
  * HttpOnly, SameSite=Lax, Secure-when-HTTPS session cookie plus Bearer token
    support for CLI/API clients.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import threading
import time
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import bcrypt
import jwt
import pyotp

SESSION_COOKIE = "shadow_session"
SESSION_ISSUER = "shadow-apk-gateway"
DEFAULT_SESSION_TTL = 12 * 3600
SETUP_TTL = 600
PASSWORD_MIN_LENGTH = 12
LOGIN_MAX_ATTEMPTS = 5
LOGIN_WINDOW_SECONDS = 300
TOTP_INTERVAL = 30
TOTP_CODE_RE = re.compile(r"^[0-9]{6}$")
SHA256_HASH_RE = re.compile(r"^[0-9a-fA-F]{64}$")
BCRYPT_PREFIXES = ("$2a$", "$2b$", "$2y$")


def _now_iso() -> str:
    now = datetime.now(UTC)
    return now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"


class AuthError(Exception):
    """Structured authentication error returned as a JSON response."""

    def __init__(
        self,
        status_code: int,
        error: str,
        detail: str,
        *,
        retry_after: int | None = None,
    ) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.error = error
        self.detail = detail
        self.retry_after = retry_after

    def to_dict(self) -> dict[str, Any]:
        return {"error": self.error, "detail": self.detail}


class LoginRateLimiter:
    """Sliding-window login attempt limiter keyed by IP and username."""

    def __init__(
        self,
        max_attempts: int = LOGIN_MAX_ATTEMPTS,
        window_seconds: int = LOGIN_WINDOW_SECONDS,
    ) -> None:
        self.max_attempts = max_attempts
        self.window_seconds = window_seconds
        self._attempts: dict[str, list[float]] = {}
        self._lock = threading.Lock()

    def _prune(self, key: str, now: float) -> list[float]:
        cutoff = now - self.window_seconds
        attempts = [stamp for stamp in self._attempts.get(key, []) if stamp > cutoff]
        if attempts:
            self._attempts[key] = attempts
        else:
            self._attempts.pop(key, None)
        return attempts

    def retry_after(self, key: str) -> int:
        now = time.monotonic()
        with self._lock:
            attempts = self._prune(key, now)
            if len(attempts) < self.max_attempts:
                return 0
            return max(1, int(self.window_seconds - (now - attempts[0])) + 1)

    def record_failure(self, key: str) -> None:
        now = time.monotonic()
        with self._lock:
            attempts = self._prune(key, now)
            attempts.append(now)
            self._attempts[key] = attempts

    def reset(self, key: str) -> None:
        with self._lock:
            self._attempts.pop(key, None)


def _qr_data_url(uri: str) -> str | None:
    """Render an otpauth URI as a PNG data URL for the setup dialog."""
    try:
        import qrcode

        image = qrcode.make(uri)
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")
    except Exception:
        return None


class AuthManager:
    """Admin authentication, TOTP enrollment and session lifecycle."""

    def __init__(self, store: Any, data_dir: str | Path) -> None:
        self.store = store
        self.data_dir = Path(data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        configured = os.environ.get("GATEWAY_AUTH_CONFIG", "").strip()
        self.config_path = Path(configured) if configured else self.data_dir / "auth.json"
        self.auth_required = os.environ.get("GATEWAY_AUTH_REQUIRED", "").strip().lower() in (
            "1",
            "true",
            "yes",
            "on",
        )
        try:
            configured_ttl = int(
                os.environ.get("GATEWAY_SESSION_TTL_SECONDS", str(DEFAULT_SESSION_TTL))
            )
            self.session_ttl = max(300, configured_ttl)
        except ValueError:
            self.session_ttl = DEFAULT_SESSION_TTL
        self._session_secret = self._load_session_secret()
        self._limiter = LoginRateLimiter()
        self._pending_setups: dict[str, dict[str, Any]] = {}
        self._pending_rotations: dict[str, dict[str, Any]] = {}
        self._lock = threading.RLock()
        if not os.environ.get("GATEWAY_SETUP_TOKEN", "").strip() and self._load_config() is None:
            self._setup_token()

    # ── Configuration and secrets ────────────────────────────────────────

    def _load_session_secret(self) -> str:
        env_secret = os.environ.get("GATEWAY_SESSION_SECRET", "").strip()
        if env_secret:
            return env_secret
        key_path = self.data_dir / "auth_session.key"
        if key_path.is_file():
            value = key_path.read_text(encoding="utf-8").strip()
            if value:
                return value
        value = secrets.token_urlsafe(48)
        key_path.write_text(value, encoding="utf-8")
        with contextlib.suppress(OSError):
            os.chmod(key_path, 0o600)
        return value

    def _load_config(self) -> dict[str, Any] | None:
        if not self.config_path.is_file():
            return None
        try:
            raw = json.loads(self.config_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        if not isinstance(raw, dict):
            return None
        password_hash = str(
            raw.get("password_hash") or raw.get("admin_password_hash") or ""
        ).strip()
        totp_secret = str(raw.get("totp_secret") or raw.get("secret") or "").strip()
        if not password_hash or not totp_secret:
            return None
        username = str(raw.get("username") or "admin").strip() or "admin"
        account = str(raw.get("account") or "admin@shadow-apk-gateway.local").strip()
        issuer = str(raw.get("issuer") or "Shadow APK Gateway").strip()
        scheme = str(raw.get("hash_scheme") or "").strip().lower()
        if not scheme:
            if password_hash.startswith(BCRYPT_PREFIXES):
                scheme = "bcrypt"
            elif SHA256_HASH_RE.fullmatch(password_hash):
                scheme = "sha256"
            else:
                scheme = "unknown"
        return {
            "username": username,
            "account": account,
            "issuer": issuer,
            "password_hash": password_hash,
            "totp_secret": totp_secret,
            "hash_scheme": scheme,
            "raw": raw,
        }

    def _write_config(self, config: dict[str, Any]) -> None:
        self.config_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = self.config_path.with_name(self.config_path.name + ".tmp")
        tmp_path.write_text(json.dumps(config, indent=2), encoding="utf-8")
        with contextlib.suppress(OSError):
            os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, self.config_path)

    def _setup_token(self) -> str:
        env_token = os.environ.get("GATEWAY_SETUP_TOKEN", "").strip()
        if env_token:
            return env_token
        token_path = self.data_dir / "setup_token.txt"
        if token_path.is_file():
            value = token_path.read_text(encoding="utf-8").strip()
            if value:
                return value
        value = secrets.token_urlsafe(32)
        token_path.write_text(value, encoding="utf-8")
        with contextlib.suppress(OSError):
            os.chmod(token_path, 0o600)
        return value

    @staticmethod
    def _credential_generation(config: dict[str, Any] | None) -> str:
        if not config:
            return ""
        material = f"{config['password_hash']}:{config['totp_secret']}".encode()
        return hashlib.sha256(material).hexdigest()[:24]

    # ── Status and verification helpers ──────────────────────────────────

    def status(self) -> dict[str, Any]:
        config = self._load_config()
        return {
            "initialized": config is not None,
            "auth_required": self.auth_required,
            "totp_enabled": config is not None,
            "username": config["username"] if config else "admin",
            "account": config["account"] if config else "",
            "issuer": config["issuer"] if config else "Shadow APK Gateway",
            "setup_required": config is None,
        }

    @staticmethod
    def _valid_usernames(config: dict[str, Any]) -> set[str]:
        names = {config["username"].lower(), config["account"].lower(), "admin"}
        local_part = config["account"].split("@", 1)[0].strip().lower()
        if local_part:
            names.add(local_part)
        return names

    @staticmethod
    def _verify_password(password: str, config: dict[str, Any]) -> bool:
        if not password:
            return False
        scheme = config["hash_scheme"]
        if scheme == "bcrypt":
            try:
                return bcrypt.checkpw(
                    password.encode("utf-8"), config["password_hash"].encode("utf-8")
                )
            except ValueError:
                return False
        if scheme == "sha256":
            digest = hashlib.sha256(password.encode("utf-8")).hexdigest()
            return hmac.compare_digest(digest, config["password_hash"].lower())
        return False

    def _verify_totp(self, code: str, secret: str, *, consume: bool) -> bool:
        clean = re.sub(r"\s+", "", str(code or ""))
        if not TOTP_CODE_RE.fullmatch(clean):
            return False
        totp = pyotp.TOTP(secret)
        now = time.time()
        for offset in (0, -1, 1):
            candidate_time = now + offset * TOTP_INTERVAL
            if hmac.compare_digest(totp.at(candidate_time), clean):
                step = int(candidate_time // TOTP_INTERVAL)
                if consume:
                    with self._lock:
                        last_step = int(self.store.get_auth_state("last_totp_step") or 0)
                        if step <= last_step:
                            return False
                        self.store.set_auth_state("last_totp_step", str(step))
                return True
        return False

    @staticmethod
    def _validate_password(password: str) -> None:
        if len(password) < PASSWORD_MIN_LENGTH:
            raise AuthError(
                400,
                "weak_password",
                f"Password must be at least {PASSWORD_MIN_LENGTH} characters long.",
            )
        classes = sum(
            1
            for pattern in (r"[a-z]", r"[A-Z]", r"[0-9]", r"[^A-Za-z0-9]")
            if re.search(pattern, password)
        )
        if classes < 3:
            raise AuthError(
                400,
                "weak_password",
                "Password must contain at least three of: lowercase, uppercase, digit, symbol.",
            )

    # ── Session lifecycle ────────────────────────────────────────────────

    def _issue_session(self, username: str, source_ip: str, user_agent: str) -> dict[str, Any]:
        jti = uuid.uuid4().hex
        now = int(time.time())
        expires = now + self.session_ttl
        payload = {
            "sub": username,
            "role": "admin",
            "iat": now,
            "exp": expires,
            "jti": jti,
            "iss": SESSION_ISSUER,
            "cred": self._credential_generation(self._load_config()),
        }
        token = jwt.encode(payload, self._session_secret, algorithm="HS256")
        expires_at = datetime.fromtimestamp(expires, UTC).strftime("%Y-%m-%dT%H:%M:%S.") + "000Z"
        self.store.create_auth_session(jti, username, expires_at, source_ip, user_agent)
        return {
            "token": token,
            "expires_in": self.session_ttl,
            "expires_at": expires_at,
            "username": username,
            "role": "admin",
        }

    def verify_token(self, token: str | None) -> dict[str, Any] | None:
        if not token:
            return None
        try:
            payload = jwt.decode(
                token,
                self._session_secret,
                algorithms=["HS256"],
                issuer=SESSION_ISSUER,
            )
        except jwt.PyJWTError:
            return None
        config = self._load_config()
        if config is not None:
            expected_cred = self._credential_generation(config)
            if str(payload.get("cred") or "") != expected_cred:
                return None
        jti = str(payload.get("jti") or "")
        if not jti:
            return None
        session = self.store.get_auth_session(jti)
        if session is None or session.get("revoked_at"):
            return None
        expires_at = str(session.get("expires_at") or "")
        if expires_at:
            try:
                expiry = datetime.fromisoformat(expires_at.replace("Z", "+00:00"))
            except ValueError:
                return None
            if expiry <= datetime.now(UTC):
                return None
        return {
            "username": session["username"],
            "role": str(payload.get("role") or "admin"),
            "jti": jti,
            "expires_at": expires_at,
            "source_ip": session.get("source_ip") or "127.0.0.1",
        }

    @staticmethod
    def token_from_request(request: Any) -> str:
        auth_header = request.headers.get("authorization", "")
        if auth_header.lower().startswith("bearer "):
            return auth_header[7:].strip()
        cookie = request.cookies.get(SESSION_COOKIE, "")
        if cookie:
            return cookie.strip()
        return request.headers.get("x-shadow-session", "").strip()

    def verify_request(self, request: Any) -> dict[str, Any] | None:
        return self.verify_token(self.token_from_request(request))

    def logout(self, token: str | None) -> bool:
        if not token:
            return False
        try:
            payload = jwt.decode(
                token,
                self._session_secret,
                algorithms=["HS256"],
                issuer=SESSION_ISSUER,
                options={"verify_exp": False},
            )
        except jwt.PyJWTError:
            return False
        jti = str(payload.get("jti") or "")
        return self.store.revoke_auth_session(jti) if jti else False

    # ── Login ────────────────────────────────────────────────────────────

    def login(
        self,
        username: str,
        password: str,
        totp_code: str,
        *,
        source_ip: str = "127.0.0.1",
        user_agent: str = "",
    ) -> dict[str, Any]:
        config = self._load_config()
        if config is None:
            raise AuthError(
                503,
                "auth_not_initialized",
                "Admin account is not initialized. Complete the first-run setup first.",
            )
        normalized_user = str(username or "").strip().lower()
        ip_key = f"ip:{source_ip}"
        user_key = f"user:{normalized_user or 'unknown'}"
        wait = self._limiter.retry_after(ip_key)
        if wait > 0:
            raise AuthError(
                429,
                "rate_limited",
                f"Too many login attempts. Try again in {wait} seconds.",
                retry_after=wait,
            )
        valid_user = normalized_user in self._valid_usernames(config)
        password_ok = self._verify_password(password, config)
        totp_ok = False
        if valid_user and password_ok:
            totp_ok = self._verify_totp(totp_code, config["totp_secret"], consume=True)
        if not (valid_user and password_ok and totp_ok):
            self._limiter.record_failure(ip_key)
            self._limiter.record_failure(user_key)
            raise AuthError(
                401,
                "invalid_credentials",
                "Incorrect username, password, or Google Authenticator code.",
            )
        self._limiter.reset(ip_key)
        self._limiter.reset(user_key)
        return self._issue_session(config["username"], source_ip, user_agent)

    # ── First-run setup ──────────────────────────────────────────────────

    def setup_begin(self, setup_token: str) -> dict[str, Any]:
        if self._load_config() is not None:
            raise AuthError(409, "already_initialized", "Admin account is already initialized.")
        expected = self._setup_token()
        if not hmac.compare_digest(str(setup_token or ""), expected):
            raise AuthError(401, "invalid_setup_token", "Invalid setup token.")
        secret = pyotp.random_base32()
        setup_id = uuid.uuid4().hex
        issuer = (
            os.environ.get("GATEWAY_AUTH_ISSUER", "Shadow APK Gateway").strip()
            or "Shadow APK Gateway"
        )
        account = (
            os.environ.get("GATEWAY_AUTH_ACCOUNT", "admin@shadow-apk-gateway.local").strip()
            or "admin@shadow-apk-gateway.local"
        )
        uri = pyotp.TOTP(secret).provisioning_uri(name=account, issuer_name=issuer)
        with self._lock:
            if self._load_config() is not None:
                raise AuthError(409, "already_initialized", "Admin account is already initialized.")
            self._pending_setups[setup_id] = {
                "secret": secret,
                "issuer": issuer,
                "account": account,
                "expires": time.time() + SETUP_TTL,
            }
        return {
            "setup_id": setup_id,
            "secret": secret,
            "provisioning_uri": uri,
            "qr_code_data_url": _qr_data_url(uri),
            "issuer": issuer,
            "account": account,
            "expires_in": SETUP_TTL,
        }

    def setup_complete(
        self,
        setup_id: str,
        password: str,
        totp_code: str,
        *,
        source_ip: str = "127.0.0.1",
        user_agent: str = "",
    ) -> dict[str, Any]:
        with self._lock:
            if self._load_config() is not None:
                raise AuthError(409, "already_initialized", "Admin account is already initialized.")
            pending = self._pending_setups.get(setup_id)
            if pending is None or pending["expires"] < time.time():
                raise AuthError(400, "setup_expired", "Setup session expired. Start setup again.")
            self._validate_password(password)
            if not self._verify_totp(totp_code, pending["secret"], consume=False):
                raise AuthError(401, "invalid_totp", "Invalid Google Authenticator code.")
            password_hash = bcrypt.hashpw(
                password.encode("utf-8"), bcrypt.gensalt(rounds=12)
            ).decode("utf-8")
            config = {
                "username": "admin",
                "account": pending["account"],
                "issuer": pending["issuer"],
                "password_hash": password_hash,
                "admin_password_hash": password_hash,
                "totp_secret": pending["secret"],
                "secret": pending["secret"],
                "hash_scheme": "bcrypt",
                "created_at": time.time(),
                "rotated_at": _now_iso(),
            }
            self._write_config(config)
            self._pending_setups.clear()
            self._pending_rotations.clear()
            self.store.revoke_all_auth_sessions()
            return self._issue_session("admin", source_ip, user_agent)

    # ── Password and 2FA rotation ────────────────────────────────────────

    def change_password(
        self,
        current_password: str,
        new_password: str,
        totp_code: str,
    ) -> dict[str, Any]:
        config = self._load_config()
        if config is None:
            raise AuthError(503, "auth_not_initialized", "Admin account is not initialized.")
        if not self._verify_password(current_password, config):
            raise AuthError(401, "invalid_credentials", "Current password is incorrect.")
        if not self._verify_totp(totp_code, config["totp_secret"], consume=True):
            raise AuthError(401, "invalid_totp", "Invalid Google Authenticator code.")
        self._validate_password(new_password)
        new_hash = bcrypt.hashpw(
            new_password.encode("utf-8"), bcrypt.gensalt(rounds=12)
        ).decode("utf-8")
        raw = dict(config["raw"])
        raw.update(
            {
                "username": config["username"],
                "account": config["account"],
                "issuer": config["issuer"],
                "password_hash": new_hash,
                "admin_password_hash": new_hash,
                "totp_secret": config["totp_secret"],
                "secret": config["totp_secret"],
                "hash_scheme": "bcrypt",
                "rotated_at": _now_iso(),
            }
        )
        self.store.revoke_all_auth_sessions(config["username"])
        with self._lock:
            self._pending_rotations.clear()
            self._write_config(raw)
        return {"ok": True, "relogin_required": True}

    def two_factor_setup(self) -> dict[str, Any]:
        config = self._load_config()
        if config is None:
            raise AuthError(503, "auth_not_initialized", "Admin account is not initialized.")
        raise AuthError(
            409,
            "already_enrolled",
            "2FA is already enrolled. Use Rotate 2FA to generate a new secret.",
        )

    def rotate_2fa_begin(self, totp_code: str, session_jti: str = "") -> dict[str, Any]:
        config = self._load_config()
        if config is None:
            raise AuthError(503, "auth_not_initialized", "Admin account is not initialized.")
        if not self._verify_totp(totp_code, config["totp_secret"], consume=True):
            raise AuthError(401, "invalid_totp", "Invalid Google Authenticator code.")
        secret = pyotp.random_base32()
        setup_id = uuid.uuid4().hex
        uri = pyotp.TOTP(secret).provisioning_uri(
            name=config["account"],
            issuer_name=config["issuer"],
        )
        with self._lock:
            self._pending_rotations.clear()
            self._pending_rotations[setup_id] = {
                "secret": secret,
                "expires": time.time() + SETUP_TTL,
                "session_jti": session_jti,
                "credential_generation": self._credential_generation(config),
            }
        return {
            "setup_id": setup_id,
            "secret": secret,
            "provisioning_uri": uri,
            "qr_code_data_url": _qr_data_url(uri),
            "issuer": config["issuer"],
            "account": config["account"],
            "expires_in": SETUP_TTL,
        }

    def rotate_2fa_complete(
        self, setup_id: str, totp_code: str, session_jti: str = ""
    ) -> dict[str, Any]:
        config = self._load_config()
        if config is None:
            raise AuthError(503, "auth_not_initialized", "Admin account is not initialized.")
        with self._lock:
            pending = self._pending_rotations.get(setup_id)
            if pending is None or pending["expires"] < time.time():
                raise AuthError(400, "setup_expired", "2FA rotation expired. Start again.")
            pending_jti = str(pending.get("session_jti") or "")
            if pending_jti and session_jti and pending_jti != session_jti:
                raise AuthError(
                    403,
                    "session_mismatch",
                    "2FA rotation was started by a different admin session.",
                )
            if pending.get("credential_generation") != self._credential_generation(config):
                raise AuthError(
                    409,
                    "credentials_changed",
                    "Admin credentials changed after this rotation started. Start again.",
                )
            if not self._verify_totp(totp_code, pending["secret"], consume=False):
                raise AuthError(401, "invalid_totp", "Invalid Google Authenticator code.")
            raw = dict(config["raw"])
            raw.update(
                {
                    "username": config["username"],
                    "account": config["account"],
                    "issuer": config["issuer"],
                    "password_hash": config["password_hash"],
                    "admin_password_hash": config["password_hash"],
                    "totp_secret": pending["secret"],
                    "secret": pending["secret"],
                    "hash_scheme": config["hash_scheme"],
                    "rotated_at": _now_iso(),
                }
            )
            self._write_config(raw)
            self._pending_rotations.clear()
            self.store.revoke_all_auth_sessions(config["username"])
        return {"ok": True, "relogin_required": True}
