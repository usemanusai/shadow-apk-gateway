"""Job Manager — Asynchronous APK analysis job queue for the gateway.

Accepts APK submissions (local path, download URL, or uploaded bytes), runs the
orchestrator pipeline in the background, tracks job state, streams stage
events, and persists job records so status survives gateway restarts.
"""

from __future__ import annotations

import asyncio
import io
import logging
import os
import time
import uuid
import zipfile
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx

from apps.gateway.src.orchestrator import (
    PIPELINE_PROFILES,
    Orchestrator,
    PipelineJob,
    PipelineStage,
)

logger = logging.getLogger("shadow-apk-gateway.jobs")

# Maximum APK download/upload size (512 MB) — protects against unbounded input.
MAX_APK_DOWNLOAD_BYTES = 512 * 1024 * 1024

# Allowed URL schemes for APK downloads.
ALLOWED_DOWNLOAD_SCHEMES = frozenset({"http", "https"})

# Allowed container extensions for path/upload submissions.
ALLOWED_CONTAINER_SUFFIXES = frozenset({".apk", ".apks", ".xapk", ".apkm"})


class JobError(Exception):
    """Raised when a job submission or lookup fails."""


class JobManager:
    """Manages background APK analysis jobs.

    Wraps an :class:`Orchestrator` and exposes async submit/get/list/cancel
    operations plus event streaming, logs, and artifact packaging for the
    FastAPI ``/jobs`` endpoints.
    """

    def __init__(
        self,
        orchestrator: Orchestrator | None = None,
        data_dir: str | Path | None = None,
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
        self._events: dict[str, list[asyncio.Queue]] = {}
        self._logs: dict[str, list[str]] = {}
        self.orchestrator.add_job_callback(self._on_job_event)

    async def submit(
        self,
        apk_path: str | None = None,
        apk_url: str | None = None,
        skip_dynamic: bool = False,
        skip_review: bool = False,
        webhook_url: str | None = None,
        reference_har: str | None = None,
        profile: str = "api",
        device_serial: str | None = None,
        vision_model: str | None = None,
    ) -> PipelineJob:
        """Validate and enqueue an APK analysis job.

        Exactly one of ``apk_path`` or ``apk_url`` must be provided.
        """
        if profile not in PIPELINE_PROFILES:
            raise JobError(f"Unsupported profile: {profile}")
        if bool(apk_path) == bool(apk_url):
            raise JobError("Provide exactly one of apk_path or apk_url")

        if apk_path:
            resolved_path = Path(apk_path)
            if not resolved_path.exists():
                raise JobError(f"APK file not found: {apk_path}")
            if resolved_path.is_dir():
                if not any(resolved_path.glob("*.apk")):
                    raise JobError(f"No APK files found in directory: {apk_path}")
            elif resolved_path.suffix.lower() not in ALLOWED_CONTAINER_SUFFIXES:
                raise JobError(f"Unsupported APK container: {apk_path}")
        else:
            resolved_path = await self._download_apk(apk_url or "")

        job = PipelineJob(
            apk_path=str(resolved_path),
            webhook_url=webhook_url,
            profile=profile,
            skip_dynamic=skip_dynamic,
            device_serial=device_serial,
        )
        job.output_dir = str(self.orchestrator.output_base_dir / job.job_id)
        self.orchestrator.jobs[job.job_id] = job
        self.orchestrator._persist_job(job)

        task = asyncio.create_task(
            self._run_job(
                job,
                skip_dynamic,
                skip_review,
                reference_har,
                profile,
                device_serial,
                vision_model,
            )
        )
        self._tasks[job.job_id] = task
        task.add_done_callback(lambda _t, jid=job.job_id: self._tasks.pop(jid, None))
        return job

    async def submit_upload(
        self,
        file_bytes: bytes,
        filename: str,
        *,
        profile: str = "api",
        skip_dynamic: bool = False,
        skip_review: bool = False,
        webhook_url: str | None = None,
        device_serial: str | None = None,
        vision_model: str | None = None,
    ) -> PipelineJob:
        """Persist uploaded bytes and enqueue a job for the uploaded container."""
        if profile not in PIPELINE_PROFILES:
            raise JobError(f"Unsupported profile: {profile}")
        suffix = Path(filename or "").suffix.lower()
        if suffix not in ALLOWED_CONTAINER_SUFFIXES:
            raise JobError(
                f"Unsupported upload extension '{suffix or '(none)'}'. "
                f"Allowed: {', '.join(sorted(ALLOWED_CONTAINER_SUFFIXES))}"
            )
        if not file_bytes:
            raise JobError("Uploaded file is empty")
        if len(file_bytes) > MAX_APK_DOWNLOAD_BYTES:
            raise JobError("Uploaded file exceeds maximum allowed size")

        self.downloads_dir.mkdir(parents=True, exist_ok=True)
        target = self.downloads_dir / f"{uuid.uuid4()}{suffix}"
        target.write_bytes(file_bytes)
        return await self.submit(
            apk_path=str(target),
            skip_dynamic=skip_dynamic,
            skip_review=skip_review,
            webhook_url=webhook_url,
            profile=profile,
            device_serial=device_serial,
            vision_model=vision_model,
        )

    async def _run_job(
        self,
        job: PipelineJob,
        skip_dynamic: bool,
        skip_review: bool,
        reference_har: str | None,
        profile: str,
        device_serial: str | None,
        vision_model: str | None,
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
                    profile=profile,
                    device_serial=device_serial,
                    vision_model=vision_model,
                )
            except Exception as exc:
                logger.exception("Job %s crashed: %s", job.job_id, exc)
                job.stage = PipelineStage.FAILED
                job.error = str(exc)
                self.orchestrator._persist_job(job)
                await self._on_job_event(job, "failed")

    async def _on_job_event(self, job: PipelineJob, event: str) -> None:
        """Record a job transition for SSE subscribers and the job log."""
        payload = {
            "event": event,
            "job_id": job.job_id,
            "stage": job.stage.value,
            "progress": job.progress,
            "error": job.error,
            "skill_id": job.skill_id,
            "skill_path": job.skill_path,
            "needs_human": job.needs_human,
            "warnings": list(job.warnings),
            "timestamp": time.time(),
        }
        line = (
            f"[{time.strftime('%H:%M:%S')}] {event} stage={job.stage.value} "
            f"progress={job.progress:.2f}"
        )
        if job.error:
            line += f" error={job.error}"
        if job.skill_id:
            line += f" skill_id={job.skill_id}"
        self._logs.setdefault(job.job_id, []).append(line)
        if job.output_dir:
            try:
                log_path = Path(job.output_dir) / "job.log"
                log_path.parent.mkdir(parents=True, exist_ok=True)
                with log_path.open("a", encoding="utf-8") as handle:
                    handle.write(line + "\n")
            except OSError:
                pass
        for queue in list(self._events.get(job.job_id, [])):
            queue.put_nowait(payload)

    def subscribe_events(self, job_id: str) -> asyncio.Queue:
        """Create and register an event queue for *job_id*."""
        queue: asyncio.Queue = asyncio.Queue()
        self._events.setdefault(job_id, []).append(queue)
        return queue

    def unsubscribe_events(self, job_id: str, queue: asyncio.Queue) -> None:
        """Remove a previously registered event queue."""
        queues = self._events.get(job_id)
        if not queues:
            return
        if queue in queues:
            queues.remove(queue)
        if not queues:
            self._events.pop(job_id, None)

    def get_log(self, job_id: str) -> str:
        """Return the captured log for *job_id*."""
        lines = self._logs.get(job_id)
        if lines:
            return "\n".join(lines)
        job = self.get(job_id)
        if job is not None and job.output_dir:
            log_path = Path(job.output_dir) / "job.log"
            if log_path.is_file():
                try:
                    return log_path.read_text(encoding="utf-8")
                except OSError:
                    return ""
        return ""

    def result(self, job_id: str) -> dict[str, Any]:
        """Return a browser-compatible job result payload."""
        job = self.get(job_id)
        if job is None:
            raise JobError(f"Job {job_id} not found")
        base = job.to_dict()
        if job.stage == PipelineStage.COMPLETE:
            status = "completed"
        elif job.stage == PipelineStage.FAILED:
            status = "failed"
        elif job.stage == PipelineStage.QUEUED:
            status = "queued"
        else:
            status = "processing"
        output_kind = None
        output_name = None
        if job.skill_path:
            output_kind = "skill"
            output_name = Path(job.skill_path).parent.name
        elif job.catalog_path:
            output_kind = "catalog"
            output_name = Path(job.catalog_path).name
        verified = bool(job.skill_verified) if job.skill_path else bool(job.openapi_path)
        verification = {
            "skillPath": job.skill_path,
            "catalogPath": job.catalog_path,
            "openapiPath": job.openapi_path,
            "verifiedDynamically": bool(job.verified_dynamically),
        }
        return {
            **base,
            "id": job.job_id,
            "status": status,
            "progress": int(round(job.progress * 100)),
            "output_kind": output_kind,
            "output_name": output_name,
            "verified": verified,
            "error_code": "pipeline_failed" if status == "failed" else None,
            "error_message": job.error,
            "warnings": list(job.warnings),
            "verification": verification,
        }

    def artifact_file(self, job_id: str, relative_path: str) -> Path:
        """Resolve one artifact file inside the job output directory."""
        job = self.get(job_id)
        if job is None:
            raise JobError(f"Job {job_id} not found")
        output_dir = Path(job.output_dir) if job.output_dir else None
        if output_dir is None or not output_dir.is_dir():
            raise JobError(f"No artifacts available for job {job_id}")
        root = output_dir.resolve()
        candidate = (root / relative_path).resolve()
        if candidate != root and root not in candidate.parents:
            raise JobError("Artifact path escapes the job output directory")
        if not candidate.is_file():
            raise JobError(f"Artifact not found: {relative_path}")
        return candidate

    def artifact_zip(self, job_id: str) -> bytes:
        """Return a ZIP archive of the job's output directory."""
        job = self.get(job_id)
        if job is None:
            raise JobError(f"Job {job_id} not found")
        output_dir = Path(job.output_dir) if job.output_dir else None
        if output_dir is None or not output_dir.is_dir():
            raise JobError(f"No artifacts available for job {job_id}")
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
            for file_path in sorted(output_dir.rglob("*")):
                if file_path.is_file():
                    archive.write(file_path, file_path.relative_to(output_dir).as_posix())
            has_snapshot = any(output_dir.glob("skills/*/SKILL.md"))
            if job.skill_path and not has_snapshot:
                skill_file = Path(job.skill_path)
                if skill_file.is_file():
                    skill_id = job.skill_id or skill_file.parent.name
                    archive.write(skill_file, f"skills/{skill_id}/SKILL.md")
                    skill_json = skill_file.parent / "skill.json"
                    if skill_json.is_file():
                        archive.write(skill_json, f"skills/{skill_id}/skill.json")
        return buffer.getvalue()

    async def _download_apk(self, apk_url: str) -> Path:
        """Download an APK from an HTTP(S) URL into the downloads directory."""
        parsed = urlparse(apk_url)
        if parsed.scheme not in ALLOWED_DOWNLOAD_SCHEMES or not parsed.netloc:
            raise JobError(f"Unsupported APK URL: {apk_url}")

        self.downloads_dir.mkdir(parents=True, exist_ok=True)
        suffix = Path(parsed.path).suffix.lower()
        if suffix not in ALLOWED_CONTAINER_SUFFIXES:
            suffix = ".apk"
        target = self.downloads_dir / f"{uuid.uuid4()}{suffix}"

        try:
            async with (
                httpx.AsyncClient(timeout=120.0, follow_redirects=True) as client,
                client.stream("GET", apk_url) as response,
            ):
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

    def get(self, job_id: str) -> PipelineJob | None:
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
            await self._on_job_event(job, "failed")
        return True

    async def shutdown(self) -> None:
        """Cancel all in-flight jobs (called on gateway shutdown)."""
        tasks = [t for t in self._tasks.values() if not t.done()]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._tasks.clear()
