"""Tests for the Job Manager and /jobs gateway endpoints."""

import asyncio
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from apps.gateway.src.jobs import JobError, JobManager
from apps.gateway.src.orchestrator import Orchestrator, PipelineJob, PipelineStage


class FakeOrchestrator(Orchestrator):
    """Orchestrator that skips APK ingestion and produces a synthetic catalog."""

    def __init__(self, output_base_dir: str, **kwargs):
        super().__init__(output_base_dir=output_base_dir, **kwargs)
        self.ran: list[str] = []

    async def _ingest(self, job: PipelineJob) -> dict:
        self.ran.append("ingest")
        return {
            "package_name": "com.fake.app",
            "version_name": "1.0.0",
            "version_code": 1,
        }

    async def _static_analysis(self, job: PipelineJob, manifest: dict) -> list[dict]:
        self.ran.append("static")
        return []

    async def _dynamic_analysis(self, job: PipelineJob, manifest: dict) -> list[dict]:
        self.ran.append("dynamic")
        return []


def _make_apk(tmp_path: Path) -> Path:
    apk = tmp_path / "sample.apk"
    apk.write_bytes(b"PK\x03\x04fake-apk")
    return apk


class TestJobManager:
    """Test JobManager submission, execution, and persistence."""

    @pytest.mark.asyncio
    async def test_submit_requires_exactly_one_source(self, tmp_path):
        manager = JobManager(
            orchestrator=FakeOrchestrator(str(tmp_path / "output")),
            data_dir=tmp_path / "data",
        )
        with pytest.raises(JobError):
            await manager.submit()
        with pytest.raises(JobError):
            await manager.submit(apk_path="a.apk", apk_url="https://example.com/a.apk")

    @pytest.mark.asyncio
    async def test_submit_missing_file_rejected(self, tmp_path):
        manager = JobManager(
            orchestrator=FakeOrchestrator(str(tmp_path / "output")),
            data_dir=tmp_path / "data",
        )
        with pytest.raises(JobError):
            await manager.submit(apk_path=str(tmp_path / "missing.apk"))

    @pytest.mark.asyncio
    async def test_submit_non_apk_extension_rejected(self, tmp_path):
        manager = JobManager(
            orchestrator=FakeOrchestrator(str(tmp_path / "output")),
            data_dir=tmp_path / "data",
        )
        not_apk = tmp_path / "file.txt"
        not_apk.write_text("hello")
        with pytest.raises(JobError):
            await manager.submit(apk_path=str(not_apk))

    @pytest.mark.asyncio
    async def test_submit_runs_pipeline_to_completion(self, tmp_path):
        orchestrator = FakeOrchestrator(str(tmp_path / "output"))
        manager = JobManager(orchestrator=orchestrator, data_dir=tmp_path / "data")
        apk = _make_apk(tmp_path)

        job = await manager.submit(apk_path=str(apk), skip_dynamic=True)
        # Wait for the background task to finish
        for _ in range(100):
            if job.stage in (PipelineStage.COMPLETE, PipelineStage.FAILED):
                break
            await asyncio.sleep(0.05)

        assert job.stage == PipelineStage.COMPLETE
        assert job.package_name == "com.fake.app"
        assert "ingest" in orchestrator.ran
        assert "static" in orchestrator.ran
        assert "dynamic" not in orchestrator.ran
        assert job.catalog_path is not None
        assert Path(job.catalog_path).exists()
        assert job.openapi_path is not None
        assert Path(job.openapi_path).exists()

    @pytest.mark.asyncio
    async def test_job_persisted_and_reloaded(self, tmp_path):
        output_dir = tmp_path / "output"
        orchestrator = FakeOrchestrator(str(output_dir))
        manager = JobManager(orchestrator=orchestrator, data_dir=tmp_path / "data")
        apk = _make_apk(tmp_path)
        job = await manager.submit(apk_path=str(apk), skip_dynamic=True)

        for _ in range(100):
            if job.stage in (PipelineStage.COMPLETE, PipelineStage.FAILED):
                break
            await asyncio.sleep(0.05)

        # A fresh orchestrator pointed at the same output dir restores the job
        restored = Orchestrator(output_base_dir=str(output_dir))
        loaded = restored.load_jobs()
        assert loaded >= 1
        assert restored.get_job(job.job_id) is not None
        assert restored.get_job(job.job_id).package_name == "com.fake.app"

    @pytest.mark.asyncio
    async def test_cancel_unknown_job_returns_false(self, tmp_path):
        manager = JobManager(
            orchestrator=FakeOrchestrator(str(tmp_path / "output")),
            data_dir=tmp_path / "data",
        )
        assert await manager.cancel("does-not-exist") is False


class TestJobsEndpoints:
    """Test the /jobs REST endpoints."""

    def test_submit_job_validation_error(self, gateway_client: TestClient):
        res = gateway_client.post("/jobs", json={})
        assert res.status_code == 400

    def test_get_unknown_job_404(self, gateway_client: TestClient):
        res = gateway_client.get("/jobs/unknown-job-id")
        assert res.status_code == 404

    def test_list_jobs(self, gateway_client: TestClient):
        res = gateway_client.get("/jobs")
        assert res.status_code == 200
        assert isinstance(res.json(), list)

    def test_submit_and_fetch_job(self, gateway_client: TestClient, tmp_path):
        from apps.gateway.src import main as gateway_main

        apk = _make_apk(tmp_path)
        original_manager = gateway_main._job_manager
        gateway_main._job_manager = JobManager(
            orchestrator=FakeOrchestrator(str(tmp_path / "output")),
            data_dir=tmp_path / "data",
        )
        try:
            res = gateway_client.post(
                "/jobs",
                json={"apk_path": str(apk), "skip_dynamic": True},
            )
            assert res.status_code == 200
            job_id = res.json()["job_id"]

            status_res = gateway_client.get(f"/jobs/{job_id}")
            assert status_res.status_code == 200
            assert status_res.json()["job_id"] == job_id
        finally:
            gateway_main._job_manager = original_manager
