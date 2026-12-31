"""Tests for the uichat pipeline profile, job upload/events/log/artifact, and skill routes."""

import asyncio
import io
import json
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from apps.extractor.src.ingest import ingest_from_decompiled
from apps.gateway.src.jobs import JobError, JobManager
from apps.gateway.src.orchestrator import Orchestrator, PipelineJob, PipelineStage
from apps.gateway.src.skill_compiler import write_skill
from packages.core_schema.models.skill_spec import SkillSpec
from packages.core_schema.models.ui_snapshot import DynamicFindings
from packages.core_schema.models.ui_taxonomy import ElementRole, SelectorCandidate, SelectorType
from tests.ui_helpers import FIXTURES, make_chat_device, make_skill_spec

DECOMPILED_FIXTURE = FIXTURES / "decompiled"


def _dynamic_findings() -> DynamicFindings:
    return DynamicFindings(
        package_name="com.example.chat",
        probes_run=["probe_1_idle", "probe_2_composing", "probe_3_streaming"],
        role_selectors={
            ElementRole.INPUT_PROMPT.value: [
                SelectorCandidate(
                    type=SelectorType.RESOURCE_ID,
                    value="com.example.chat:id/input",
                    confidence=0.95,
                )
            ],
            ElementRole.ACTION_SEND.value: [
                SelectorCandidate(
                    type=SelectorType.RESOURCE_ID,
                    value="com.example.chat:id/send",
                    confidence=0.9,
                )
            ],
            ElementRole.CONTAINER_LATEST_RESPONSE.value: [
                SelectorCandidate(
                    type=SelectorType.RESOURCE_ID,
                    value="com.example.chat:id/response",
                    confidence=0.85,
                )
            ],
        },
        role_confidence={
            ElementRole.INPUT_PROMPT.value: 0.95,
            ElementRole.ACTION_SEND.value: 0.9,
            ElementRole.CONTAINER_LATEST_RESPONSE.value: 0.85,
        },
        observed_states=["STREAMING", "IDLE_ACTIVE_CHAT"],
        ttft_ms=900,
        generation_ms=4200,
        stability_window_ms=1500,
    )


class FixtureOrchestrator(Orchestrator):
    """Orchestrator that ingests the pre-decompiled UI fixture."""

    async def _aether_capture(self, job, manifest):
        return None

    async def _ingest(self, job: PipelineJob) -> dict:
        manifest = ingest_from_decompiled(str(DECOMPILED_FIXTURE))
        manifest_path = Path(job.output_dir) / "manifest.json"
        manifest_path.write_text(
            json.dumps(manifest.model_dump(mode="json"), indent=2), encoding="utf-8"
        )
        return manifest.model_dump(mode="json")


class FakeOrchestrator(Orchestrator):
    """Orchestrator that skips APK ingestion and produces a synthetic catalog."""

    async def _aether_capture(self, job, manifest):
        return None

    async def _ingest(self, job: PipelineJob) -> dict:
        return {
            "apk_sha256": "0" * 64,
            "package_name": "com.fake.app",
            "version_name": "1.0.0",
            "version_code": 1,
            "decompiled_root": ".",
            "ui_framework": "NATIVE_VIEW",
            "launcher_activity": "com.fake.app.MainActivity",
        }

    async def _static_analysis(self, job: PipelineJob, manifest: dict) -> list[dict]:
        return []

    async def _dynamic_analysis(self, job: PipelineJob, manifest: dict) -> list[dict]:
        return []

    async def _ui_dynamic_probing(self, job, manifest, static_candidates):
        return None


async def _runner(job, manifest, static_candidates):
    return _dynamic_findings()


