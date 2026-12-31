"""Admin authentication tests — ARTEX-style login with mandatory Google 2FA."""

from __future__ import annotations

import hashlib
import time as real_time
from pathlib import Path

import pyotp
import pytest
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from apps.gateway.src.audit import AuditLogger
from apps.gateway.src.console import auth as auth_mod
from apps.gateway.src.console.auth import AuthManager
from apps.gateway.src.console.router import ConsoleAuthError, ConsoleDeps, build_console_router
from apps.gateway.src.console.store import ConsoleStore
from apps.gateway.src.executor import Executor
from apps.gateway.src.rate_limit import RateLimiter
from apps.gateway.src.session import SessionManager


class _FakeClock:
    """Deterministic clock so TOTP steps advance without sleeping."""

    def __init__(self) -> None:
        self.now = real_time.time() - 600.0
        self.mono = 1_000.0

    def time(self) -> float:
        return self.now

    def monotonic(self) -> float:
        return self.mono

    def advance(self, seconds: float) -> None:
        self.now += seconds
        self.mono += seconds


class _StubJobManager:
    def list_jobs(self) -> list[dict[str, object]]:
        return []


def _build_client(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    auth_required: bool = True,
):
    clock = _FakeClock()
    monkeypatch.setattr(auth_mod, "time", clock)
    monkeypatch.setenv("GATEWAY_AUTH_REQUIRED", "true" if auth_required else "false")
    monkeypatch.setenv("GATEWAY_SETUP_TOKEN", "setup-token-for-tests")
    monkeypatch.setenv("GATEWAY_SESSION_SECRET", "test-session-secret-" + "x" * 32)
    monkeypatch.setenv("GATEWAY_AUTH_CONFIG", str(tmp_path / "auth.json"))
    store = ConsoleStore(tmp_path / "console.db")
    auth_manager = AuthManager(store, tmp_path)
    deps = ConsoleDeps(
        catalogs={},
        catalog_paths={},
        persist_catalog=lambda _app_id: None,
        job_manager=_StubJobManager(),  # type: ignore[arg-type]
        session_manager=SessionManager(store_path=tmp_path / "sessions.json"),
        audit_logger=AuditLogger(),
        rate_limiter=RateLimiter(max_requests=100, window_seconds=60),
        executor=Executor(),
        store=store,
        data_dir=tmp_path,
        skill_registry=None,
        auth_manager=auth_manager,
    )
    app = FastAPI()

    @app.exception_handler(ConsoleAuthError)
    async def _auth_error(_request: Request, exc: ConsoleAuthError) -> JSONResponse:
        return JSONResponse(status_code=exc.status_code, content=exc.content)

    app.include_router(build_console_router(deps))
    client = TestClient(app)
    return client, auth_manager, store, clock


def _complete_setup(
    client: TestClient,
    clock: _FakeClock,
    password: str = "Str0ng!Passw0rd#2026",  # noqa: S107
) -> tuple[str, str]:
    begin = client.post("/api/auth/setup/begin", json={"setup_token": "setup-token-for-tests"})
    assert begin.status_code == 200, begin.text
    payload = begin.json()
    secret = payload["secret"]
    code = pyotp.TOTP(secret).at(clock.now)
    complete = client.post(
        "/api/auth/setup/complete",
        json={"setup_id": payload["setup_id"], "password": password, "totp_code": code},
    )
    assert complete.status_code == 200, complete.text
    return secret, password


def test_status_is_public_and_reports_setup_required(tmp_path, monkeypatch):
    client, _manager, store, _clock = _build_client(tmp_path, monkeypatch)
    try:
        status = client.get("/api/auth/status")
        assert status.status_code == 200
        body = status.json()
        assert body["initialized"] is False
        assert body["auth_required"] is True
        assert body["setup_required"] is True
    finally:
        store.close()


def test_protected_routes_reject_unauthenticated_requests(tmp_path, monkeypatch):
    client, _manager, store, _clock = _build_client(tmp_path, monkeypatch)
    try:
        response = client.get("/api/stats")
        assert response.status_code == 401
        assert response.json()["error"] == "unauthorized"
    finally:
        store.close()


def test_setup_login_session_and_logout_flow(tmp_path, monkeypatch):
    client, _manager, store, clock = _build_client(tmp_path, monkeypatch)
    try:
        secret, password = _complete_setup(client, clock)
        assert client.get("/api/auth/session").json()["authenticated"] is True
        assert client.get("/api/stats").status_code == 200

        logout = client.post("/api/auth/logout")
        assert logout.status_code == 200
        assert client.get("/api/auth/session").json()["authenticated"] is False
        assert client.get("/api/stats").status_code == 401

        clock.advance(30)
        login = client.post(
            "/api/auth/login",
            json={
                "username": "admin",
                "password": password,
                "totp_code": pyotp.TOTP(secret).at(clock.now),
            },
        )
        assert login.status_code == 200, login.text
        assert login.json()["role"] == "admin"
        assert "shadow_session" in login.cookies
        assert client.get("/api/stats").status_code == 200
    finally:
        store.close()


