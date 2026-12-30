"""Job Manager — Asynchronous APK analysis job queue for the gateway.

Accepts APK submissions (local path or download URL), runs the orchestrator
pipeline in the background, tracks job state, and persists job records so
status survives gateway restarts.
"""

from __future__ import annotations

import asyncio
import logging
import os
import uuid
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urlparse

import httpx

from apps.gateway.src.orchestrator import Orchestrator, PipelineJob, PipelineStage

logger = logging.getLogger("shadow-apk-gateway.jobs")

# Maximum APK download size (512 MB) — protects against unbounded downloads.
MAX_APK_DOWNLOAD_BYTES = 512 * 1024 * 1024

# Allowed URL schemes for APK downloads.
ALLOWED_DOWNLOAD_SCHEMES = frozenset({"http", "https"})


class JobError(Exception):
    """Raised when a job submission or lookup fails."""


class JobManager:
    """Manages background APK analysis jobs.

    Wraps an :class:`Orchestrator` and exposes async submit/get/list/cancel
    operations suitable for the FastAPI ``/jobs`` endpoints.
    """

    def __init__(
        self,
        orchestrator: Optional[Orchestrator] = None,
        data_dir: Optional[str | Path] = None,
        max_concurrent_jobs: int = 2,
    ):
        resolved_data_dir = data_dir or os.environ.get("GATEWAY_DATA_DIR", "./data")
        self.data_dir = Path(resolved_data_dir)
        self.downloads_dir = self.data_dir / "downloads"
        self.orchestrator = orchestrator or Orchestrator(
            output_base_dir=str(self.data_dir / "output")
        )
        self.orchestrator.load_jobs()
        self.max_concurrent_jobs = max_concurrent_jobs
        self._tasks: dict[str, asyncio.Task] = {}
        self._semaphore = asyncio.Semaphore(max_concurrent_jobs)

    async def submit(
        self,
        apk_path: Optional[str] = None,
        apk_url: Optional[str] = None,
        skip_dynamic: bool = False,
        skip_review: bool = False,
        webhook_url: Optional[str] = None,
        reference_har: Optional[str] = None,
    ) -> PipelineJob:
        """Validate and enqueue an APK analysis job.

        Exactly one of ``apk_path`` or ``apk_url`` must be provided.
        """
        if bool(apk_path) == bool(apk_url):
            raise JobError("Provide exactly one of apk_path or apk_url")

        if apk_path:
            resolved_path = Path(apk_path)
            if not resolved_path.is_file():
                raise JobError(f"APK file not found: {apk_path}")
            if resolved_path.suffix.lower() != ".apk":
                raise JobError(f"File does not have .apk extension: {apk_path}")
        else:
            resolved_path = await self._download_apk(apk_url or "")

        job = PipelineJob(
            apk_path=str(resolved_path),
            webhook_url=webhook_url,
        )
        job.output_dir = str(self.orchestrator.output_base_dir / job.job_id)
        self.orchestrator.jobs[job.job_id] = job
        self.orchestrator._persist_job(job)

        task = asyncio.create_task(
            self._run_job(job, skip_dynamic, skip_review, reference_har)
        )
        self._tasks[job.job_id] = task
        task.add_done_callback(lambda _t, jid=job.job_id: self._tasks.pop(jid, None))
        return job

    async def _run_job(
        self,
        job: PipelineJob,
        skip_dynamic: bool,
        skip_review: bool,
        reference_har: Optional[str],
    ) -> None:
        """Execute the pipeline for a queued job under the concurrency limit."""
        async with self._semaphore:
            try:
                await self.orchestrator.run_pipeline(
                    apk_path=job.apk_path,
                    skip_dynamic=skip_dynamic,
                    skip_review=skip_review,
                    webhook_url=job.webhook_url,
                    reference_har=reference_har,
                    job=job,
                )
            except Exception as exc:
                logger.exception("Job %s crashed: %s", job.job_id, exc)
                job.stage = PipelineStage.FAILED
                job.error = str(exc)
                self.orchestrator._persist_job(job)

    async def _download_apk(self, apk_url: str) -> Path:
        """Download an APK from an HTTP(S) URL into the downloads directory."""
        parsed = urlparse(apk_url)
        if parsed.scheme not in ALLOWED_DOWNLOAD_SCHEMES or not parsed.netloc:
            raise JobError(f"Unsupported APK URL: {apk_url}")

        self.downloads_dir.mkdir(parents=True, exist_ok=True)
        target = self.downloads_dir / f"{uuid.uuid4()}.apk"

        try:
            async with httpx.AsyncClient(timeout=120.0, follow_redirects=True) as client:
                async with client.stream("GET", apk_url) as response:
                    if response.status_code != 200:
                        raise JobError(
                            f"APK download failed with status {response.status_code}"
                        )
                    total = 0
                    with open(target, "wb") as f:
                        async for chunk in response.aiter_bytes():
                            total += len(chunk)
                            if total > MAX_APK_DOWNLOAD_BYTES:
                                raise JobError("APK download exceeds maximum allowed size")
                            f.write(chunk)
        except JobError:
            target.unlink(missing_ok=True)
            raise
        except Exception as exc:
            target.unlink(missing_ok=True)
            raise JobError(f"APK download failed: {exc}") from exc

        return target

    def get(self, job_id: str) -> Optional[PipelineJob]:
        """Return a job by ID, or None if unknown."""
        return self.orchestrator.get_job(job_id)

    def list_jobs(self) -> list[dict[str, Any]]:
        """Return all jobs as serializable dicts."""
        return self.orchestrator.list_jobs()

    async def cancel(self, job_id: str) -> bool:
        """Cancel a running job. Returns True if a task was cancelled."""
        task = self._tasks.get(job_id)
        if task is None or task.done():
            return False
        task.cancel()
        job = self.orchestrator.get_job(job_id)
        if job is not None:
            job.stage = PipelineStage.FAILED
            job.error = "Cancelled by user"
            self.orchestrator._persist_job(job)
        return True

    async def shutdown(self) -> None:
        """Cancel all in-flight jobs (called on gateway shutdown)."""
        tasks = [t for t in self._tasks.values() if not t.done()]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._tasks.clear()