class TestOrchestratorProfiles:
    @pytest.mark.asyncio
    async def test_uichat_profile_compiles_skill(self, tmp_path):
        orchestrator = FixtureOrchestrator(
            str(tmp_path / "output"),
            skills_dir=tmp_path / "skills",
            ui_prober_runner=_runner,
        )
        job = await orchestrator.run_pipeline(
            apk_path="fixture.apk", skip_dynamic=False, profile="uichat"
        )
        assert job.stage == PipelineStage.COMPLETE
        assert job.profile == "uichat"
        assert job.skill_id == "chat-android"
        assert job.skill_path and Path(job.skill_path).is_file()
        assert job.ui_framework == "NATIVE_VIEW"
        assert job.launcher_activity == "com.example.chat.MainActivity"
        assert job.catalog_path is None
        spec = SkillSpec.from_markdown(Path(job.skill_path).read_text(encoding="utf-8"))
        assert spec.frontmatter.verified_dynamically is True
        assert (Path(job.output_dir) / "ui_static_candidates.json").is_file()
        assert (Path(job.output_dir) / "skill.json").is_file()

    @pytest.mark.asyncio
    async def test_uichat_static_only(self, tmp_path):
        orchestrator = FixtureOrchestrator(
            str(tmp_path / "output"), skills_dir=tmp_path / "skills"
        )
        job = await orchestrator.run_pipeline(
            apk_path="fixture.apk", skip_dynamic=True, profile="uichat"
        )
        assert job.stage == PipelineStage.COMPLETE
        assert job.skill_path and Path(job.skill_path).is_file()
        spec = SkillSpec.from_markdown(Path(job.skill_path).read_text(encoding="utf-8"))
        assert spec.frontmatter.verified_dynamically is False

    @pytest.mark.asyncio
    async def test_both_profile_produces_catalog_and_skill(self, tmp_path):
        orchestrator = FixtureOrchestrator(
            str(tmp_path / "output"),
            skills_dir=tmp_path / "skills",
            ui_prober_runner=_runner,
        )
        job = await orchestrator.run_pipeline(
            apk_path="fixture.apk", skip_dynamic=False, profile="both"
        )
        assert job.stage == PipelineStage.COMPLETE
        assert job.catalog_path and Path(job.catalog_path).is_file()
        assert job.openapi_path and Path(job.openapi_path).is_file()
        assert job.skill_path and Path(job.skill_path).is_file()

    @pytest.mark.asyncio
    async def test_api_profile_unchanged(self, tmp_path):
        orchestrator = FixtureOrchestrator(
            str(tmp_path / "output"), skills_dir=tmp_path / "skills"
        )
        job = await orchestrator.run_pipeline(
            apk_path="fixture.apk", skip_dynamic=True, profile="api"
        )
        assert job.stage == PipelineStage.COMPLETE
        assert job.skill_path is None
        assert job.catalog_path and Path(job.catalog_path).is_file()

    @pytest.mark.asyncio
    async def test_invalid_profile_raises(self, tmp_path):
        orchestrator = FixtureOrchestrator(str(tmp_path / "output"))
        with pytest.raises(ValueError):
            await orchestrator.run_pipeline(apk_path="fixture.apk", profile="nope")