def test_login_rejects_wrong_password_and_replayed_totp(tmp_path, monkeypatch):
    client, _manager, store, clock = _build_client(tmp_path, monkeypatch)
    try:
        secret, password = _complete_setup(client, clock)
        client.post("/api/auth/logout")
        totp = pyotp.TOTP(secret)
        clock.advance(30)
        wrong = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "WrongPassword!1", "totp_code": totp.at(clock.now)},
        )
        assert wrong.status_code == 401
        assert wrong.json()["error"] == "invalid_credentials"

        clock.advance(30)
        good = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": password, "totp_code": totp.at(clock.now)},
        )
        assert good.status_code == 200, good.text
        client.post("/api/auth/logout")

        replay = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": password, "totp_code": totp.at(clock.now)},
        )
        assert replay.status_code == 401
    finally:
        store.close()


def test_login_rate_limiter_blocks_after_repeated_failures(tmp_path, monkeypatch):
    client, _manager, store, clock = _build_client(tmp_path, monkeypatch)
    try:
        _secret, _password = _complete_setup(client, clock)
        client.post("/api/auth/logout")
        for _ in range(5):
            response = client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "bad", "totp_code": "000000"},
            )
            assert response.status_code == 401
        blocked = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "bad", "totp_code": "000000"},
        )
        assert blocked.status_code == 429
        assert blocked.json()["error"] == "rate_limited"
        assert int(blocked.headers["Retry-After"]) > 0
    finally:
        store.close()


def test_bearer_token_authenticates_api_clients(tmp_path, monkeypatch):
    client, _manager, store, clock = _build_client(tmp_path, monkeypatch)
    try:
        _secret, _password = _complete_setup(client, clock)
        token = client.cookies.get("shadow_session")
        client.cookies.clear()
        headers = {"Authorization": f"Bearer {token}"}
        assert client.get("/api/stats", headers=headers).status_code == 200
        assert client.get("/api/auth/session", headers=headers).json()["authenticated"] is True
        assert client.get("/api/stats").status_code == 401
    finally:
        store.close()


def test_change_password_revokes_sessions_and_requires_new_password(tmp_path, monkeypatch):
    client, _manager, store, clock = _build_client(tmp_path, monkeypatch)
    try:
        secret, password = _complete_setup(client, clock)
        totp = pyotp.TOTP(secret)
        new_password = "N3w!Passw0rd#2026"  # noqa: S105
        clock.advance(30)
        changed = client.post(
            "/api/auth/change-password",
            json={
                "current_password": password,
                "new_password": new_password,
                "totp_code": totp.at(clock.now),
            },
        )
        assert changed.status_code == 200, changed.text
        assert changed.json()["relogin_required"] is True
        assert client.get("/api/stats").status_code == 401

        clock.advance(30)
        old_login = client.post(
            "/api/auth/login",
            json={
                "username": "admin",
                "password": password,
                "totp_code": totp.at(clock.now),
            },
        )
        assert old_login.status_code == 401
        clock.advance(30)
        new_login = client.post(
            "/api/auth/login",
            json={
                "username": "admin",
                "password": new_password,
                "totp_code": totp.at(clock.now),
            },
        )
        assert new_login.status_code == 200, new_login.text
    finally:
        store.close()


def test_2fa_rotation_replaces_secret_and_revokes_sessions(tmp_path, monkeypatch):
    client, _manager, store, clock = _build_client(tmp_path, monkeypatch)
    try:
        secret, password = _complete_setup(client, clock)
        old_totp = pyotp.TOTP(secret)
        clock.advance(30)
        begin = client.post(
            "/api/auth/2fa/rotate",
            json={"totp_code": old_totp.at(clock.now)},
        )
        assert begin.status_code == 200, begin.text
        rotation = begin.json()
        new_secret = rotation["secret"]
        assert new_secret != secret
        complete = client.post(
            "/api/auth/2fa/rotate/complete",
            json={
                "setup_id": rotation["setup_id"],
                "totp_code": pyotp.TOTP(new_secret).at(clock.now),
            },
        )
        assert complete.status_code == 200, complete.text
        assert client.get("/api/stats").status_code == 401

        clock.advance(30)
        old_login = client.post(
            "/api/auth/login",
            json={
                "username": "admin",
                "password": password,
                "totp_code": old_totp.at(clock.now),
            },
        )
        assert old_login.status_code == 401
        clock.advance(30)
        new_login = client.post(
            "/api/auth/login",
            json={
                "username": "admin",
                "password": password,
                "totp_code": pyotp.TOTP(new_secret).at(clock.now),
            },
        )
        assert new_login.status_code == 200, new_login.text
    finally:
        store.close()


