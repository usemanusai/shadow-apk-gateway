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
import contextlib
import json
import logging
import os
import shutil
import time
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from enum import StrEnum
from pathlib import Path
from typing import Any

import httpx

logger = logging.getLogger("shadow-apk-gateway.orchestrator")

# Minimum confidence for an action to be exported to OpenAPI by default.
DEFAULT_EXPORT_MIN_CONFIDENCE = 0.40

# Auto-approval threshold for the review-bypass stage.
AUTO_APPROVE_CONFIDENCE = 0.75


class PipelineStage(StrEnum):
    """Pipeline execution stages."""

    QUEUED = "queued"
    INGESTING = "ingesting"
    STATIC_ANALYSIS = "static_analysis"
    DYNAMIC_ANALYSIS = "dynamic_analysis"
    MERGING = "merging"
    GENERATING = "generating"
    REVIEWING = "reviewing"
    REPLAYING = "replaying"
    UI_STATIC_ANALYSIS = "ui_static_analysis"
    AETHER_CAPTURE = "aether_capture"
    UI_DYNAMIC_PROBING = "ui_dynamic_probing"
    SKILL_COMPILING = "skill_compiling"
    COMPLETE = "complete"
    FAILED = "failed"


PIPELINE_PROFILES = ("api", "uichat", "both")