class TestJobManagerUploadAndEvents:
    @pytest.mark.asyncio
    async def test_submit_upload_uichat_and_artifacts(self, tmp_path):
        orchestrator = FakeOrchestrator(
            str(tmp_path / "output"), skills_dir=tmp_path / "skills"
        )
        manager = JobManager(orchestrator=orchestrator, data_dir=tmp_path / "data")
        queue = manager.subscribe_events("placeholder")
        manager.unsubscribe_events("placeholder", queue)

        job = await manager.submit_upload(
            b"PK\x03\x04fake-apk", "app.apk", profile="uichat", skip_dynamic=True
        )
        events_queue = manager.subscribe_events(job.job_id)
        for _ in range(200):
            if job.stage in (PipelineStage.COMPLETE, PipelineStage.FAILED):
                break
            await asyncio.sleep(0.02)

        assert job.stage == PipelineStage.COMPLETE
        assert job.skill_id == "fake-app-android"
        result = manager.result(job.job_id)
        assert result["id"] == job.job_id
        assert result["status"] == "completed"
        assert result["output_kind"] == "skill"
        assert result["verified"] is False
        assert result["verification"]["verifiedDynamically"] is False
        assert result["verification"]["skillPath"] == job.skill_path

        log = manager.get_log(job.job_id)
        assert "stage=complete" in log

        archive = manager.artifact_zip(job.job_id)
        with zipfile.ZipFile(io.BytesIO(archive)) as zf:
            names = zf.namelist()
        assert "job.json" in names
        assert any(name.endswith("SKILL.md") for name in names)

        payloads = []
        while not events_queue.empty():
            payloads.append(events_queue.get_nowait())
        assert payloads
        assert payloads[-1]["event"] == "complete"

    @pytest.mark.asyncio
    async def test_fixture_job_reports_verified_and_dynamic_flags(self, tmp_path):
        orchestrator = FixtureOrchestrator(
            str(tmp_path / "output"),
            skills_dir=tmp_path / "skills",
            ui_prober_runner=_runner,
        )
        manager = JobManager(orchestrator=orchestrator, data_dir=tmp_path / "data")
        job = await manager.submit_upload(
            b"PK\x03\x04fake-apk", "app.apk", profile="uichat", skip_dynamic=False
        )
        for _ in range(200):
            if job.stage in (PipelineStage.COMPLETE, PipelineStage.FAILED):
                break
            await asyncio.sleep(0.02)
        assert job.stage == PipelineStage.COMPLETE
        result = manager.result(job.job_id)
        assert result["verified"] is True
        assert result["verification"]["verifiedDynamically"] is True

        archive = manager.artifact_zip(job.job_id)
        with zipfile.ZipFile(io.BytesIO(archive)) as zf:
            names = zf.namelist()
        assert "skills/chat-android/SKILL.md" in names
        assert "skills/chat-android/skill.json" in names

    @pytest.mark.asyncio
    async def test_artifact_keeps_job_skill_snapshot(self, tmp_path):
        orchestrator = FixtureOrchestrator(
            str(tmp_path / "output"),
            skills_dir=tmp_path / "skills",
            ui_prober_runner=_runner,
        )
        manager = JobManager(orchestrator=orchestrator, data_dir=tmp_path / "data")
        first = await orchestrator.run_pipeline(
            apk_path="fixture.apk", skip_dynamic=False, profile="uichat"
        )
        first_archive = manager.artifact_zip(first.job_id)
        with zipfile.ZipFile(io.BytesIO(first_archive)) as zf:
            first_md = zf.read("skills/chat-android/SKILL.md").decode("utf-8")
        assert "verified_dynamically: true" in first_md

        second = await orchestrator.run_pipeline(
            apk_path="fixture.apk", skip_dynamic=True, profile="uichat"
        )
        assert second.job_id != first.job_id
        shared_md = Path(second.skill_path).read_text(encoding="utf-8")
        assert "verified_dynamically: false" in shared_md

        first_archive_again = manager.artifact_zip(first.job_id)
        with zipfile.ZipFile(io.BytesIO(first_archive_again)) as zf:
            assert zf.read("skills/chat-android/SKILL.md").decode("utf-8") == first_md

    @pytest.mark.asyncio
    async def test_cancel_publishes_failed_event(self, tmp_path):
        class SlowOrchestrator(FakeOrchestrator):
            async def run_pipeline(self, *args, **kwargs):
                await asyncio.sleep(30)

        apk = tmp_path / "app.apk"
        apk.write_bytes(b"PK\x03\x04fake")
        manager = JobManager(
            orchestrator=SlowOrchestrator(str(tmp_path / "output")),
            data_dir=tmp_path / "data",
        )
        job = await manager.submit(apk_path=str(apk), profile="uichat")
        queue = manager.subscribe_events(job.job_id)
        assert await manager.cancel(job.job_id) is True
        payload = await asyncio.wait_for(queue.get(), timeout=2.0)
        assert payload["event"] == "failed"
        assert payload["error"] == "Cancelled by user"

    @pytest.mark.asyncio
    async def test_crash_publishes_failed_event(self, tmp_path):
        class CrashingOrchestrator(FakeOrchestrator):
            async def run_pipeline(self, *args, **kwargs):
                raise RuntimeError("boom")

        apk = tmp_path / "app.apk"
        apk.write_bytes(b"PK\x03\x04fake")
        manager = JobManager(
            orchestrator=CrashingOrchestrator(str(tmp_path / "output")),
            data_dir=tmp_path / "data",
        )
        job = await manager.submit(apk_path=str(apk), profile="uichat")
        queue = manager.subscribe_events(job.job_id)
        payload = await asyncio.wait_for(queue.get(), timeout=2.0)
        assert payload["event"] == "failed"
        assert payload["error"] == "boom"

    @pytest.mark.asyncio
    async def test_submit_upload_rejects_bad_extension(self, tmp_path):
        manager = JobManager(
            orchestrator=FakeOrchestrator(str(tmp_path / "output")),
            data_dir=tmp_path / "data",
        )
        with pytest.raises(JobError):
            await manager.submit_upload(b"hello", "notes.txt")
        with pytest.raises(JobError):
            await manager.submit_upload(b"", "app.apk")


