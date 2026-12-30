"""Orchestrator — End-to-end pipeline automation.

Orchestrates the complete APK analysis pipeline:
1. Ingest APK → IngestManifest
2. Static analysis → RawStaticFindings
3. Dynamic analysis → TraceRecords (optional, requires emulator + Frida)
4. Merge → ActionCatalog
5. Generate OpenAPI spec
6. Review / auto-approve
7. Optional replay regression against a reference HAR
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
import time
import uuid
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional

import httpx

logger = logging.getLogger("shadow-apk-gateway.orchestrator")

# Minimum confidence for an action to be exported to OpenAPI by default.
DEFAULT_EXPORT_MIN_CONFIDENCE = 0.40

# Auto-approval threshold for the review-bypass stage.
AUTO_APPROVE_CONFIDENCE = 0.75


class PipelineStage(str, Enum):
    """Pipeline execution stages."""

    QUEUED = "queued"
    INGESTING = "ingesting"
    STATIC_ANALYSIS = "static_analysis"
    DYNAMIC_ANALYSIS = "dynamic_analysis"
    MERGING = "merging"
    GENERATING = "generating"
    REVIEWING = "reviewing"
    REPLAYING = "replaying"
    COMPLETE = "complete"
    FAILED = "failed"


@dataclass
class PipelineJob:
    """Represents a single APK analysis pipeline job."""

    job_id: str = field(default_factory=lambda: str(uuid.uuid4()))
    apk_path: str = ""
    package_name: str = ""
    app_id: str = ""
    stage: PipelineStage = PipelineStage.QUEUED
    progress: float = 0.0
    started_at: Optional[float] = None
    completed_at: Optional[float] = None
    error: Optional[str] = None
    output_dir: str = ""
    catalog_path: Optional[str] = None
    openapi_path: Optional[str] = None
    har_path: Optional[str] = None
    replay_report_path: Optional[str] = None
    webhook_url: Optional[str] = None
    actions_discovered: int = 0

    @property
    def elapsed_seconds(self) -> float:
        if not self.started_at:
            return 0
        end = self.completed_at or time.time()
        return end - self.started_at

    def to_dict(self) -> dict:
        return {
            "job_id": self.job_id,
            "apk_path": self.apk_path,
            "package_name": self.package_name,
            "app_id": self.app_id,
            "stage": self.stage.value,
            "progress": self.progress,
            "elapsed_seconds": round(self.elapsed_seconds, 1),
            "error": self.error,
            "catalog_path": self.catalog_path,
            "openapi_path": self.openapi_path,
            "har_path": self.har_path,
            "replay_report_path": self.replay_report_path,
            "actions_discovered": self.actions_discovered,
        }

    @classmethod
    def from_dict(cls, data: dict) -> "PipelineJob":
        """Reconstruct a PipelineJob from its persisted JSON representation."""
        stage_value = data.get("stage", PipelineStage.QUEUED.value)
        try:
            stage = PipelineStage(stage_value)
        except ValueError:
            stage = PipelineStage.FAILED
        return cls(
            job_id=str(data.get("job_id", uuid.uuid4())),
            apk_path=str(data.get("apk_path", "")),
            package_name=str(data.get("package_name", "")),
            app_id=str(data.get("app_id", "")),
            stage=stage,
            progress=float(data.get("progress", 0.0)),
            started_at=data.get("started_at"),
            completed_at=data.get("completed_at"),
            error=data.get("error"),
            output_dir=str(data.get("output_dir", "")),
            catalog_path=data.get("catalog_path"),
            openapi_path=data.get("openapi_path"),
            har_path=data.get("har_path"),
            replay_report_path=data.get("replay_report_path"),
            webhook_url=data.get("webhook_url"),
            actions_discovered=int(data.get("actions_discovered", 0)),
        )


# Callback invoked when a catalog becomes available (used by the gateway to
# register the catalog in its in-memory store).
CatalogCallback = Callable[[Any], None]

# Callback invoked on every job state transition (used for webhooks / tests).
JobCallback = Callable[[PipelineJob, str], Awaitable[None]]


class Orchestrator:
    """Full pipeline orchestrator.

    Runs stages sequentially with configurable skip flags.
    Produces ActionCatalog + OpenAPI spec + HAR files as outputs.
    """

    def __init__(
        self,
        output_base_dir: str = "./output",
        on_catalog_ready: Optional[CatalogCallback] = None,
        webhook_url: Optional[str] = None,
        dynamic_runner: Optional[Callable[[PipelineJob, dict], Awaitable[list[dict]]]] = None,
    ):
        self.output_base_dir = Path(output_base_dir)
        self.jobs: dict[str, PipelineJob] = {}
        self.on_catalog_ready = on_catalog_ready
        self.webhook_url = webhook_url or os.environ.get("GATEWAY_WEBHOOK_URL", "")
        self._dynamic_runner = dynamic_runner
        self._job_callbacks: list[JobCallback] = []

    # ------------------------------------------------------------------
    # Job persistence
    # ------------------------------------------------------------------

    def _persist_job(self, job: PipelineJob) -> None:
        """Persist job state to ``<output_dir>/job.json``."""
        if not job.output_dir:
            return
        try:
            output_dir = Path(job.output_dir)
            output_dir.mkdir(parents=True, exist_ok=True)
            payload = job.to_dict()
            payload["started_at"] = job.started_at
            payload["completed_at"] = job.completed_at
            payload["output_dir"] = job.output_dir
            payload["webhook_url"] = job.webhook_url
            (output_dir / "job.json").write_text(json.dumps(payload, indent=2), encoding="utf-8")
        except OSError as exc:
            logger.warning("Could not persist job %s: %s", job.job_id, exc)

    def load_jobs(self) -> int:
        """Restore persisted jobs from the output directory.

        Returns the number of jobs loaded.
        """
        loaded = 0
        if not self.output_base_dir.is_dir():
            return 0
        for job_file in sorted(self.output_base_dir.glob("*/job.json")):
            try:
                data = json.loads(job_file.read_text(encoding="utf-8"))
                job = PipelineJob.from_dict(data)
                self.jobs[job.job_id] = job
                loaded += 1
            except (OSError, json.JSONDecodeError, ValueError) as exc:
                logger.warning("Skipping malformed job file %s: %s", job_file, exc)
        return loaded

    # ------------------------------------------------------------------
    # Notifications
    # ------------------------------------------------------------------

    def add_job_callback(self, callback: JobCallback) -> None:
        """Register an async callback invoked on every job transition."""
        self._job_callbacks.append(callback)

    async def _emit(self, job: PipelineJob, event: str) -> None:
        """Persist the job and notify callbacks + webhook for a transition."""
        self._persist_job(job)

        for callback in self._job_callbacks:
            try:
                await callback(job, event)
            except Exception as exc:
                logger.warning("Job callback failed for %s: %s", job.job_id, exc)

        webhook_url = job.webhook_url or self.webhook_url
        if webhook_url and event in ("stage", "complete", "failed"):
            await self._post_webhook(webhook_url, job, event)

    async def _post_webhook(self, webhook_url: str, job: PipelineJob, event: str) -> None:
        """POST a job notification to a webhook URL with bounded retries."""
        payload = {
            "event": event,
            "job_id": job.job_id,
            "stage": job.stage.value,
            "progress": job.progress,
            "package_name": job.package_name,
            "app_id": job.app_id,
            "error": job.error,
            "actions_discovered": job.actions_discovered,
            "catalog_path": job.catalog_path,
            "openapi_path": job.openapi_path,
            "timestamp": time.time(),
        }
        for attempt in range(2):
            try:
                async with httpx.AsyncClient(timeout=10.0) as client:
                    response = await client.post(webhook_url, json=payload)
                if response.status_code < 500:
                    return
                logger.warning(
                    "Webhook %s returned %s for job %s",
                    webhook_url, response.status_code, job.job_id,
                )
            except Exception as exc:
                logger.warning(
                    "Webhook delivery failed for job %s (attempt %d): %s",
                    job.job_id, attempt + 1, exc,
                )
            if attempt == 0:
                await asyncio.sleep(0.5)

    # ------------------------------------------------------------------
    # Pipeline
    # ------------------------------------------------------------------

    async def run_pipeline(
        self,
        apk_path: str,
        skip_dynamic: bool = False,
        skip_review: bool = False,
        webhook_url: Optional[str] = None,
        reference_har: Optional[str] = None,
        job: Optional[PipelineJob] = None,
    ) -> PipelineJob:
        """Execute the full analysis pipeline for an APK.

        Args:
            apk_path: Path to the APK file.
            skip_dynamic: Skip dynamic analysis (emulator + frida).
            skip_review: Skip the review/approval stage.
            webhook_url: Optional per-job webhook URL for notifications.
            reference_har: Optional HAR file to replay for regression detection.
            job: Optional pre-created job (used by the JobManager queue so the
                caller's job object is updated in place).

        Returns:
            A PipelineJob with results.
        """
        if job is None:
            job = PipelineJob(apk_path=apk_path, webhook_url=webhook_url)
        else:
            job.apk_path = apk_path
            if webhook_url:
                job.webhook_url = webhook_url
        job.started_at = time.time()
        job.output_dir = str(self.output_base_dir / job.job_id)
        Path(job.output_dir).mkdir(parents=True, exist_ok=True)
        self.jobs[job.job_id] = job
        await self._emit(job, "stage")

        try:
            # Stage 1: Ingest
            job.stage = PipelineStage.INGESTING
            job.progress = 0.05
            logger.info("[%s] Stage 1: Ingesting APK", job.job_id)
            manifest = await self._ingest(job)
            job.package_name = manifest.get("package_name", "unknown")
            job.progress = 0.15
            await self._emit(job, "stage")

            # Stage 2: Static Analysis
            job.stage = PipelineStage.STATIC_ANALYSIS
            logger.info("[%s] Stage 2: Static analysis", job.job_id)
            static_findings = await self._static_analysis(job, manifest)
            job.progress = 0.35
            await self._emit(job, "stage")

            # Stage 3: Dynamic Analysis
            trace_records: list[dict] = []
            if not skip_dynamic:
                job.stage = PipelineStage.DYNAMIC_ANALYSIS
                logger.info("[%s] Stage 3: Dynamic analysis", job.job_id)
                trace_records = await self._dynamic_analysis(job, manifest)
            job.progress = 0.60
            await self._emit(job, "stage")

            # Stage 4: Merge
            job.stage = PipelineStage.MERGING
            logger.info("[%s] Stage 4: Merging findings", job.job_id)
            catalog = await self._merge(job, manifest, static_findings, trace_records)
            job.progress = 0.80
            await self._emit(job, "stage")

            # Stage 5: Review (auto-approve high-confidence actions before export)
            if not skip_review:
                job.stage = PipelineStage.REVIEWING
                logger.info("[%s] Stage 5: Auto-approving high-confidence actions", job.job_id)
                await self._auto_approve(job, catalog)
            job.progress = 0.85
            await self._emit(job, "stage")

            # Stage 6: Generate OpenAPI (approved + confidence >= 0.40)
            job.stage = PipelineStage.GENERATING
            logger.info("[%s] Stage 6: Generating OpenAPI spec", job.job_id)
            await self._generate_spec(job, catalog)
            job.progress = 0.90
            await self._emit(job, "stage")

            # Stage 7: Optional replay regression
            if reference_har:
                job.stage = PipelineStage.REPLAYING
                logger.info("[%s] Stage 7: Replaying reference HAR", job.job_id)
                await self._run_replay(job, catalog, reference_har)

            job.stage = PipelineStage.COMPLETE
            job.progress = 1.0
            job.completed_at = time.time()
            job.actions_discovered = len(catalog.get("actions", []))
            logger.info(
                "[%s] Pipeline complete in %.1fs. Discovered %d actions.",
                job.job_id, job.elapsed_seconds, job.actions_discovered,
            )
            await self._emit(job, "complete")

        except Exception as e:
            job.stage = PipelineStage.FAILED
            job.error = str(e)
            job.completed_at = time.time()
            logger.exception("[%s] Pipeline failed: %s", job.job_id, e)
            await self._emit(job, "failed")

        return job

    async def _ingest(self, job: PipelineJob) -> dict:
        """Ingest the APK file."""
        from apps.extractor.src.ingest import ingest_apk

        output_dir = Path(job.output_dir) / "unpacked"
        manifest = ingest_apk(job.apk_path, str(output_dir))

        # Save manifest
        manifest_path = Path(job.output_dir) / "manifest.json"
        with open(manifest_path, "w", encoding="utf-8") as f:
            json.dump(manifest.model_dump(mode="json"), f, indent=2)

        return manifest.model_dump(mode="json")

    async def _static_analysis(self, job: PipelineJob, manifest: dict) -> list[dict]:
        """Run static analysis parsers against the ingested manifest."""
        from apps.extractor.src.parsers import run_all_parsers
        from packages.core_schema.models.ingest_manifest import IngestManifest

        manifest_obj = IngestManifest.model_validate(manifest)
        findings = run_all_parsers(manifest_obj)

        # Save findings
        findings_path = Path(job.output_dir) / "static_findings.json"
        with open(findings_path, "w", encoding="utf-8") as f:
            json.dump([f.model_dump(mode="json") for f in findings], f, indent=2)

        return [f.model_dump(mode="json") for f in findings]

    def dynamic_analysis_available(self) -> bool:
        """Return True when the host has the tooling required for dynamic analysis."""
        android_home = os.environ.get("ANDROID_HOME", "")
        adb = shutil.which("adb") or (
            str(Path(android_home) / "platform-tools" / "adb") if android_home else None
        )
        emulator = shutil.which("emulator") or (
            str(Path(android_home) / "emulator" / "emulator") if android_home else None
        )
        return bool(adb and Path(adb).exists() and emulator and Path(emulator).exists())

    async def _dynamic_analysis(self, job: PipelineJob, manifest: dict) -> list[dict]:
        """Run dynamic analysis (emulator + Frida) and return trace records.

        When a custom ``dynamic_runner`` was injected (tests / external
        orchestrators), it is used directly. Otherwise the emulator lifecycle
        and Frida instrumentation are driven here. If the host lacks adb or the
        Android emulator binary, dynamic analysis is skipped with a warning and
        an empty list is returned so the static pipeline still completes.
        """
        if self._dynamic_runner is not None:
            return await self._dynamic_runner(job, manifest)

        if not self.dynamic_analysis_available():
            logger.warning(
                "[%s] Dynamic analysis skipped: adb/emulator not available on this host",
                job.job_id,
            )
            return []

        from apps.analyzer.src.capture import CaptureSession
        from apps.analyzer.src.emulator import EmulatorConfig, EmulatorManager
        from apps.analyzer.src.frida_runner import FridaConfig, FridaRunner
        from apps.analyzer.src.har_export import export_har

        package_name = manifest.get("package_name", "")
        if not package_name or package_name == "unknown":
            logger.warning("[%s] Dynamic analysis skipped: unknown package name", job.job_id)
            return []

        capture_seconds = float(os.environ.get("GATEWAY_DYNAMIC_CAPTURE_SECONDS", "30"))
        scripts_dir = Path(__file__).resolve().parents[2] / "analyzer" / "frida_scripts"

        emulator = EmulatorManager(EmulatorConfig())
        frida = FridaRunner(FridaConfig(scripts_dir=str(scripts_dir)), serial=emulator._serial)
        capture = CaptureSession(app_id=job.job_id)

        try:
            emulator.create_avd()
            emulator.start_avd()
            if not emulator.wait_for_boot():
                raise RuntimeError("Emulator did not finish booting in time")

            emulator.install_apk(job.apk_path)
            frida.push_server()
            frida.start_server()
            frida.spawn_and_attach(package_name)
            frida.run_all_scripts(scripts_dir, on_message=capture.on_frida_message)

            # Give the app time to emit its startup traffic
            await asyncio.sleep(capture_seconds)

            records = capture.get_records()
            if records:
                har_path = Path(job.output_dir) / "capture.har"
                har_path.write_text(
                    json.dumps(export_har(records), indent=2), encoding="utf-8"
                )
                job.har_path = str(har_path)

            return capture.get_records_json()

        except Exception as exc:
            logger.warning("[%s] Dynamic analysis failed: %s", job.job_id, exc)
            return []
        finally:
            try:
                frida.stop()
            except Exception:
                pass
            try:
                emulator.stop_avd()
            except Exception:
                pass

    async def _merge(
        self,
        job: PipelineJob,
        manifest: dict,
        static_findings: list[dict],
        trace_records: list[dict],
    ) -> dict:
        """Merge static and dynamic findings into ActionCatalog."""
        from packages.trace_model.src.merger import merge
        from packages.core_schema.models.raw_finding import RawStaticFinding
        from packages.core_schema.models.trace_record import TraceRecord

        static = [RawStaticFinding.model_validate(f) for f in static_findings]
        traces = [TraceRecord.model_validate(t) for t in trace_records]

        catalog = merge(
            static_findings=static,
            trace_records=traces,
            package_name=manifest.get("package_name", "unknown"),
            version_name=manifest.get("version_name", "unknown"),
            version_code=manifest.get("version_code", 0),
        )

        job.app_id = catalog.app_id

        # Save catalog
        catalog_path = Path(job.output_dir) / "catalog.json"
        with open(catalog_path, "w", encoding="utf-8") as f:
            json.dump(catalog.model_dump(mode="json"), f, indent=2)
        job.catalog_path = str(catalog_path)

        # Register the catalog with the gateway (if a callback was provided)
        if self.on_catalog_ready is not None:
            try:
                self.on_catalog_ready(catalog)
            except Exception as exc:
                logger.warning("[%s] Catalog registration callback failed: %s", job.job_id, exc)

        return catalog.model_dump(mode="json")

    async def _generate_spec(self, job: PipelineJob, catalog: dict) -> None:
        """Generate OpenAPI specification (approved + confidence >= 0.40)."""
        from packages.openapi_gen.src.generator import generate_openapi_json, OpenAPIGenConfig
        from packages.core_schema.models.action_catalog import ActionCatalog

        catalog_obj = ActionCatalog.model_validate(catalog)
        config = OpenAPIGenConfig(
            include_unapproved=False,
            min_confidence=DEFAULT_EXPORT_MIN_CONFIDENCE,
        )
        spec_json = generate_openapi_json(catalog_obj, config)

        spec_path = Path(job.output_dir) / "openapi_spec.json"
        with open(spec_path, "w", encoding="utf-8") as f:
            f.write(spec_json)
        job.openapi_path = str(spec_path)

    async def _auto_approve(self, job: PipelineJob, catalog: dict) -> None:
        """Auto-approve actions with high confidence and persist the catalog."""
        actions = catalog.get("actions", [])
        changed = False
        for action in actions:
            if (
                action.get("confidence_score", 0) >= AUTO_APPROVE_CONFIDENCE
                and not action.get("approved")
            ):
                action["approved"] = True
                action["approved_by"] = "auto-approve"
                changed = True

        if changed and job.catalog_path:
            Path(job.catalog_path).write_text(json.dumps(catalog, indent=2), encoding="utf-8")

    async def _run_replay(self, job: PipelineJob, catalog: dict, reference_har: str) -> None:
        """Replay a reference HAR through the gateway and store the diff report."""
        from packages.replay_engine.src.differ import Differ
        from packages.replay_engine.src.replayer import Replayer, ReplayConfig

        replayer = Replayer(ReplayConfig(respect_timing=False))
        results = await replayer.replay_har_file(reference_har)
        with open(reference_har, encoding="utf-8") as f:
            har_data = json.load(f)
        report = Differ().compare(results, har_data)

        report_path = Path(job.output_dir) / "replay_diff_report.json"
        report_path.write_text(json.dumps(report.to_dict(), indent=2), encoding="utf-8")
        job.replay_report_path = str(report_path)

    # ------------------------------------------------------------------
    # Job accessors
    # ------------------------------------------------------------------

    def get_job(self, job_id: str) -> Optional[PipelineJob]:
        """Get job status."""
        return self.jobs.get(job_id)

    def list_jobs(self) -> list[dict]:
        """List all jobs."""
        return [j.to_dict() for j in self.jobs.values()]
