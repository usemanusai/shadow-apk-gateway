"""Tests for session credential rotation, cookie parsing, and persistence."""

import json

import pytest
from cryptography.fernet import Fernet

from apps.gateway.src.session import (
    SessionManager,
    extract_token_from_body,
    parse_set_cookie_headers,
)


class TestCookieParsing:
    """Test Set-Cookie header parsing."""

    def test_single_cookie_with_attributes(self):
        cookies = parse_set_cookie_headers(
            "session=abc123; Path=/; HttpOnly; Secure; SameSite=Lax"
        )
        assert cookies == {"session": "abc123"}

    def test_multiple_cookies_newline_separated(self):
        raw = "session=abc123; Path=/\ncsrftoken=xyz789; Path=/; HttpOnly"
        cookies = parse_set_cookie_headers(raw)
        assert cookies == {"session": "abc123", "csrftoken": "xyz789"}

    def test_empty_header(self):
        assert parse_set_cookie_headers("") == {}

    def test_malformed_header_ignored(self):
        assert parse_set_cookie_headers("not-a-cookie") == {}

    def test_cookie_value_with_equals(self):
        cookies = parse_set_cookie_headers("token=abc=def==; Path=/")
        assert cookies == {"token": "abc=def=="}


class TestTokenExtraction:
    """Test recursive token extraction from response bodies."""

    def test_top_level_token(self):
        assert extract_token_from_body({"token": "abc"}) == "abc"

    def test_nested_access_token(self):
        body = {"data": {"user": {"access_token": "nested-token"}}}
        assert extract_token_from_body(body) == "nested-token"

    def test_priority_order(self):
        body = {"token": "plain", "access_token": "preferred"}
        assert extract_token_from_body(body) == "preferred"

    def test_no_token(self):
        assert extract_token_from_body({"status": "ok"}) is None

    def test_non_string_token_ignored(self):
        assert extract_token_from_body({"token": 12345}) is None

    def test_non_dict_body(self):
        assert extract_token_from_body(["token"]) is None


class TestCredentialRotation:
    """Test that credential rotation re-encrypts every stored credential."""

    @pytest.mark.asyncio
    async def test_rotation_preserves_all_credentials(self):
        manager = SessionManager(rotation_threshold=2)
        await manager.start_session("app1", "t1", {"username": "alice", "password": "pw1"})
        await manager.start_session("app1", "t2", {"username": "bob", "password": "pw2"})
        await manager.start_session("app2", "t1", {"username": "carol", "password": "pw3"})

        old_key = manager._fernet
        manager._rotate_credentials("app1:t1")
        assert manager._fernet is not old_key

        # Every credential must still decrypt with the new key
        assert manager._decrypt_credentials("app1", "t1") == {
            "username": "alice", "password": "pw1",
        }
        assert manager._decrypt_credentials("app1", "t2") == {
            "username": "bob", "password": "pw2",
        }
        assert manager._decrypt_credentials("app2", "t1") == {
            "username": "carol", "password": "pw3",
        }

    @pytest.mark.asyncio
    async def test_execution_threshold_triggers_rotation(self):
        manager = SessionManager(rotation_threshold=3)
        await manager.start_session("app1", "t1", {"username": "alice", "password": "pw"})
        old_key = manager._fernet

        for _ in range(3):
            manager.record_execution("app1", "t1")

        assert manager._fernet is not old_key
        assert manager._decrypt_credentials("app1", "t1") == {
            "username": "alice", "password": "pw",
        }
        assert manager._sessions["app1:t1"].execution_count == 0

    @pytest.mark.asyncio
    async def test_rotation_with_no_credentials_is_noop(self):
        manager = SessionManager()
        old_key = manager._fernet
        manager._rotate_credentials("missing:key")
        assert manager._fernet is old_key


class TestSessionPersistence:
    """Test on-disk session store."""

    @pytest.mark.asyncio
    async def test_sessions_survive_restart(self, tmp_path):
        store = tmp_path / "sessions.json"
        key = Fernet.generate_key()

        manager = SessionManager(encryption_key=key, store_path=store)
        session = await manager.start_session("app1", "t1", {"username": "alice", "password": "pw"})
        assert store.exists()

        # New manager instance loads persisted state
        restored = SessionManager(encryption_key=key, store_path=store)
        auth = restored.get_session("app1", "t1")
        assert auth is not None
        assert restored._decrypt_credentials("app1", "t1") == {
            "username": "alice", "password": "pw",
        }
        assert restored.get_session_by_id("app1", session.session_id) is not None

    @pytest.mark.asyncio
    async def test_store_never_contains_plaintext_credentials(self, tmp_path):
        store = tmp_path / "sessions.json"
        manager = SessionManager(store_path=store)
        await manager.start_session("app1", "t1", {"username": "alice", "password": "super-secret-pw"})

        raw = store.read_text(encoding="utf-8")
        assert "super-secret-pw" not in raw
        assert "alice" not in raw

    @pytest.mark.asyncio
    async def test_list_sessions_filters_by_app(self, tmp_path):
        manager = SessionManager(store_path=tmp_path / "sessions.json")
        await manager.start_session("app1", "t1", {})
        await manager.start_session("app2", "t1", {})

        assert len(manager.list_sessions()) == 2
        assert len(manager.list_sessions("app1")) == 1
        assert manager.list_sessions("app1")[0]["app_id"] == "app1"