class TestSkillRoutes:
    def _setup_registry(self, tmp_path):
        from apps.gateway.src import main as gateway_main

        write_skill(make_skill_spec(), tmp_path / "skills")
        gateway_main._skill_registry.skills_dir = tmp_path / "skills"
        gateway_main._skill_registry.reload()
        return gateway_main

    def test_skills_list_get_markdown_verify(self, gateway_client: TestClient, tmp_path):
        gateway_main = self._setup_registry(tmp_path)
        try:
            listing = gateway_client.get("/skills")
            assert listing.status_code == 200
            assert listing.json()[0]["skill_id"] == "example-chat-android"

            detail = gateway_client.get("/skills/example-chat-android")
            assert detail.status_code == 200
            assert detail.json()["frontmatter"]["package_name"] == "com.example.chat"

            markdown = gateway_client.get("/skills/example-chat-android/skill.md")
            assert markdown.status_code == 200
            assert markdown.headers["content-type"].startswith("text/markdown")
            assert "# block: selectors" in markdown.text

            verify = gateway_client.post(
                "/skills/example-chat-android/verify", json={"static_only": True}
            )
            assert verify.status_code == 200
            assert verify.json()["ok"] is True

            missing = gateway_client.get("/skills/nope")
            assert missing.status_code == 404
        finally:
            gateway_main._skill_registry.skills_dir = tmp_path / "empty"
            gateway_main._skill_registry.reload()

    def test_app_skill_md_resolves_package(self, gateway_client: TestClient, tmp_path):
        from apps.gateway.src import main as gateway_main
        from packages.core_schema.models.action_catalog import ActionCatalog

        self._setup_registry(tmp_path)
        catalog = ActionCatalog(
            app_id="chat-app",
            package_name="com.example.chat",
            version_name="2.4.1",
            version_code=7,
        )
        gateway_main._catalogs["chat-app"] = catalog
        try:
            response = gateway_client.get("/apps/chat-app/skill.md")
            assert response.status_code == 200
            assert "# block: selectors" in response.text
        finally:
            gateway_main._catalogs.clear()
            gateway_main._skill_registry.skills_dir = tmp_path / "empty"
            gateway_main._skill_registry.reload()

    def test_jobs_upload_result_log_artifact_events(
        self, gateway_client: TestClient, tmp_path
    ):
        from apps.gateway.src import main as gateway_main

        original_manager = gateway_main._job_manager
        gateway_main._job_manager = JobManager(
            orchestrator=FakeOrchestrator(
                str(tmp_path / "output"), skills_dir=tmp_path / "skills"
            ),
            data_dir=tmp_path / "data",
        )
        try:
            response = gateway_client.post(
                "/jobs/upload",
                files={"apk_file": ("app.apk", b"PK\x03\x04fake", "application/octet-stream")},
                data={"profile": "uichat", "skip_dynamic": "true"},
            )
            assert response.status_code == 200
            job_id = response.json()["job_id"]

            result = None
            for _ in range(200):
                result = gateway_client.get(f"/jobs/{job_id}/result").json()
                if result["status"] in ("completed", "failed"):
                    break
                import time

                time.sleep(0.02)
            assert result["status"] == "completed"
            assert result["output_kind"] == "skill"

            log = gateway_client.get(f"/jobs/{job_id}/log")
            assert log.status_code == 200
            assert "stage=complete" in log.text

            artifact = gateway_client.get(f"/jobs/{job_id}/artifact")
            assert artifact.status_code == 200
            assert artifact.headers["content-type"] == "application/zip"
            with zipfile.ZipFile(io.BytesIO(artifact.content)) as zf:
                assert "job.json" in zf.namelist()

            events = gateway_client.get(f"/jobs/{job_id}/events")
            assert events.status_code == 200
            assert "event: done" in events.text
        finally:
            gateway_main._job_manager = original_manager

    def test_verify_route_maps_device_errors_to_503(
        self, gateway_client: TestClient, tmp_path, monkeypatch
    ):
        from apps.analyzer.src.ui_device import DeviceError
        from apps.gateway.src import main as gateway_main

        self._setup_registry(tmp_path)

        class BrokenDevice:
            serial = "broken"

            def dump_hierarchy(self):
                raise DeviceError("device offline")

        monkeypatch.setattr(gateway_main, "create_device", lambda serial=None: BrokenDevice())
        try:
            response = gateway_client.post(
                "/skills/example-chat-android/verify", json={"static_only": False}
            )
            assert response.status_code == 503
        finally:
            gateway_main._skill_registry.skills_dir = tmp_path / "empty"
            gateway_main._skill_registry.reload()

    def test_jobs_upload_rejects_bad_extension(self, gateway_client: TestClient):
        response = gateway_client.post(
            "/jobs/upload",
            files={"apk_file": ("notes.txt", b"hello", "text/plain")},
        )
        assert response.status_code == 400

    def test_v1_models_and_chat(self, gateway_client: TestClient, tmp_path):
        from apps.gateway.src import main as gateway_main

        self._setup_registry(tmp_path)
        device = make_chat_device()
        gateway_main._device_pool.register_device(device)
        gateway_main._device_pool.set_default("fake")
        try:
            models = gateway_client.get("/v1/models")
            assert models.status_code == 200
            assert models.json()["data"][0]["id"] == "example-chat-android"

            state = gateway_client.get("/v1/apps/example-chat-android/state")
            assert state.status_code == 200
            assert state.json()["state"] == "IDLE_EMPTY"

            chat = gateway_client.post(
                "/v1/chat/completions",
                json={
                    "model": "example-chat-android",
                    "messages": [{"role": "user", "content": "Hello"}],
                },
            )
            assert chat.status_code == 200
            assert chat.json()["choices"][0]["message"]["content"] == (
                "1. First\n2. Second\n3. Third"
            )
        finally:
            gateway_main._device_pool.set_default(None)
            gateway_main._skill_registry.skills_dir = tmp_path / "empty"
            gateway_main._skill_registry.reload()
