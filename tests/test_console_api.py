"""Console API tests — real DTO shapes backed by the console service."""

from __future__ import annotations

import asyncio
import shutil
from pathlib import Path
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from apps.gateway.src.audit import AuditLogger
from apps.gateway.src.console.router import ConsoleDeps, build_console_router
from apps.gateway.src.console.store import ConsoleStore
from apps.gateway.src.executor import ExecutionResult, Executor
from apps.gateway.src.jobs import JobError
from apps.gateway.src.rate_limit import RateLimiter
from apps.gateway.src.session import SessionManager
from apps.runtime.src.skill_registry import SkillRegistry
from packages.core_schema.models.action_catalog import ActionCatalog
from packages.core_schema.models.action_object import (
    ActionObject,
    AuthType,
    EvidenceRef,
    ParamSchema,
)


class _StubJob:
    """Minimal PipelineJob-compatible object for console job tests."""

    def __init__(self, job_id: str, **overrides: Any) -> None:
        self.job_id = job_id
        self.apk_path = overrides.get("apk_path", "demo.apk")
        self.package_name = overrides.get("package_name", "com.openai.chatgpt")
        self.app_id = overrides.get("app_id", "")
        self.stage = overrides.get("stage", "complete")
        self.progress = overrides.get("progress", 1.0)
        self.started_at = overrides.get("started_at", 1_700_000_000.0)
        self.completed_at = overrides.get("completed_at", 1_700_000_010.0)
        self.error = overrides.get("error")
        self.output_dir = overrides.get("output_dir", "")
        self.catalog_path = overrides.get("catalog_path")
        self.openapi_path = overrides.get("openapi_path")
        self.har_path = overrides.get("har_path")
        self.replay_report_path = overrides.get("replay_report_path")
        self.webhook_url = overrides.get("webhook_url")
        self.actions_discovered = overrides.get("actions_discovered", 0)
        self.profile = overrides.get("profile", "api")
        self.skip_dynamic = overrides.get("skip_dynamic", False)
        self.skill_id = overrides.get("skill_id")
        self.skill_path = overrides.get("skill_path")
        self.ui_framework = overrides.get("ui_framework")
        self.launcher_activity = overrides.get("launcher_activity")
        self.device_serial = overrides.get("device_serial")
        self.needs_human = overrides.get("needs_human", False)
        self.verified_dynamically = overrides.get("verified_dynamically", False)
        self.skill_verified = overrides.get("skill_verified", False)
        self.warnings = list(overrides.get("warnings", []))

    def to_dict(self) -> dict[str, Any]:
        return {
            "job_id": self.job_id,
            "apk_path": self.apk_path,
            "package_name": self.package_name,
            "app_id": self.app_id,
            "stage": self.stage,
            "progress": self.progress,
            "elapsed_seconds": 10.0,
            "error": self.error,
            "catalog_path": self.catalog_path,
            "openapi_path": self.openapi_path,
            "har_path": self.har_path,
            "replay_report_path": self.replay_report_path,
            "actions_discovered": self.actions_discovered,
            "profile": self.profile,
            "skip_dynamic": self.skip_dynamic,
            "skill_id": self.skill_id,
            "skill_path": self.skill_path,
            "ui_framework": self.ui_framework,
            "launcher_activity": self.launcher_activity,
            "device_serial": self.device_serial,
            "needs_human": self.needs_human,
            "verified_dynamically": self.verified_dynamically,
            "skill_verified": self.skill_verified,
            "warnings": list(self.warnings),
        }


