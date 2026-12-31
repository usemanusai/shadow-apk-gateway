"""Console API tests — real DTO shapes backed by the console service."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from apps.gateway.src.audit import AuditLogger
from apps.gateway.src.console.router import ConsoleDeps, build_console_router
from apps.gateway.src.console.store import ConsoleStore
from apps.gateway.src.executor import ExecutionResult, Executor
from apps.gateway.src.rate_limit import RateLimiter
from apps.gateway.src.session import SessionManager
from packages.core_schema.models.action_catalog import ActionCatalog
from packages.core_schema.models.action_object import (
    ActionObject,
    AuthType,
    EvidenceRef,
    ParamSchema,
)


class _StubJobManager:
    def __init__(self) -> None:
        self.jobs: dict[str, Any] = {}

    def list_jobs(self) -> list[dict[str, Any]]:
        return list(self.jobs.values())

    def get(self, job_id: str) -> Any:
        return self.jobs.get(job_id)

    def get_log(self, job_id: str) -> str:
        return ""


class _StubExecutor(Executor):
    def __init__(self) -> None:
        super().__init__()
        self.calls: list[dict[str, Any]] = []

    async def execute(self, request: Any, session: dict | None = None) -> ExecutionResult:
        self.calls.append({"action": request.action.action_id, "params": request.params})
        return ExecutionResult(
            correlation_id="corr-1",
            status_code=200,
            headers={"content-type": "application/json"},
            body={"ok": True, "user": {"id": 1}},
            latency_ms=42,
            request_url="https://api.example.com/v1/users/1",
        )


def _catalog(app_id: str = "app-1") -> ActionCatalog:
    return ActionCatalog(
        app_id=app_id,
        package_name="com.example.demo",
        version_name="1.2.3",
        version_code=42,
        analysis_timestamp="2026-01-01T00:00:00.000Z",
        static_finding_count=2,
        trace_record_count=1,
        actions=[
            ActionObject(
                action_id="act-get-user",
                source="merged",
                app_id=app_id,
                package_name="com.example.demo",
                version_name="1.2.3",
                version_code=42,
                method="GET",
                url_template="/v1/users/{user_id}",
                base_url="https://api.example.com",
                params=[
                    ParamSchema(
                        name="user_id",
                        location="path",
                        required=True,
                        type="string",
                        example="1",
                    ),
                    ParamSchema(
                        name="expand",
                        location="query",
                        required=False,
                        type="string",
                        example="profile",
                    ),
                ],
                auth_requirements=[AuthType.BEARER],
                confidence_score=0.8,
                evidence=[
                    EvidenceRef(source_type="smali", file_path="UserApi.smali", line_number=12),
                    EvidenceRef(source_type="frida_trace", file_path="capture.har"),
                ],
                risk_tags=["pii"],
                approved=True,
                approved_by="analyst",
            ),
            ActionObject(
                action_id="act-login",
                source="static",
                app_id=app_id,
                package_name="com.example.demo",
                version_name="1.2.3",
                version_code=42,
                method="POST",
                url_template="/v1/auth/login",
                base_url="https://api.example.com",
                params=[
                    ParamSchema(
                        name="password",
                        location="body",
                        required=True,
                        type="string",
                        example="secret",
                        sensitive=True,
                    )
                ],
                confidence_score=0.5,
                evidence=[EvidenceRef(source_type="smali", file_path="AuthApi.smali")],
                risk_tags=["login"],
            ),
        ],
    )


@pytest.fixture
def console(tmp_path: Path):
    store = ConsoleStore(tmp_path / "console.db")
    catalogs = {"app-1": _catalog("app-1")}
    persisted: list[str] = []
    executor = _StubExecutor()
    deps = ConsoleDeps(
        catalogs=catalogs,
        catalog_paths={},
        persist_catalog=persisted.append,
        job_manager=_StubJobManager(),  # type: ignore[arg-type]
        session_manager=SessionManager(store_path=tmp_path / "sessions.json"),
        audit_logger=AuditLogger(),
        rate_limiter=RateLimiter(max_requests=100, window_seconds=60),
        executor=executor,
        store=store,
        data_dir=tmp_path,
    )
    app = FastAPI()
    app.include_router(build_console_router(deps))
    client = TestClient(app)
    yield client, catalogs, persisted, executor, store
    store.close()


def test_stats_and_apps(console):
    client, _catalogs, _persisted, _executor, _store = console
    stats = client.get("/api/stats").json()
    assert stats["apps"] == 1
    assert stats["actions"] == 2
    assert stats["approved"] == 1
    assert stats["pending"] == 1
    assert stats["riskActions"] == 2
    assert stats["confidenceHistogram"][0]["count"] == 1

    apps = client.get("/api/apps").json()
    assert len(apps) == 1
    assert apps[0]["id"] == "app-1"
    assert apps[0]["packageName"] == "com.example.demo"
    assert apps[0]["stats"]["actions"] == 2
    assert apps[0]["stats"]["approved"] == 1

    detail = client.get("/api/apps/app-1").json()
    assert detail["name"] == "Demo"


def test_actions_filters_and_detail(console):
    client, _catalogs, _persisted, _executor, _store = console
    listing = client.get("/api/apps/app-1/actions").json()
    assert listing["total"] == 2
    assert listing["riskTags"] == ["login", "pii"]

    filtered = client.get("/api/apps/app-1/actions?method=POST&band=medium").json()
    assert filtered["total"] == 1
    assert filtered["actions"][0]["id"] == "act-login"

    detail = client.get("/api/actions/act-get-user").json()
    assert detail["action"]["id"] == "act-get-user"
    assert detail["action"]["dynamicVerified"] is True
    assert len(detail["evidences"]) == 2
    assert detail["signalsExact"] is True
    assert any(s["key"] == "dynamic" and s["hit"] for s in detail["signals"])

    search = client.get("/api/actions/search?q=login").json()
    assert len(search["results"]) == 1
    assert search["results"][0]["appName"] == "Demo"


def test_review_patch_and_bulk(console):
    client, catalogs, persisted, _executor, _store = console
    patched = client.patch(
        "/api/actions/act-login", json={"status": "approved", "notes": "looks good"}
    ).json()
    assert patched["status"] == "approved"
    assert patched["notes"] == "looks good"
    assert catalogs["app-1"].get_action("act-login").approved is True
    assert "app-1" in persisted

    queue = client.get("/api/review").json()
    assert queue["counts"]["pending"] == 0
    assert queue["counts"]["approved"] == 2

    bulk = client.post("/api/review", json={"status": "rejected", "confidenceMin": 0.0}).json()
    assert bulk["updated"] == 0


def test_scenarios_crud(console):
    client, _catalogs, _persisted, _executor, _store = console
    created = client.post(
        "/api/actions/act-get-user/scenarios",
        json={"name": "rate limited", "status": 429, "delayMs": 10, "body": {"error": "slow"}, "enabled": True},
    )
    assert created.status_code == 201
    scenario = created.json()
    assert scenario["enabled"] is True

    listed = client.get("/api/actions/act-get-user/scenarios").json()
    assert len(listed) == 1

    updated = client.patch(
        f"/api/scenarios/{scenario['id']}", json={"name": "renamed", "enabled": False}
    ).json()
    assert updated["name"] == "renamed"
    assert updated["enabled"] is False

    deleted = client.delete(f"/api/scenarios/{scenario['id']}").json()
    assert deleted["ok"] is True
    assert client.get("/api/actions/act-get-user/scenarios").json() == []


def test_execute_and_replay_diff(console):
    client, _catalogs, _persisted, executor, _store = console
    missing = client.post("/api/actions/act-get-user/execute", json={"params": {}})
    assert missing.status_code == 422
    assert "user_id" in missing.json()["missing"]

    auth_required = client.post(
        "/api/actions/act-get-user/execute", json={"params": {"user_id": "1"}}
    )
    assert auth_required.status_code == 401
    assert auth_required.json()["error"] == "auth_required"

    session = client.post("/api/apps/app-1/sessions", json={"label": "test"}).json()
    assert session["label"] == "test"
    assert session["expired"] is False

    result = client.post(
        "/api/actions/act-get-user/execute",
        json={"params": {"user_id": "1"}, "session_id": session["id"]},
    ).json()
    assert result["ok"] is True
    assert result["status"] == 200
    assert result["meta"]["simulated"] is False
    assert result["meta"]["sessionId"] == session["id"]
    assert executor.calls[-1]["params"]["user_id"] == "1"

    replay = client.post("/api/actions/act-get-user/replay-diff", json={})
    assert replay.status_code == 409
    assert replay.json()["error"] == "no_trace"

    audit = client.get("/api/audit").json()
    assert audit["total"] >= 1
    assert any(entry["event"] == "execute" for entry in audit["logs"])


def test_keys_lifecycle(console):
    client, _catalogs, _persisted, _executor, _store = console
    created = client.post("/api/keys", json={"name": "ci", "scopes": ["read", "execute"]})
    assert created.status_code == 201
    payload = created.json()
    assert payload["secret"].startswith("sk_live_")
    key_id = payload["key"]["id"]

    listed = client.get("/api/keys").json()
    assert any(k["id"] == key_id for k in listed["keys"])

    verified = client.post("/api/keys/verify", json={"key": payload["secret"]}).json()
    assert verified["ok"] is True
    assert verified["key"]["name"] == "ci"

    denied = client.post(
        "/api/keys/verify", json={"key": payload["secret"], "requiredScope": "admin"}
    ).json()
    assert denied["ok"] is False
    assert denied["error"] == "scope_denied"

    revoked = client.delete(f"/api/keys/{key_id}").json()
    assert revoked["key"]["active"] is False


def test_exports_and_diff(console):
    client, _catalogs, _persisted, _executor, _store = console
    spec = client.get("/api/apps/app-1/spec?fmt=json").json()
    assert spec["openapi"] == "3.1.0"
    yaml_text = client.get("/api/apps/app-1/spec?fmt=yaml").text
    assert "openapi:" in yaml_text

    postman = client.get("/api/apps/app-1/postman").json()
    assert postman["info"]["schema"].endswith("v2.1.0/collection.json")
    assert len(postman["item"]) == 2

    har = client.get("/api/apps/app-1/har").json()
    assert har["log"]["version"] == "1.2"

    catalog = client.get("/api/apps/app-1/catalog").json()
    assert catalog["action_count"] == 2
    assert catalog["app"]["package"] == "com.example.demo"

    matrix = client.get("/api/diff/matrix").json()
    assert matrix["matrix"][0]["cells"][0]["similarity"] == 1

    same = client.get("/api/diff?left=app-1&right=app-1")
    assert same.status_code == 400


def test_analytics_and_damru_profiles(console):
    client, _catalogs, _persisted, _executor, _store = console
    analytics = client.get("/api/analytics?window=24h").json()
    assert analytics["window"] == "24h"
    assert len(analytics["hourly"]) == 24
    assert len(analytics["heatmap"]) == 7
    assert analytics["insights"]

    profiles = client.get("/api/damru/profiles").json()
    assert len(profiles) >= 10
    assert any(p["key"] == "pixel_8_pro" for p in profiles)

    sessions = client.get("/api/damru/sessions").json()
    assert sessions["connected"] is False
    assert sessions["mode"] == "offline"


def test_jobs_listing(console):
    client, _catalogs, _persisted, _executor, _store = console
    assert client.get("/api/jobs").json() == []
    assert client.get("/api/jobs/missing").status_code == 404