@dataclass
class PipelineJob:
    """Represents a single APK analysis pipeline job."""

    job_id: str = field(default_factory=lambda: str(uuid.uuid4()))
    apk_path: str = ""
    package_name: str = ""
    app_id: str = ""
    stage: PipelineStage = PipelineStage.QUEUED
    progress: float = 0.0
    started_at: float | None = None
    completed_at: float | None = None
    error: str | None = None
    output_dir: str = ""
    catalog_path: str | None = None
    openapi_path: str | None = None
    har_path: str | None = None
    replay_report_path: str | None = None
    webhook_url: str | None = None
    actions_discovered: int = 0
    profile: str = "api"
    skip_dynamic: bool = False
    skill_id: str | None = None
    skill_path: str | None = None
    ui_framework: str | None = None
    launcher_activity: str | None = None
    device_serial: str | None = None
    needs_human: bool = False
    verified_dynamically: bool = False
    skill_verified: bool = False
    aether_capture_path: str | None = None
    aether_capture_ok: bool = False
    aether_capture: dict[str, Any] | None = None
    warnings: list[str] = field(default_factory=list)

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
            "aether_capture_path": self.aether_capture_path,
            "aether_capture_ok": self.aether_capture_ok,
            "aether_capture": self.aether_capture,
            "warnings": list(self.warnings),
        }

    @classmethod
    def from_dict(cls, data: dict) -> PipelineJob:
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
            profile=str(data.get("profile", "api")),
            skip_dynamic=bool(data.get("skip_dynamic", False)),
            skill_id=data.get("skill_id"),
            skill_path=data.get("skill_path"),
            ui_framework=data.get("ui_framework"),
            launcher_activity=data.get("launcher_activity"),
            device_serial=data.get("device_serial"),
            needs_human=bool(data.get("needs_human", False)),
            verified_dynamically=bool(data.get("verified_dynamically", False)),
            skill_verified=bool(data.get("skill_verified", False)),
            aether_capture_path=data.get("aether_capture_path"),
            aether_capture_ok=bool(data.get("aether_capture_ok", False)),
            aether_capture=data.get("aether_capture"),
            warnings=list(data.get("warnings", []) or []),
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
        on_catalog_ready: CatalogCallback | None = None,
        webhook_url: str | None = None,
        dynamic_runner: Callable[[PipelineJob, dict], Awaitable[list[dict]]] | None = None,
        skills_dir: str | Path | None = None,
        on_skill_ready: Callable[[Any], None] | None = None,
        ui_prober_runner: Callable[[PipelineJob, dict, Any], Awaitable[Any]] | None = None,
        vision_model: str | None = None,
    ):
        self.output_base_dir = Path(output_base_dir)
        self.jobs: dict[str, PipelineJob] = {}
        self.on_catalog_ready = on_catalog_ready
        self.webhook_url = webhook_url or os.environ.get("GATEWAY_WEBHOOK_URL", "")
        self._dynamic_runner = dynamic_runner
        self._job_callbacks: list[JobCallback] = []
        self.skills_dir = (
            Path(skills_dir)
            if skills_dir is not None
            else self.output_base_dir.parent / "skills"
        )
        self.on_skill_ready = on_skill_ready
        self._ui_prober_runner = ui_prober_runner
        self.vision_model = vision_model
        self._device_locks: dict[str, asyncio.Lock] = {}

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
            "profile": job.profile,
            "skill_id": job.skill_id,
            "skill_path": job.skill_path,
            "needs_human": job.needs_human,
            "warnings": list(job.warnings),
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
        webhook_url: str | None = None,
        reference_har: str | None = None,
        job: PipelineJob | None = None,
        profile: str = "api",
        device_serial: str | None = None,
        vision_model: str | None = None,
    ) -> PipelineJob:
        """Execute the full analysis pipeline for an APK.

        Args:
            apk_path: Path to the APK-family container.
            skip_dynamic: Skip dynamic analysis (emulator + frida / UI probing).
            skip_review: Skip the review/approval stage.
            webhook_url: Optional per-job webhook URL for notifications.
            reference_har: Optional HAR file to replay for regression detection.
            job: Optional pre-created job (used by the JobManager queue so the
                caller's job object is updated in place).
            profile: ``api`` (default), ``uichat`` (runtime SKILL.md), or ``both``.
            device_serial: Optional device serial for UI probing.
            vision_model: Optional vision model override for Set-of-Mark fallback.

        Returns:
            A PipelineJob with results.
        """
        if profile not in PIPELINE_PROFILES:
            raise ValueError(f"Unsupported pipeline profile: {profile}")
        if job is None:
            job = PipelineJob(apk_path=apk_path, webhook_url=webhook_url)
        else:
            job.apk_path = apk_path
            if webhook_url:
                job.webhook_url = webhook_url
        job.profile = profile
        if device_serial:
            job.device_serial = device_serial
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
            job.ui_framework = manifest.get("ui_framework")
            job.launcher_activity = manifest.get("launcher_activity")
            job.progress = 0.10 if profile == "uichat" else 0.15
            await self._emit(job, "stage")

            catalog: dict | None = None
            static_candidates = None
            dynamic_findings = None

            if profile in ("api", "both"):
                api_scale = 1.0 if profile == "api" else 0.55

                # Stage 2: Static Analysis
                job.stage = PipelineStage.STATIC_ANALYSIS
                logger.info("[%s] Stage 2: Static analysis", job.job_id)
                static_findings = await self._static_analysis(job, manifest)
                job.progress = 0.35 * api_scale
                await self._emit(job, "stage")

                # Stage 3: Dynamic Analysis
                trace_records: list[dict] = []
                if not skip_dynamic:
                    job.stage = PipelineStage.DYNAMIC_ANALYSIS
                    logger.info("[%s] Stage 3: Dynamic analysis", job.job_id)
                    trace_records = await self._dynamic_analysis(job, manifest)
                job.progress = 0.60 * api_scale
                await self._emit(job, "stage")

                # Stage 4: Merge
                job.stage = PipelineStage.MERGING
                logger.info("[%s] Stage 4: Merging findings", job.job_id)
                catalog = await self._merge(job, manifest, static_findings, trace_records)
                job.progress = 0.80 * api_scale
                await self._emit(job, "stage")

                # Stage 5: Review (auto-approve high-confidence actions before export)
                if not skip_review:
                    job.stage = PipelineStage.REVIEWING
                    logger.info("[%s] Stage 5: Auto-approving high-confidence actions", job.job_id)
                    await self._auto_approve(job, catalog)
                job.progress = 0.85 * api_scale
                await self._emit(job, "stage")

                # Stage 6: Generate OpenAPI (approved + confidence >= 0.40)
                job.stage = PipelineStage.GENERATING
                logger.info("[%s] Stage 6: Generating OpenAPI spec", job.job_id)
                await self._generate_spec(job, catalog)
                job.progress = 0.90 * api_scale
                await self._emit(job, "stage")

                # Stage 7: Optional replay regression
                if reference_har:
                    job.stage = PipelineStage.REPLAYING
                    logger.info("[%s] Stage 7: Replaying reference HAR", job.job_id)
                    await self._run_replay(job, catalog, reference_har)

            if profile in ("uichat", "both"):
                base = 0.55 if profile == "both" else 0.0
                span = 0.40 if profile == "both" else 1.0

                job.stage = PipelineStage.UI_STATIC_ANALYSIS
                logger.info("[%s] UI static analysis", job.job_id)
                static_candidates = await self._ui_static_analysis(job, manifest)
                job.progress = base + 0.25 * span
                await self._emit(job, "stage")

                if not skip_dynamic:
                    serial = self._resolve_device_serial(job)
                    async with contextlib.AsyncExitStack() as stack:
                        if serial:
                            job.device_serial = serial
                            await stack.enter_async_context(self._device_lock(serial))
                        job.stage = PipelineStage.AETHER_CAPTURE
                        logger.info("[%s] Aether live capture", job.job_id)
                        await self._aether_capture(job, manifest)
                        job.progress = base + 0.50 * span
                        await self._emit(job, "stage")

                        job.stage = PipelineStage.UI_DYNAMIC_PROBING
                        logger.info("[%s] UI dynamic probing", job.job_id)
                        dynamic_findings = await self._ui_dynamic_probing(
                            job, manifest, static_candidates
                        )
                job.progress = base + 0.65 * span
                await self._emit(job, "stage")

                job.stage = PipelineStage.SKILL_COMPILING
                logger.info("[%s] Compiling runtime skill", job.job_id)
                await self._skill_compile(
                    job,
                    manifest,
                    static_candidates,
                    dynamic_findings,
                    vision_model=vision_model,
                )
                job.progress = base + 0.90 * span
                await self._emit(job, "stage")

            job.stage = PipelineStage.COMPLETE
            job.progress = 1.0
            job.completed_at = time.time()
            if catalog is not None:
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

    async def _ui_static_analysis(self, job: PipelineJob, manifest: dict):
        """Run the static UI lexicon analyzer and persist candidates."""
        from apps.extractor.src.ui_static import run_ui_static_analysis
        from packages.core_schema.models.ingest_manifest import IngestManifest

        manifest_obj = IngestManifest.model_validate(manifest)
        candidates = run_ui_static_analysis(manifest_obj)
        candidates_path = Path(job.output_dir) / "ui_static_candidates.json"
        candidates_path.write_text(candidates.model_dump_json(indent=2), encoding="utf-8")
        return candidates

    def _resolve_device_serial(self, job: PipelineJob) -> str | None:
        from apps.analyzer.src.ui_device import default_serial

        return (
            job.device_serial
            or os.environ.get("AETHER_DEVICE_SERIAL", "").strip()
            or os.environ.get("GATEWAY_RUNTIME_DEVICE", "").strip()
            or default_serial()
        )

    def _device_lock(self, serial: str) -> asyncio.Lock:
        lock = self._device_locks.get(serial)
        if lock is None:
            lock = asyncio.Lock()
            self._device_locks[serial] = lock
        return lock

    async def _aether_capture(self, job: PipelineJob, manifest: dict):
        """Run the live Aether AI Phone capture stack for an uploaded APK."""
        from apps.analyzer.src.aether_capture import AetherCapture, AetherCaptureConfig

        serial = self._resolve_device_serial(job)
        if not serial:
            job.warnings.append("Aether capture skipped: no live Android device available")
            return None
        job.device_serial = serial
        capture = AetherCapture(AetherCaptureConfig(device_serial=serial))
        base_apk = manifest.get("base_apk_path") or job.apk_path
        split_apks = list(manifest.get("split_apk_paths") or [])
        try:
            result = await capture.run(
                base_apk,
                manifest.get("package_name", "unknown"),
                job.output_dir,
                launcher_activity=manifest.get("launcher_activity"),
                device_serial=serial,
                split_apk_paths=split_apks,
            )
        except Exception as exc:
            logger.warning("[%s] Aether capture failed: %s", job.job_id, exc)
            job.warnings.append(f"Aether capture failed: {str(exc)[:240]}")
            job.aether_capture_ok = False
            job.aether_capture = {"ok": False, "error": str(exc)[:300]}
            return None
        job.aether_capture = result.to_dict()
        job.aether_capture_ok = bool(result.ok)
        job.aether_capture_path = str(
            Path(job.output_dir) / "aether_capture" / "aether_capture.json"
        )
        for warning in result.warnings:
            if warning not in job.warnings:
                job.warnings.append(warning)
        return result

    async def _ui_dynamic_probing(self, job: PipelineJob, manifest: dict, static_candidates):
        """Run Probes 1-6 against a device/emulator and return DynamicFindings."""
        if self._ui_prober_runner is not None:
            return await self._ui_prober_runner(job, manifest, static_candidates)

        from packages.core_schema.models.ingest_manifest import IngestManifest

        manifest_obj = IngestManifest.model_validate(manifest)

        serial = self._resolve_device_serial(job)
        if serial:
            job.device_serial = serial
            from apps.analyzer.src.ui_device import AdbDevice
            from apps.analyzer.src.ui_prober import UIProber

            try:
                device = AdbDevice(serial)
                prober = UIProber(device)
                findings = await prober.run(
                    manifest_obj, static_candidates, job.output_dir, apk_path=job.apk_path
                )
            except Exception as exc:
                logger.warning("[%s] Dynamic UI probing failed: %s", job.job_id, exc)
                job.warnings.append(f"Dynamic UI probing failed: {exc}")
                return None
            if findings.needs_human:
                job.needs_human = True
                job.warnings.append(
                    "App requires authentication; dynamic probing paused for human login"
                )
            return findings

        if not self.dynamic_analysis_available():
            logger.warning(
                "[%s] Dynamic UI probing skipped: adb/emulator not available on this host",
                job.job_id,
            )
            job.warnings.append(
                "Dynamic UI probing skipped: adb/emulator not available on this host"
            )
            return None

        from apps.analyzer.src.emulator import EmulatorConfig, EmulatorManager
        from apps.analyzer.src.ui_device import AdbDevice
        from apps.analyzer.src.ui_prober import UIProber

        emulator = EmulatorManager(EmulatorConfig())
        try:
            emulator.create_avd()
            emulator.start_avd()
            if not emulator.wait_for_boot():
                raise RuntimeError("Emulator did not finish booting in time")
            device = AdbDevice(emulator._serial, adb_path=emulator.adb_path)
            prober = UIProber(device)
            findings = await prober.run(
                manifest_obj, static_candidates, job.output_dir, apk_path=job.apk_path
            )
            if findings.needs_human:
                job.needs_human = True
                job.warnings.append(
                    "App requires authentication; dynamic probing paused for human login"
                )
            return findings
        except Exception as exc:
            logger.warning("[%s] Dynamic UI probing failed: %s", job.job_id, exc)
            job.warnings.append(f"Dynamic UI probing failed: {exc}")
            return None
        finally:
            with contextlib.suppress(Exception):
                emulator.stop_avd()

    async def _skill_compile(
        self,
        job: PipelineJob,
        manifest: dict,
        static_candidates,
        dynamic_findings,
        *,
        vision_model: str | None = None,
    ):
        """Compile static + dynamic UI findings into skills/<skill_id>/SKILL.md."""
        from apps.analyzer.src.vision_fallback import vision_config_from_env
        from apps.gateway.src.skill_compiler import compile_skill, verify_skill, write_skill
        from packages.core_schema.models.ingest_manifest import IngestManifest

        manifest_obj = IngestManifest.model_validate(manifest)
        vision_config = vision_config_from_env()
        resolved_model = vision_model or self.vision_model
        if resolved_model:
            vision_config.model = resolved_model
        spec = compile_skill(
            manifest_obj,
            static_candidates,
            dynamic_findings,
            output_dir=job.output_dir,
            vision_config=vision_config,
        )
        skill_path = write_skill(spec, self.skills_dir)
        job.skill_id = spec.frontmatter.skill_id
        job.skill_path = str(skill_path)
        job.verified_dynamically = spec.frontmatter.verified_dynamically
        job.skill_verified = verify_skill(spec, static_only=True).ok
        snapshot_dir = Path(job.output_dir) / "skills" / spec.frontmatter.skill_id
        snapshot_dir.mkdir(parents=True, exist_ok=True)
        (snapshot_dir / "SKILL.md").write_text(spec.to_markdown(), encoding="utf-8")
        (snapshot_dir / "skill.json").write_text(spec.to_json(), encoding="utf-8")
        if self.on_skill_ready is not None:
            try:
                self.on_skill_ready(spec)
            except Exception as exc:
                logger.warning("[%s] Skill registration callback failed: %s", job.job_id, exc)
        return spec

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
        from apps.analyzer.src.ui_device import resolve_adb_path

        adb = resolve_adb_path()
        adb_ok = Path(adb).is_file() or bool(shutil.which(adb))
        android_home = os.environ.get("ANDROID_HOME", "") or os.environ.get(
            "ANDROID_SDK_ROOT", ""
        )
        emulator = shutil.which("emulator") or (
            str(Path(android_home) / "emulator" / "emulator") if android_home else None
        )
        return bool(adb_ok and emulator and Path(emulator).exists())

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

            install_paths = []
            if manifest.get("base_apk_path"):
                install_paths.append(manifest["base_apk_path"])
            else:
                install_paths.append(job.apk_path)
            install_paths.extend(manifest.get("split_apk_paths", []) or [])
            emulator.install_apks(install_paths)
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
            with contextlib.suppress(Exception):
                frida.stop()
            with contextlib.suppress(Exception):
                emulator.stop_avd()

    async def _merge(
        self,
        job: PipelineJob,
        manifest: dict,
        static_findings: list[dict],
        trace_records: list[dict],
    ) -> dict:
        """Merge static and dynamic findings into ActionCatalog."""
        from packages.core_schema.models.raw_finding import RawStaticFinding
        from packages.core_schema.models.trace_record import TraceRecord
        from packages.trace_model.src.merger import merge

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
        from packages.core_schema.models.action_catalog import ActionCatalog
        from packages.openapi_gen.src.generator import OpenAPIGenConfig, generate_openapi_json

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
        from packages.replay_engine.src.replayer import ReplayConfig, Replayer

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

    def get_job(self, job_id: str) -> PipelineJob | None:
        """Get job status."""
        return self.jobs.get(job_id)

    def list_jobs(self) -> list[dict]:
        """List all jobs."""
        return [j.to_dict() for j in self.jobs.values()]
