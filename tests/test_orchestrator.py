"""Tests for the Orchestrator pipeline (static path, webhooks, persistence)."""

import json
from pathlib import Path

import pytest

from apps.extractor.src.ingest import ingest_from_decompiled
from apps.gateway.src.orchestrator import Orchestrator, PipelineJob, PipelineStage

FIXTURE_DIR = Path(__file__).parent / "fixtures" / "apk" / "synthetic_apk"


class FixtureOrchestrator(Orchestrator):
    """Orchestrator that ingests the pre-decompiled fixture instead of running apktool."""

    async def _ingest(self, job: PipelineJob) -> dict:
        manifest = ingest_from_decompiled(str(FIXTURE_DIR))
        manifest_path = Path(job.output_dir) / "manifest.json"
        manifest_path.write_text(
            json.dumps(manifest.model_dump(mode="json"), indent=2), encoding="utf-8"
        )
        return manifest.model_dump(mode="json")


class TestStaticAnalysisStage:
    """Test that the static analysis stage accepts the IngestManifest object."""

    @pytest.mark.asyncio
    async def test_static_analysis_runs_parsers(self, tmp_path):
        orchestrator = FixtureOrchestrator(str(tmp_path / "output"))
        job = PipelineJob(apk_path="fixture.apk")
        job.output_dir = str(tmp_path / "output" / job.job_id)
        Path(job.output_dir).mkdir(parents=True, exist_ok=True)

        manifest = await orchestrator._ingest(job)
        findings = await orchestrator._static_analysis(job, manifest)

        assert len(findings) > 0
        assert (Path(job.output_dir) / "static_findings.json").exists()


class TestFullPipeline:
    """Test the end-to-end static pipeline."""

    @pytest.mark.asyncio
    async def test_pipeline_completes_and_registers_catalog(self, tmp_path):
        registered = []
        orchestrator = FixtureOrchestrator(
            str(tmp_path / "output"),
            on_catalog_ready=registered.append,
        )

        job = await orchestrator.run_pipeline(
            apk_path="fixture.apk",
            skip_dynamic=True,
            skip_review=False,
        )

        assert job.stage == PipelineStage.COMPLETE
        assert job.error is None
        assert job.package_name == "com.shadow.test"
        assert job.actions_discovered >= 3
        assert job.catalog_path and Path(job.catalog_path).exists()
        assert job.openapi_path and Path(job.openapi_path).exists()
        assert len(registered) == 1
        assert registered[0].package_name == "com.shadow.test"

    @pytest.mark.asyncio
    async def test_auto_approve_persists_high_confidence_actions(self, tmp_path):
        orchestrator = FixtureOrchestrator(str(tmp_path / "output"))
        job = PipelineJob(apk_path="fixture.apk")
        job.output_dir = str(tmp_path / "output" / job.job_id)
        Path(job.output_dir).mkdir(parents=True, exist_ok=True)
        job.catalog_path = str(Path(job.output_dir) / "catalog.json")

        catalog = {
            "actions": [
                {"action_id": "high", "confidence_score": 0.9, "approved": False},
                {"action_id": "medium", "confidence_score": 0.5, "approved": False},
                {"action_id": "already", "confidence_score": 0.8, "approved": True, "approved_by": "human"},
            ]
        }
        Path(job.catalog_path).write_text(json.dumps(catalog), encoding="utf-8")

        await orchestrator._auto_approve(job, catalog)

        persisted = json.loads(Path(job.catalog_path).read_text(encoding="utf-8"))
        by_id = {a["action_id"]: a for a in persisted["actions"]}
        assert by_id["high"]["approved"] is True
        assert by_id["high"]["approved_by"] == "auto-approve"
        assert by_id["medium"]["approved"] is False
        assert by_id["already"]["approved_by"] == "human"

    @pytest.mark.asyncio
    async def test_openapi_spec_respects_confidence_threshold(self, tmp_path):
        orchestrator = FixtureOrchestrator(str(tmp_path / "output"))
        job = await orchestrator.run_pipeline(
            apk_path="fixture.apk", skip_dynamic=True, skip_review=False
        )
        spec = json.loads(Path(job.openapi_path).read_text(encoding="utf-8"))
        assert spec["openapi"] == "3.1.0"
        # Only approved actions with confidence >= 0.40 are exported
        for path_item in spec["paths"].values():
            post = path_item.get("post")
            if post and "x-confidence" in post:
                assert post["x-confidence"] >= 0.40

    @pytest.mark.asyncio
    async def test_webhook_notified_on_completion(self, tmp_path):
        orchestrator = FixtureOrchestrator(str(tmp_path / "output"))
        events: list[tuple[str, str]] = []

        async def fake_post_webhook(url, job, event):
            events.append((url, event))

        orchestrator._post_webhook = fake_post_webhook  # type: ignore[method-assign]

        job = await orchestrator.run_pipeline(
            apk_path="fixture.apk",
            skip_dynamic=True,
            skip_review=True,
            webhook_url="https://hooks.example.com/job",
        )
        assert job.stage == PipelineStage.COMPLETE
        assert ("https://hooks.example.com/job", "complete") in events
        assert any(event == "stage" for _, event in events)

    @pytest.mark.asyncio
    async def test_job_persisted_to_disk(self, tmp_path):
        orchestrator = FixtureOrchestrator(str(tmp_path / "output"))
        job = await orchestrator.run_pipeline(
            apk_path="fixture.apk", skip_dynamic=True, skip_review=True
        )
        job_file = Path(job.output_dir) / "job.json"
        assert job_file.exists()
        data = json.loads(job_file.read_text(encoding="utf-8"))
        assert data["job_id"] == job.job_id
        assert data["stage"] == "complete"

    @pytest.mark.asyncio
    async def test_dynamic_runner_injection(self, tmp_path):
        async def dynamic_runner(job, manifest):
            return []

        orchestrator = FixtureOrchestrator(
            str(tmp_path / "output"), dynamic_runner=dynamic_runner
        )
        job = await orchestrator.run_pipeline(
            apk_path="fixture.apk", skip_dynamic=False, skip_review=True
        )
        assert job.stage == PipelineStage.COMPLETE

    @pytest.mark.asyncio
    async def test_pipeline_failure_marks_job_failed(self, tmp_path):
        class FailingOrchestrator(FixtureOrchestrator):
            async def _ingest(self, job):
                raise RuntimeError("boom")

        orchestrator = FailingOrchestrator(str(tmp_path / "output"))
        job = await orchestrator.run_pipeline(apk_path="fixture.apk", skip_dynamic=True)
        assert job.stage == PipelineStage.FAILED
        assert "boom" in (job.error or "")


class TestJobReload:
    """Test load_jobs restores persisted jobs."""

    @pytest.mark.asyncio
    async def test_load_jobs(self, tmp_path):
        output_dir = tmp_path / "output"
        orchestrator = FixtureOrchestrator(str(output_dir))
        job = await orchestrator.run_pipeline(
            apk_path="fixture.apk", skip_dynamic=True, skip_review=True
        )

        fresh = Orchestrator(output_base_dir=str(output_dir))
        assert fresh.load_jobs() == 1
        restored = fresh.get_job(job.job_id)
        assert restored is not None
        assert restored.package_name == "com.shadow.test"
        assert restored.stage == PipelineStage.COMPLETE