class _StubJobManager:
    def __init__(self) -> None:
        self.jobs: dict[str, Any] = {}
        self.logs: dict[str, str] = {}
        self._events: dict[str, list[asyncio.Queue]] = {}

    def list_jobs(self) -> list[dict[str, Any]]:
        return [job.to_dict() for job in self.jobs.values()]

    def get(self, job_id: str) -> Any:
        return self.jobs.get(job_id)

    def get_log(self, job_id: str) -> str:
        return self.logs.get(job_id, "")

    def result(self, job_id: str) -> dict[str, Any]:
        job = self.jobs.get(job_id)
        if job is None:
            raise JobError(f"Job {job_id} not found")
        status = {"complete": "completed", "failed": "failed", "queued": "queued"}.get(
            job.stage, "processing"
        )
        return {
            **job.to_dict(),
            "id": job.job_id,
            "status": status,
            "progress": int(round(job.progress * 100)),
            "verified": bool(job.skill_verified) if job.skill_path else bool(job.openapi_path),
            "error_message": job.error,
            "verification": {
                "skillPath": job.skill_path,
                "catalogPath": job.catalog_path,
                "openapiPath": job.openapi_path,
                "verifiedDynamically": job.verified_dynamically,
            },
        }

    def artifact_zip(self, job_id: str) -> bytes:
        if job_id not in self.jobs:
            raise JobError(f"Job {job_id} not found")
        return b"PK\x03\x04demo"

    def subscribe_events(self, job_id: str) -> asyncio.Queue:
        queue: asyncio.Queue = asyncio.Queue()
        self._events.setdefault(job_id, []).append(queue)
        return queue

    def unsubscribe_events(self, job_id: str, queue: asyncio.Queue) -> None:
        queues = self._events.get(job_id, [])
        if queue in queues:
            queues.remove(queue)

    async def submit_upload(
        self,
        data: bytes,
        filename: str,
        *,
        profile: str = "api",
        skip_dynamic: bool = False,
        skip_review: bool = False,
        webhook_url: str | None = None,
        device_serial: str | None = None,
        vision_model: str | None = None,
    ) -> _StubJob:
        job = _StubJob(
            "job-upload",
            apk_path=filename,
            stage="queued",
            progress=0.0,
            profile=profile,
            skip_dynamic=skip_dynamic,
            device_serial=device_serial,
        )
        self.jobs[job.job_id] = job
        return job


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
    skills_dir = tmp_path / "skills"
    skill_dir = skills_dir / "chatgpt-android"
    skill_dir.mkdir(parents=True)
    shutil.copyfile(
        Path(__file__).parent / "fixtures" / "ui" / "chatgpt_skill.md",
        skill_dir / "SKILL.md",
    )
    registry = SkillRegistry(skills_dir)
    registry.load_all()
    job_manager = _StubJobManager()
    deps = ConsoleDeps(
        catalogs=catalogs,
        catalog_paths={},
        persist_catalog=persisted.append,
        job_manager=job_manager,  # type: ignore[arg-type]
        session_manager=SessionManager(store_path=tmp_path / "sessions.json"),
        audit_logger=AuditLogger(),
        rate_limiter=RateLimiter(max_requests=100, window_seconds=60),
        executor=executor,
        store=store,
        data_dir=tmp_path,
        skill_registry=registry,
    )
    app = FastAPI()
    app.include_router(build_console_router(deps))
    client = TestClient(app)
    client.job_manager = job_manager  # type: ignore[attr-defined]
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


