"""SQLite persistence for console-owned state.

Tables:
  action_reviews    — review decisions overlaid on catalog actions
  action_responses  — last real execution response per action
  scenarios         — Mock Lab response overrides
  audit_events      — console + gateway audit trail (unified feed)
  api_keys          — issued API keys (SHA-256 hashed, never plaintext)
  api_key_usage     — per-request usage rows for the AI gateway
  gateway_sessions  — console session records (labels, scopes, expiry)
  damru_workers     — stealth farm worker registry mirror
  stealth_sessions  — stealth replay session history
  device_profiles   — Android device profile catalogue
"""

from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any


def now_iso() -> str:
    """Return an ISO-8601 UTC timestamp with millisecond precision and Z suffix."""
    return (
        datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.")
        + f"{datetime.now(UTC).microsecond // 1000:03d}Z"
    )


def _row(row: sqlite3.Row | None) -> dict[str, Any] | None:
    return dict(row) if row is not None else None


class ConsoleStore:
    """Thread-safe SQLite store for console state."""

    def __init__(self, db_path: str | Path):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA foreign_keys=ON")
            self._create_schema()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def _create_schema(self) -> None:
        self._conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS action_reviews (
                action_id TEXT PRIMARY KEY,
                status TEXT NOT NULL,
                notes TEXT,
                reviewer TEXT,
                reviewed_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS action_responses (
                action_id TEXT PRIMARY KEY,
                status_code INTEGER NOT NULL,
                body TEXT NOT NULL,
                captured_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS scenarios (
                id TEXT PRIMARY KEY,
                action_id TEXT NOT NULL,
                name TEXT NOT NULL,
                status INTEGER NOT NULL DEFAULT 200,
                delay_ms INTEGER NOT NULL DEFAULT 0,
                body TEXT NOT NULL DEFAULT '{}',
                enabled INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_scenarios_action ON scenarios(action_id);
            CREATE TABLE IF NOT EXISTS audit_events (
                id TEXT PRIMARY KEY,
                app_id TEXT,
                action_id TEXT,
                action_name TEXT NOT NULL DEFAULT '',
                method TEXT NOT NULL DEFAULT '',
                path TEXT NOT NULL DEFAULT '',
                status_code INTEGER NOT NULL DEFAULT 0,
                duration_ms INTEGER NOT NULL DEFAULT 0,
                event TEXT NOT NULL DEFAULT 'execute',
                source_ip TEXT NOT NULL DEFAULT '127.0.0.1',
                params_masked TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_events(created_at);
            CREATE INDEX IF NOT EXISTS idx_audit_event ON audit_events(event);
            CREATE TABLE IF NOT EXISTS api_keys (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                prefix TEXT NOT NULL,
                key_hash TEXT NOT NULL UNIQUE,
                scopes TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                last_used_at TEXT,
                revoked_at TEXT,
                call_count INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS api_key_usage (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                key_id TEXT NOT NULL,
                endpoint TEXT NOT NULL,
                model TEXT NOT NULL DEFAULT '',
                status_code INTEGER NOT NULL DEFAULT 200,
                streamed INTEGER NOT NULL DEFAULT 0,
                prompt_tokens INTEGER NOT NULL DEFAULT 0,
                completion_tokens INTEGER NOT NULL DEFAULT 0,
                total_tokens INTEGER NOT NULL DEFAULT 0,
                duration_ms INTEGER NOT NULL DEFAULT 0,
                source_ip TEXT NOT NULL DEFAULT '127.0.0.1',
                error TEXT,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_usage_key ON api_key_usage(key_id);
            CREATE TABLE IF NOT EXISTS gateway_sessions (
                id TEXT PRIMARY KEY,
                app_id TEXT NOT NULL,
                label TEXT NOT NULL,
                encrypted_token TEXT NOT NULL,
                scopes TEXT NOT NULL DEFAULT '["*"]',
                created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_sessions_app ON gateway_sessions(app_id);
            CREATE TABLE IF NOT EXISTS damru_workers (
                serial TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                container_name TEXT NOT NULL,
                profile_key TEXT NOT NULL,
                proxy TEXT,
                chrome_version TEXT,
                status TEXT NOT NULL DEFAULT 'stopped',
                booted_at TEXT,
                last_used_at TEXT,
                sessions_total INTEGER NOT NULL DEFAULT 0,
                last_error TEXT
            );
            CREATE TABLE IF NOT EXISTS stealth_sessions (
                id TEXT PRIMARY KEY,
                worker_serial TEXT NOT NULL,
                kind TEXT NOT NULL,
                app_id TEXT,
                action_id TEXT,
                action_name TEXT,
                url TEXT,
                device_key TEXT NOT NULL,
                proxy TEXT,
                status TEXT NOT NULL,
                http_status INTEGER,
                duration_ms INTEGER,
                logs TEXT NOT NULL DEFAULT '[]',
                scores TEXT,
                har_entry_id TEXT,
                screenshot TEXT,
                created_at TEXT NOT NULL,
                finished_at TEXT
            );
            CREATE TABLE IF NOT EXISTS device_profiles (
                key TEXT PRIMARY KEY,
                brand TEXT NOT NULL,
                model TEXT NOT NULL,
                android_version TEXT NOT NULL,
                screen_w INTEGER NOT NULL,
                screen_h INTEGER NOT NULL,
                dpi INTEGER NOT NULL,
                ram_gb REAL NOT NULL,
                cores INTEGER NOT NULL,
                gpu TEXT NOT NULL,
                tier TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS auth_sessions (
                jti TEXT PRIMARY KEY,
                username TEXT NOT NULL,
                created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                source_ip TEXT NOT NULL DEFAULT '127.0.0.1',
                user_agent TEXT NOT NULL DEFAULT '',
                revoked_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_auth_sessions_username ON auth_sessions(username);
            CREATE TABLE IF NOT EXISTS auth_state (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            """
        )
        self._conn.commit()

    # ── Reviews ──────────────────────────────────────────────────────────

    def get_review(self, action_id: str) -> dict[str, Any] | None:
        with self._lock:
            return _row(
                self._conn.execute(
                    "SELECT * FROM action_reviews WHERE action_id = ?", (action_id,)
                ).fetchone()
            )

    def list_reviews(self) -> dict[str, dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM action_reviews").fetchall()
        return {r["action_id"]: dict(r) for r in rows}

    def set_review(
        self, action_id: str, status: str, notes: str | None, reviewer: str | None
    ) -> dict[str, Any]:
        reviewed_at = now_iso()
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO action_reviews (action_id, status, notes, reviewer, reviewed_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(action_id) DO UPDATE SET
                    status = excluded.status,
                    notes = COALESCE(excluded.notes, action_reviews.notes),
                    reviewer = excluded.reviewer,
                    reviewed_at = excluded.reviewed_at
                """,
                (action_id, status, notes, reviewer, reviewed_at),
            )
            self._conn.commit()
        return {
            "action_id": action_id,
            "status": status,
            "notes": notes,
            "reviewer": reviewer,
            "reviewed_at": reviewed_at,
        }

    # ── Last execution response ──────────────────────────────────────────

    def get_response(self, action_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = _row(
                self._conn.execute(
                    "SELECT * FROM action_responses WHERE action_id = ?", (action_id,)
                ).fetchone()
            )
        if row is None:
            return None
        try:
            row["body"] = json.loads(row["body"])
        except (TypeError, ValueError):
            row["body"] = {}
        return row

    def set_response(self, action_id: str, status_code: int, body: Any) -> None:
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO action_responses (action_id, status_code, body, captured_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(action_id) DO UPDATE SET
                    status_code = excluded.status_code,
                    body = excluded.body,
                    captured_at = excluded.captured_at
                """,
                (action_id, status_code, json.dumps(body, default=str), now_iso()),
            )
            self._conn.commit()

    # ── Scenarios ────────────────────────────────────────────────────────

    def list_scenarios(self, action_id: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM scenarios WHERE action_id = ? "
                "ORDER BY enabled DESC, created_at DESC",
                (action_id,),
            ).fetchall()
        return [self._scenario(r) for r in rows]

    def get_scenario(self, scenario_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM scenarios WHERE id = ?", (scenario_id,)
            ).fetchone()
        return self._scenario(row) if row else None

    def enabled_scenario(self, action_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM scenarios WHERE action_id = ? AND enabled = 1 LIMIT 1",
                (action_id,),
            ).fetchone()
        return self._scenario(row) if row else None

    def create_scenario(
        self,
        action_id: str,
        name: str,
        status: int,
        delay_ms: int,
        body: Any,
        enabled: bool,
    ) -> dict[str, Any]:
        scenario_id = f"scn_{uuid.uuid4().hex[:16]}"
        created_at = now_iso()
        with self._lock:
            if enabled:
                self._conn.execute(
                    "UPDATE scenarios SET enabled = 0 WHERE action_id = ?", (action_id,)
                )
            self._conn.execute(
                """
                INSERT INTO scenarios
                    (id, action_id, name, status, delay_ms, body, enabled, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    scenario_id,
                    action_id,
                    name,
                    status,
                    delay_ms,
                    json.dumps(body, default=str),
                    1 if enabled else 0,
                    created_at,
                ),
            )
            self._conn.commit()
        return {
            "id": scenario_id,
            "action_id": action_id,
            "name": name,
            "status": status,
            "delay_ms": delay_ms,
            "body": body,
            "enabled": enabled,
            "created_at": created_at,
        }

    def update_scenario(self, scenario_id: str, fields: dict[str, Any]) -> dict[str, Any] | None:
        existing = self.get_scenario(scenario_id)
        if existing is None:
            return None
        updates: list[str] = []
        values: list[Any] = []
        mapping = {
            "name": "name",
            "status": "status",
            "delay_ms": "delay_ms",
            "enabled": "enabled",
        }
        for key, column in mapping.items():
            if key in fields and fields[key] is not None:
                value = fields[key]
                if key == "enabled":
                    value = 1 if value else 0
                updates.append(f"{column} = ?")
                values.append(value)
        if "body" in fields and fields["body"] is not None:
            updates.append("body = ?")
            values.append(json.dumps(fields["body"], default=str))
        with self._lock:
            if fields.get("enabled") is True:
                self._conn.execute(
                    "UPDATE scenarios SET enabled = 0 WHERE action_id = ? AND id != ?",
                    (existing["action_id"], scenario_id),
                )
            if updates:
                values.append(scenario_id)
                self._conn.execute(
                    f"UPDATE scenarios SET {', '.join(updates)} WHERE id = ?",  # noqa: S608
                    values,
                )
            self._conn.commit()
        return self.get_scenario(scenario_id)

    def delete_scenario(self, scenario_id: str) -> bool:
        with self._lock:
            cur = self._conn.execute("DELETE FROM scenarios WHERE id = ?", (scenario_id,))
            self._conn.commit()
        return cur.rowcount > 0

    @staticmethod
    def _scenario(row: sqlite3.Row | dict[str, Any]) -> dict[str, Any]:
        data = dict(row)
        try:
            data["body"] = json.loads(data.get("body") or "{}")
        except (TypeError, ValueError):
            data["body"] = {}
        data["enabled"] = bool(data.get("enabled"))
        return data

    # ── Audit ────────────────────────────────────────────────────────────

    def add_audit(
        self,
        *,
        event: str,
        method: str,
        path: str,
        status_code: int = 200,
        duration_ms: int = 0,
        app_id: str | None = None,
        action_id: str | None = None,
        action_name: str = "",
        source_ip: str = "127.0.0.1",
        params_masked: dict[str, Any] | None = None,
        created_at: str | None = None,
    ) -> dict[str, Any]:
        entry = {
            "id": f"aud_{uuid.uuid4().hex[:16]}",
            "app_id": app_id,
            "action_id": action_id,
            "action_name": action_name,
            "method": method,
            "path": path,
            "status_code": status_code,
            "duration_ms": duration_ms,
            "event": event,
            "source_ip": source_ip,
            "params_masked": json.dumps(params_masked or {}, default=str),
            "created_at": created_at or now_iso(),
        }
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO audit_events
                    (id, app_id, action_id, action_name, method, path, status_code,
                     duration_ms, event, source_ip, params_masked, created_at)
                VALUES (:id, :app_id, :action_id, :action_name, :method, :path, :status_code,
                        :duration_ms, :event, :source_ip, :params_masked, :created_at)
                """,
                entry,
            )
            self._conn.commit()
        return entry

    def list_audit(
        self,
        *,
        event: str | None = None,
        app_id: str | None = None,
        limit: int = 100,
        since: str | None = None,
        until: str | None = None,
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        values: list[Any] = []
        if event:
            clauses.append("event = ?")
            values.append(event)
        if app_id:
            clauses.append("app_id = ?")
            values.append(app_id)
        if since:
            clauses.append("created_at >= ?")
            values.append(since)
        if until:
            clauses.append("created_at < ?")
            values.append(until)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        values.append(max(1, min(limit, 5000)))
        with self._lock:
            rows = self._conn.execute(
                f"SELECT * FROM audit_events {where} "  # noqa: S608 - clauses are literals
                "ORDER BY created_at DESC LIMIT ?",
                values,
            ).fetchall()
        return [dict(r) for r in rows]

    def audit_executions(
        self, *, since: str | None = None, until: str | None = None
    ) -> list[dict[str, Any]]:
        clauses = ["event = 'execute'"]
        values: list[Any] = []
        if since:
            clauses.append("created_at >= ?")
            values.append(since)
        if until:
            clauses.append("created_at < ?")
            values.append(until)
        with self._lock:
            rows = self._conn.execute(
                f"SELECT * FROM audit_events WHERE {' AND '.join(clauses)} "  # noqa: S608
                "ORDER BY created_at ASC",
                values,
            ).fetchall()
        return [dict(r) for r in rows]

    def count_action_executions(self, action_id: str) -> int:
        with self._lock:
            row = self._conn.execute(
                "SELECT COUNT(*) AS n FROM audit_events WHERE event = 'execute' AND action_id = ?",
                (action_id,),
            ).fetchone()
        return int(row["n"]) if row else 0

    # ── API keys ─────────────────────────────────────────────────────────

    def list_keys(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM api_keys ORDER BY created_at DESC").fetchall()
        return [self._key(r) for r in rows]

    def get_key(self, key_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM api_keys WHERE id = ?", (key_id,)).fetchone()
        return self._key(row) if row else None

    def get_key_by_hash(self, key_hash: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM api_keys WHERE key_hash = ?", (key_hash,)
            ).fetchone()
        return self._key(row) if row else None

    def create_key(
        self, name: str, prefix: str, key_hash: str, scopes: list[str]
    ) -> dict[str, Any]:
        key_id = f"key_{uuid.uuid4().hex[:16]}"
        created_at = now_iso()
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO api_keys (id, name, prefix, key_hash, scopes, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (key_id, name, prefix, key_hash, json.dumps(scopes), created_at),
            )
            self._conn.commit()
        return {
            "id": key_id,
            "name": name,
            "prefix": prefix,
            "key_hash": key_hash,
            "scopes": scopes,
            "created_at": created_at,
            "last_used_at": None,
            "revoked_at": None,
            "call_count": 0,
        }

    def revoke_key(self, key_id: str) -> dict[str, Any] | None:
        revoked_at = now_iso()
        with self._lock:
            self._conn.execute(
                "UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
                (revoked_at, key_id),
            )
            self._conn.commit()
        return self.get_key(key_id)

    def touch_key(self, key_id: str) -> None:
        with self._lock:
            self._conn.execute(
                "UPDATE api_keys SET last_used_at = ? WHERE id = ?", (now_iso(), key_id)
            )
            self._conn.commit()

    def increment_key_calls(self, key_id: str) -> None:
        with self._lock:
            self._conn.execute(
                "UPDATE api_keys SET call_count = call_count + 1 WHERE id = ?", (key_id,)
            )
            self._conn.commit()

    def add_usage(self, key_id: str, usage: dict[str, Any]) -> None:
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO api_key_usage
                    (key_id, endpoint, model, status_code, streamed, prompt_tokens,
                     completion_tokens, total_tokens, duration_ms, source_ip, error, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    key_id,
                    usage.get("endpoint", ""),
                    usage.get("model", ""),
                    int(usage.get("status_code", 200)),
                    1 if usage.get("streamed") else 0,
                    int(usage.get("prompt_tokens", 0)),
                    int(usage.get("completion_tokens", 0)),
                    int(usage.get("total_tokens", 0)),
                    int(usage.get("duration_ms", 0)),
                    usage.get("source_ip", "127.0.0.1"),
                    usage.get("error"),
                    now_iso(),
                ),
            )
            self._conn.commit()

    def usage_by_key(self) -> dict[str, dict[str, int]]:
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT key_id, COUNT(*) AS requests,
                       COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                       COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
                       COALESCE(SUM(total_tokens), 0) AS total_tokens
                FROM api_key_usage GROUP BY key_id
                """
            ).fetchall()
        return {
            r["key_id"]: {
                "requests": int(r["requests"]),
                "promptTokens": int(r["prompt_tokens"]),
                "completionTokens": int(r["completion_tokens"]),
                "totalTokens": int(r["total_tokens"]),
            }
            for r in rows
        }

    @staticmethod
    def _key(row: sqlite3.Row | dict[str, Any]) -> dict[str, Any]:
        data = dict(row)
        try:
            data["scopes"] = json.loads(data.get("scopes") or "[]")
        except (TypeError, ValueError):
            data["scopes"] = []
        return data

    # ── Console sessions ─────────────────────────────────────────────────

    def list_sessions(self, app_id: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM gateway_sessions WHERE app_id = ? ORDER BY created_at DESC",
                (app_id,),
            ).fetchall()
        return [self._session(r) for r in rows]

    def get_session(self, app_id: str, session_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM gateway_sessions WHERE id = ? AND app_id = ?",
                (session_id, app_id),
            ).fetchone()
        return self._session(row) if row else None

    def create_session(
        self,
        app_id: str,
        label: str,
        encrypted_token: str,
        scopes: list[str],
        expires_at: str,
    ) -> dict[str, Any]:
        session_id = f"ses_{uuid.uuid4().hex[:16]}"
        created_at = now_iso()
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO gateway_sessions
                    (id, app_id, label, encrypted_token, scopes, created_at, expires_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    session_id,
                    app_id,
                    label,
                    encrypted_token,
                    json.dumps(scopes),
                    created_at,
                    expires_at,
                ),
            )
            self._conn.commit()
        return {
            "id": session_id,
            "app_id": app_id,
            "label": label,
            "encrypted_token": encrypted_token,
            "scopes": scopes,
            "created_at": created_at,
            "expires_at": expires_at,
        }

    def update_session(self, session_id: str, fields: dict[str, Any]) -> dict[str, Any] | None:
        updates: list[str] = []
        values: list[Any] = []
        for key in ("label", "encrypted_token", "expires_at"):
            if fields.get(key) is not None:
                updates.append(f"{key} = ?")
                values.append(fields[key])
        if fields.get("scopes") is not None:
            updates.append("scopes = ?")
            values.append(json.dumps(fields["scopes"]))
        if updates:
            values.append(session_id)
            with self._lock:
                self._conn.execute(
                    f"UPDATE gateway_sessions SET {', '.join(updates)} WHERE id = ?",  # noqa: S608
                    values,
                )
                self._conn.commit()
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM gateway_sessions WHERE id = ?", (session_id,)
            ).fetchone()
        return self._session(row) if row else None

    def delete_session(self, session_id: str) -> bool:
        with self._lock:
            cur = self._conn.execute("DELETE FROM gateway_sessions WHERE id = ?", (session_id,))
            self._conn.commit()
        return cur.rowcount > 0

    @staticmethod
    def _session(row: sqlite3.Row | dict[str, Any]) -> dict[str, Any]:
        data = dict(row)
        try:
            data["scopes"] = json.loads(data.get("scopes") or "[]")
        except (TypeError, ValueError):
            data["scopes"] = []
        return data

    # ── Damru workers / stealth sessions / profiles ──────────────────────

    def list_workers(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM damru_workers ORDER BY name ASC").fetchall()
        return [dict(r) for r in rows]

    def get_worker(self, serial: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM damru_workers WHERE serial = ?", (serial,)
            ).fetchone()
        return _row(row)

    def upsert_worker(self, worker: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO damru_workers
                    (serial, name, container_name, profile_key, proxy, chrome_version,
                     status, booted_at, last_used_at, sessions_total, last_error)
                VALUES (:serial, :name, :container_name, :profile_key, :proxy, :chrome_version,
                        :status, :booted_at, :last_used_at, :sessions_total, :last_error)
                ON CONFLICT(serial) DO UPDATE SET
                    name = excluded.name,
                    container_name = excluded.container_name,
                    profile_key = excluded.profile_key,
                    proxy = excluded.proxy,
                    chrome_version = excluded.chrome_version,
                    status = excluded.status,
                    booted_at = excluded.booted_at,
                    last_used_at = excluded.last_used_at,
                    sessions_total = excluded.sessions_total,
                    last_error = excluded.last_error
                """,
                {
                    "serial": worker["serial"],
                    "name": worker.get("name") or worker["serial"],
                    "container_name": worker.get("container_name") or f"damru-{worker['serial']}",
                    "profile_key": worker.get("profile_key") or "pixel_8_pro",
                    "proxy": worker.get("proxy"),
                    "chrome_version": worker.get("chrome_version"),
                    "status": worker.get("status") or "stopped",
                    "booted_at": worker.get("booted_at"),
                    "last_used_at": worker.get("last_used_at"),
                    "sessions_total": int(worker.get("sessions_total") or 0),
                    "last_error": worker.get("last_error"),
                },
            )
            self._conn.commit()
        return self.get_worker(worker["serial"]) or {}

    def update_worker(self, serial: str, fields: dict[str, Any]) -> dict[str, Any] | None:
        allowed = {
            "name",
            "container_name",
            "profile_key",
            "proxy",
            "chrome_version",
            "status",
            "booted_at",
            "last_used_at",
            "sessions_total",
            "last_error",
        }
        updates: list[str] = []
        values: list[Any] = []
        for key, value in fields.items():
            if key in allowed:
                updates.append(f"{key} = ?")
                values.append(value)
        if updates:
            values.append(serial)
            with self._lock:
                self._conn.execute(
                    f"UPDATE damru_workers SET {', '.join(updates)} WHERE serial = ?",  # noqa: S608
                    values,
                )
                self._conn.commit()
        return self.get_worker(serial)

    def list_stealth_sessions(self, limit: int = 60) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM stealth_sessions ORDER BY created_at DESC LIMIT ?", (limit,)
            ).fetchall()
        return [self._stealth(r) for r in rows]

    def get_stealth_session(self, session_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM stealth_sessions WHERE id = ?", (session_id,)
            ).fetchone()
        return self._stealth(row) if row else None

    def create_stealth_session(self, session: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO stealth_sessions
                    (id, worker_serial, kind, app_id, action_id, action_name, url, device_key,
                     proxy, status, http_status, duration_ms, logs, scores, har_entry_id,
                     screenshot, created_at, finished_at)
                VALUES (:id, :worker_serial, :kind, :app_id, :action_id, :action_name, :url,
                        :device_key, :proxy, :status, :http_status, :duration_ms, :logs,
                        :scores, :har_entry_id, :screenshot, :created_at, :finished_at)
                """,
                {
                    "id": session["id"],
                    "worker_serial": session["worker_serial"],
                    "kind": session["kind"],
                    "app_id": session.get("app_id"),
                    "action_id": session.get("action_id"),
                    "action_name": session.get("action_name"),
                    "url": session.get("url"),
                    "device_key": session["device_key"],
                    "proxy": session.get("proxy"),
                    "status": session["status"],
                    "http_status": session.get("http_status"),
                    "duration_ms": session.get("duration_ms"),
                    "logs": json.dumps(session.get("logs") or []),
                    "scores": json.dumps(session["scores"])
                    if session.get("scores") is not None
                    else None,
                    "har_entry_id": session.get("har_entry_id"),
                    "screenshot": session.get("screenshot"),
                    "created_at": session["created_at"],
                    "finished_at": session.get("finished_at"),
                },
            )
            self._conn.commit()
        return self.get_stealth_session(session["id"]) or {}

    def update_stealth_session(
        self, session_id: str, fields: dict[str, Any]
    ) -> dict[str, Any] | None:
        updates: list[str] = []
        values: list[Any] = []
        for key in (
            "status",
            "http_status",
            "duration_ms",
            "har_entry_id",
            "screenshot",
            "finished_at",
        ):
            if key in fields:
                updates.append(f"{key} = ?")
                values.append(fields[key])
        if "logs" in fields:
            updates.append("logs = ?")
            values.append(json.dumps(fields["logs"] or []))
        if "scores" in fields:
            updates.append("scores = ?")
            values.append(json.dumps(fields["scores"]) if fields["scores"] is not None else None)
        if updates:
            values.append(session_id)
            with self._lock:
                self._conn.execute(
                    f"UPDATE stealth_sessions SET {', '.join(updates)} WHERE id = ?",  # noqa: S608
                    values,
                )
                self._conn.commit()
        return self.get_stealth_session(session_id)

    @staticmethod
    def _stealth(row: sqlite3.Row | dict[str, Any]) -> dict[str, Any]:
        data = dict(row)
        try:
            data["logs"] = json.loads(data.get("logs") or "[]")
        except (TypeError, ValueError):
            data["logs"] = []
        if data.get("scores") is not None:
            try:
                data["scores"] = json.loads(data["scores"])
            except (TypeError, ValueError):
                data["scores"] = None
        return data

    def list_profiles(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM device_profiles ORDER BY tier ASC, brand ASC, model ASC"
            ).fetchall()
        return [dict(r) for r in rows]

    def upsert_profile(self, profile: dict[str, Any]) -> None:
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO device_profiles
                    (key, brand, model, android_version, screen_w, screen_h, dpi, ram_gb,
                     cores, gpu, tier)
                VALUES (:key, :brand, :model, :android_version, :screen_w, :screen_h, :dpi,
                        :ram_gb, :cores, :gpu, :tier)
                ON CONFLICT(key) DO UPDATE SET
                    brand = excluded.brand,
                    model = excluded.model,
                    android_version = excluded.android_version,
                    screen_w = excluded.screen_w,
                    screen_h = excluded.screen_h,
                    dpi = excluded.dpi,
                    ram_gb = excluded.ram_gb,
                    cores = excluded.cores,
                    gpu = excluded.gpu,
                    tier = excluded.tier
                """,
                profile,
            )
            self._conn.commit()

    # ── Admin auth sessions and state ────────────────────────────────────

    def create_auth_session(
        self,
        jti: str,
        username: str,
        expires_at: str,
        source_ip: str = "127.0.0.1",
        user_agent: str = "",
    ) -> dict[str, Any]:
        created_at = now_iso()
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO auth_sessions
                    (jti, username, created_at, expires_at, source_ip, user_agent)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (jti, username, created_at, expires_at, source_ip, user_agent[:512]),
            )
            self._conn.execute(
                "DELETE FROM auth_sessions WHERE expires_at < ? OR revoked_at IS NOT NULL",
                (created_at,),
            )
            self._conn.commit()
        return {
            "jti": jti,
            "username": username,
            "created_at": created_at,
            "expires_at": expires_at,
            "source_ip": source_ip,
            "user_agent": user_agent[:512],
            "revoked_at": None,
        }

    def get_auth_session(self, jti: str) -> dict[str, Any] | None:
        with self._lock:
            return _row(
                self._conn.execute("SELECT * FROM auth_sessions WHERE jti = ?", (jti,)).fetchone()
            )

    def revoke_auth_session(self, jti: str) -> bool:
        with self._lock:
            cursor = self._conn.execute(
                "UPDATE auth_sessions SET revoked_at = ? WHERE jti = ? AND revoked_at IS NULL",
                (now_iso(), jti),
            )
            self._conn.commit()
        return cursor.rowcount > 0

    def revoke_all_auth_sessions(self, username: str | None = None) -> int:
        with self._lock:
            if username:
                cursor = self._conn.execute(
                    "UPDATE auth_sessions SET revoked_at = ? "
                    "WHERE username = ? AND revoked_at IS NULL",
                    (now_iso(), username),
                )
            else:
                cursor = self._conn.execute(
                    "UPDATE auth_sessions SET revoked_at = ? WHERE revoked_at IS NULL",
                    (now_iso(),),
                )
            self._conn.commit()
        return cursor.rowcount

    def get_auth_state(self, key: str) -> str | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT value FROM auth_state WHERE key = ?", (key,)
            ).fetchone()
        return str(row["value"]) if row is not None else None

    def set_auth_state(self, key: str, value: str) -> None:
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO auth_state (key, value, updated_at) VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET
                    value = excluded.value, updated_at = excluded.updated_at
                """,
                (key, value, now_iso()),
            )
            self._conn.commit()