def test_legacy_aether_sha256_config_is_accepted(tmp_path, monkeypatch):
    secret = pyotp.random_base32()
    password = "AetherLegacyPass!2026"  # noqa: S105
    config_path = tmp_path / "auth.json"
    config_path.write_text(
        '{"admin_password_hash": "'
        + hashlib.sha256(password.encode("utf-8")).hexdigest()
        + '", "secret": "'
        + secret
        + '", "issuer": "AetherPhone Cloud", "account": "admin@aetherphone.ai"}',
        encoding="utf-8",
    )
    client, _manager, store, clock = _build_client(tmp_path, monkeypatch)
    try:
        status = client.get("/api/auth/status").json()
        assert status["initialized"] is True
        assert status["issuer"] == "AetherPhone Cloud"
        login = client.post(
            "/api/auth/login",
            json={
                "username": "admin@aetherphone.ai",
                "password": password,
                "totp_code": pyotp.TOTP(secret).at(clock.now),
            },
        )
        assert login.status_code == 200, login.text
        assert client.get("/api/stats").status_code == 200
    finally:
        store.close()


def test_auth_disabled_keeps_console_open(tmp_path, monkeypatch):
    client, _manager, store, _clock = _build_client(tmp_path, monkeypatch, auth_required=False)
    try:
        assert client.get("/api/stats").status_code == 200
        assert client.get("/api/auth/status").json()["auth_required"] is False
    finally:
        store.close()


def test_setup_complete_rejects_second_pending_setup(tmp_path, monkeypatch):
    client, _manager, store, clock = _build_client(tmp_path, monkeypatch)
    try:
        first = client.post(
            "/api/auth/setup/begin", json={"setup_token": "setup-token-for-tests"}
        ).json()
        second = client.post(
            "/api/auth/setup/begin", json={"setup_token": "setup-token-for-tests"}
        ).json()
        password = "Str0ng!Passw0rd#2026"  # noqa: S105
        first_complete = client.post(
            "/api/auth/setup/complete",
            json={
                "setup_id": first["setup_id"],
                "password": password,
                "totp_code": pyotp.TOTP(first["secret"]).at(clock.now),
            },
        )
        assert first_complete.status_code == 200, first_complete.text
        second_complete = client.post(
            "/api/auth/setup/complete",
            json={
                "setup_id": second["setup_id"],
                "password": password,
                "totp_code": pyotp.TOTP(second["secret"]).at(clock.now),
            },
        )
        assert second_complete.status_code == 409
        assert second_complete.json()["error"] == "already_initialized"
    finally:
        store.close()


def test_2fa_rotation_rejects_superseded_session(tmp_path, monkeypatch):
    client, manager, store, clock = _build_client(tmp_path, monkeypatch)
    try:
        secret, _password = _complete_setup(client, clock)
        second = manager._issue_session("admin", "127.0.0.1", "second-session")
        clock.advance(30)
        begin = client.post(
            "/api/auth/2fa/rotate",
            json={"totp_code": pyotp.TOTP(secret).at(clock.now)},
        )
        assert begin.status_code == 200, begin.text
        rotation = begin.json()
        complete = client.post(
            "/api/auth/2fa/rotate/complete",
            headers={"Authorization": f"Bearer {second['token']}"},
            json={
                "setup_id": rotation["setup_id"],
                "totp_code": pyotp.TOTP(rotation["secret"]).at(clock.now),
            },
        )
        assert complete.status_code == 403
        assert complete.json()["error"] == "session_mismatch"
    finally:
        store.close()


def test_2fa_setup_does_not_export_enrolled_secret(tmp_path, monkeypatch):
    client, _manager, store, clock = _build_client(tmp_path, monkeypatch)
    try:
        _complete_setup(client, clock)
        response = client.get("/api/auth/2fa/setup")
        assert response.status_code == 409
        assert response.json()["error"] == "already_enrolled"
        assert "secret" not in response.json()
    finally:
        store.close()


def test_write_routes_require_auth(tmp_path, monkeypatch):
    client, _manager, store, clock = _build_client(tmp_path, monkeypatch)
    try:
        assert client.post("/api/audit", json={}).status_code == 401
        assert client.post("/api/keys/verify", json={"key": "bad"}).status_code == 401
        _complete_setup(client, clock)
        assert client.post("/api/audit", json={}).status_code == 200
    finally:
        store.close()


def test_valid_credentials_not_blocked_by_username_failures(tmp_path, monkeypatch):
    client, manager, store, clock = _build_client(tmp_path, monkeypatch)
    try:
        secret, password = _complete_setup(client, clock)
        client.post("/api/auth/logout")
        for _ in range(5):
            with pytest.raises(auth_mod.AuthError):
                manager.login("admin", "wrong", "000000", source_ip="10.0.0.1")
        result = manager.login(
            "admin",
            password,
            pyotp.TOTP(secret).at(clock.now),
            source_ip="10.0.0.2",
        )
        assert result["token"]
    finally:
        store.close()


def test_totp_rejects_non_ascii_digits(tmp_path, monkeypatch):
    client, _manager, store, clock = _build_client(tmp_path, monkeypatch)
    try:
        secret, password = _complete_setup(client, clock)
        client.post("/api/auth/logout")
        code = pyotp.TOTP(secret).at(clock.now)
        arabic = code.translate(str.maketrans("0123456789", "٠١٢٣٤٥٦٧٨٩"))
        response = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": password, "totp_code": arabic},
        )
        assert response.status_code == 401
    finally:
        store.close()