def test_job_dto_and_result_endpoints(console):
    client, _catalogs, _persisted, _executor, _store = console
    job_manager = client.job_manager  # type: ignore[attr-defined]
    job_manager.jobs["job-1"] = _StubJob(
        "job-1",
        stage="complete",
        profile="uichat",
        skip_dynamic=False,
        skill_id="chatgpt-android",
        skill_path="skills/chatgpt-android/SKILL.md",
        skill_verified=True,
        verified_dynamically=True,
        warnings=["static-only fallback used"],
        ui_framework="NATIVE_VIEW",
        launcher_activity="com.openai.chatgpt/.MainActivity",
    )
    job_manager.logs["job-1"] = (
        "[12:00:00] complete stage=complete progress=1.00 skill_id=chatgpt-android"
    )

    listing = client.get("/api/jobs").json()
    assert listing[0]["id"] == "job-1"
    assert listing[0]["job_id"] == "job-1"
    assert listing[0]["profile"] == "uichat"
    assert listing[0]["mode"] == "dynamic"
    assert listing[0]["skillId"] == "chatgpt-android"
    assert listing[0]["skillPath"].endswith("SKILL.md")
    assert listing[0]["verified"] is True
    assert listing[0]["outputKind"] == "skill"
    assert listing[0]["outputName"] == "chatgpt-android"
    assert listing[0]["verification"]["verifiedDynamically"] is True
    assert listing[0]["warnings"] == ["static-only fallback used"]

    result = client.get("/api/jobs/job-1/result").json()
    assert result["status"] == "completed"
    assert result["skill_id"] == "chatgpt-android"
    assert result["verified"] is True
    assert result["verification"]["skillPath"].endswith("SKILL.md")

    log = client.get("/api/jobs/job-1/log")
    assert log.status_code == 200
    assert log.text.startswith("[12:00:00]")

    artifact = client.get("/api/jobs/job-1/artifact")
    assert artifact.status_code == 200
    assert artifact.content.startswith(b"PK")

    events = client.get("/api/jobs/job-1/events")
    assert events.status_code == 200
    assert "event: done" in events.text
    assert "chatgpt-android" in events.text

    assert client.get("/api/jobs/missing/result").status_code == 404
    assert client.get("/api/jobs/missing/log").status_code == 404
    assert client.get("/api/jobs/missing/artifact").status_code == 404
    assert client.get("/api/jobs/missing/events").status_code == 404


def test_job_submit_upload_apk_file(console):
    client, _catalogs, _persisted, _executor, _store = console
    response = client.post(
        "/api/jobs",
        files={"apk_file": ("demo.apk", b"PK\x03\x04demo", "application/octet-stream")},
        data={"profile": "uichat", "skip_dynamic": "true"},
    )
    assert response.status_code == 202
    body = response.json()
    assert body["job_id"] == "job-upload"
    assert body["profile"] == "uichat"
    assert body["mode"] == "static"
    assert body["skipDynamic"] is True


def test_skills_endpoints(console):
    client, _catalogs, _persisted, _executor, _store = console
    skills = client.get("/api/skills").json()
    assert len(skills) == 1
    assert skills[0]["skillId"] == "chatgpt-android"
    assert skills[0]["displayName"] == "ChatGPT"
    assert skills[0]["packageName"] == "com.openai.chatgpt"
    assert skills[0]["verifiedDynamically"] is True
    assert "send_message" in skills[0]["capabilities"]

    spec = client.get("/api/skills/chatgpt-android").json()
    assert spec["frontmatter"]["skill_id"] == "chatgpt-android"

    markdown = client.get("/api/skills/chatgpt-android/skill.md")
    assert markdown.status_code == 200
    assert "# block: selectors" in markdown.text

    mcp = client.get("/api/skills/chatgpt-android/mcp").json()
    assert mcp["skillId"] == "chatgpt-android"
    assert mcp["config"]["mcpServers"]["apk2skill"]["command"] == "apk2skill"
    assert "serve-mcp" in mcp["config"]["mcpServers"]["apk2skill"]["args"]
    assert len(mcp["tools"]) == 8
    assert "Install and Configure" in mcp["instructions"]

    report = client.post(
        "/api/skills/chatgpt-android/verify", json={"static_only": True}
    ).json()
    assert report["ok"] is True
    assert report["rolesMissing"] == []

    assert client.get("/api/skills/missing").status_code == 404
    assert client.get("/api/skills/missing/skill.md").status_code == 404
    assert client.get("/api/skills/missing/mcp").status_code == 404
    assert client.post("/api/skills/missing/verify", json={"static_only": True}).status_code == 404
    assert client.get("/api/apps/app-1/skill.md").status_code == 404

