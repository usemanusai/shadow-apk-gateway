"""Gateway REST API — FastAPI application.

Serves the ActionCatalog, OpenAPI spec, action execution,
session management, job submission, audit inspection, and catalog diffing.
"""

from __future__ import annotations

import json
import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

from packages.core_schema.models.action_catalog import ActionCatalog
from packages.openapi_gen.src.generator import (
    OpenAPIGenConfig,
    generate_openapi,
    generate_openapi_yaml,
)
from apps.gateway.src.executor import ExecutionRequest, ExecutionResult, Executor
from apps.gateway.src.session import SessionManager, SessionStartRequest
from apps.gateway.src.audit import AuditLogger
from apps.gateway.src.rate_limit import RateLimiter
from apps.gateway.src.auth import AuthMiddleware
from apps.gateway.src.jobs import JobError, JobManager
from apps.gateway.src.orchestrator import Orchestrator

logger = logging.getLogger("shadow_apk_gateway")

# In-memory catalog store, keyed by app_id. Catalogs loaded from disk keep a
# reference to their source file so review changes can be persisted.
_catalogs: dict[str, ActionCatalog] = {}
_catalog_paths: dict[str, Path] = {}

_executor = Executor()
_session_manager = SessionManager()
_audit_logger = AuditLogger()
_rate_limiter = RateLimiter()


def _build_job_manager() -> JobManager:
    """Create the job manager wired to the gateway catalog store."""
    data_dir = os.environ.get("GATEWAY_DATA_DIR", "./data")
    orchestrator = Orchestrator(
        output_base_dir=str(Path(data_dir) / "output"),
        on_catalog_ready=lambda catalog: load_catalog(catalog),
    )
    return JobManager(orchestrator=orchestrator, data_dir=data_dir)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Application lifespan: load catalogs on startup, release resources on shutdown."""
    await _auto_load_catalogs()
    _load_persisted_catalogs()
    try:
        yield
    finally:
        await _job_manager.shutdown()
        await _executor.aclose()


app = FastAPI(
    title="Shadow APK Gateway",
    description="Universal APK-to-Gateway — Execute discovered Android app API endpoints",
    version="1.0.0",
    lifespan=lifespan,
)

# CORS — allow all origins for development
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# Auth middleware — activated only when GATEWAY_API_KEY is set
app.add_middleware(AuthMiddleware)


async def _auto_load_catalogs() -> None:
    """Load catalogs from GATEWAY_CATALOGS_DIR at startup (if configured)."""
    catalogs_dir = os.environ.get("GATEWAY_CATALOGS_DIR")
    if not catalogs_dir:
        return

    catalog_path = Path(catalogs_dir)
    if not catalog_path.is_dir():
        logger.warning(
            "GATEWAY_CATALOGS_DIR=%s does not exist or is not a directory; skipping auto-load",
            catalogs_dir,
        )
        return

    loaded = 0
    for json_file in sorted(catalog_path.glob("catalog.json")):
        try:
            load_catalog_from_file(json_file)
            loaded += 1
            logger.info("Auto-loaded catalog from %s", json_file)
        except Exception:
            logger.exception("Failed to load catalog from %s", json_file)

    logger.info("Auto-load complete: %d catalog(s) loaded from %s", loaded, catalogs_dir)


def _load_persisted_catalogs() -> int:
    """Load catalogs persisted by completed pipeline jobs under GATEWAY_DATA_DIR."""
    data_dir = os.environ.get("GATEWAY_DATA_DIR")
    if not data_dir:
        return 0
    output_dir = Path(data_dir) / "output"
    if not output_dir.is_dir():
        return 0

    loaded = 0
    for catalog_file in sorted(output_dir.glob("*/catalog.json")):
        try:
            load_catalog_from_file(catalog_file)
            loaded += 1
        except Exception:
            logger.exception("Failed to load persisted catalog %s", catalog_file)
    return loaded


def load_catalog(catalog: ActionCatalog, source_path: Optional[str | Path] = None) -> None:
    """Load an ActionCatalog into the gateway."""
    _catalogs[catalog.app_id] = catalog
    if source_path is not None:
        _catalog_paths[catalog.app_id] = Path(source_path)


def load_catalog_from_file(path: str | Path) -> ActionCatalog:
    """Load an ActionCatalog from a JSON file."""
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    catalog = ActionCatalog.model_validate(data)
    load_catalog(catalog, source_path=path)
    return catalog


_job_manager = _build_job_manager()


def _persist_catalog(app_id: str) -> None:
    """Persist a catalog back to its source file, if it has one."""
    catalog = _catalogs.get(app_id)
    path = _catalog_paths.get(app_id)
    if catalog is None or path is None:
        return
    try:
        path.write_text(json.dumps(catalog.model_dump(mode="json"), indent=2), encoding="utf-8")
    except OSError as exc:
        logger.warning("Could not persist catalog %s to %s: %s", app_id, path, exc)


# === Health Check ===

@app.get("/health")
async def health_check():
    """Health check endpoint — exempt from auth middleware."""
    return {
        "status": "healthy",
        "version": "1.0.0",
        "loaded_apps": len(_catalogs),
    }


# === App Routes ===

@app.get("/apps")
async def list_apps():
    """List all indexed apps."""
    return [
        {
            "app_id": c.app_id,
            "package_name": c.package_name,
            "version_name": c.version_name,
            "total_actions": c.total_actions,
            "approved_actions": c.approved_actions,
        }
        for c in _catalogs.values()
    ]


@app.get("/apps/{app_id}")
async def get_app(app_id: str):
    """Get app metadata."""
    catalog = _get_catalog(app_id)
    return {
        "app_id": catalog.app_id,
        "package_name": catalog.package_name,
        "version_name": catalog.version_name,
        "version_code": catalog.version_code,
        "total_actions": catalog.total_actions,
        "approved_actions": catalog.approved_actions,
        "high_confidence_actions": catalog.high_confidence_actions,
        "actions_needing_review": catalog.actions_needing_review,
    }


# === Action Routes ===

@app.get("/apps/{app_id}/actions")
async def list_actions(
    app_id: str,
    confidence_min: float = 0.0,
    approved_only: bool = False,
    risk_tag: Optional[str] = None,
    method: Optional[str] = None,
):
    """List ActionObjects with optional filters."""
    catalog = _get_catalog(app_id)
    actions = catalog.actions

    if approved_only:
        actions = [a for a in actions if a.approved]
    if confidence_min > 0:
        actions = [a for a in actions if a.confidence_score >= confidence_min]
    if risk_tag:
        actions = [a for a in actions if risk_tag in a.risk_tags]
    if method:
        actions = [a for a in actions if a.method == method.upper()]

    return [a.model_dump() for a in actions]


@app.get("/apps/{app_id}/actions/{action_id}")
async def get_action(app_id: str, action_id: str):
    """Get single ActionObject detail."""
    catalog = _get_catalog(app_id)
    action = catalog.get_action(action_id)
    if not action:
        raise HTTPException(404, f"Action {action_id} not found")
    return action.model_dump()


class PatchActionRequest(BaseModel):
    approved: Optional[bool] = None
    approved_by: Optional[str] = None
    notes: Optional[str] = None


@app.patch("/apps/{app_id}/actions/{action_id}")
async def patch_action(app_id: str, action_id: str, body: PatchActionRequest):
    """Approve / annotate an action and persist the change."""
    catalog = _get_catalog(app_id)
    action = catalog.get_action(action_id)
    if not action:
        raise HTTPException(404, f"Action {action_id} not found")

    if body.approved is not None:
        action.approved = body.approved
    if body.approved_by is not None:
        action.approved_by = body.approved_by
    if body.notes is not None:
        action.notes = body.notes

    _persist_catalog(app_id)
    return action.model_dump()


# === Execution Routes ===

@app.post("/apps/{app_id}/actions/{action_id}/execute")
async def execute_action(
    app_id: str,
    action_id: str,
    request: Request,
):
    """Execute an action against the real app backend."""
    catalog = _get_catalog(app_id)
    action = catalog.get_action(action_id)
    if not action:
        raise HTTPException(404, f"Action {action_id} not found")

    # Parse execution request body
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}

    tenant_id = str(body.get("tenant_id", "default"))

    # Rate limit check (per action, optionally per tenant)
    _rate_limiter.check(app_id, action_id, tenant_id)

    exec_request = ExecutionRequest(
        action=action,
        params=body.get("params", {}) or {},
        tenant_id=tenant_id,
    )

    # Get session if available
    session = _session_manager.get_session(app_id, tenant_id)

    # Execute
    result = await _executor.execute(exec_request, session)

    # Record execution against the session (drives credential rotation)
    _session_manager.record_execution(app_id, tenant_id)

    # Audit log — uses the same correlation ID returned to the caller
    _audit_logger.log_execution(
        app_id=app_id,
        action_id=action_id,
        tenant_id=tenant_id,
        request_url=result.request_url or f"{action.base_url}{action.url_template}",
        response_status=result.status_code,
        latency_ms=result.latency_ms,
        error=result.error,
        sensitive_params=[p.name for p in action.params if p.sensitive],
        request_headers=result.request_headers,
        request_body=result.request_body,
        correlation_id=result.correlation_id,
    )

    return result.to_dict()


# === Spec Routes ===

@app.get("/apps/{app_id}/spec.json")
async def get_spec_json(app_id: str):
    """Get OpenAPI 3.1 JSON spec for an app."""
    catalog = _get_catalog(app_id)
    config = OpenAPIGenConfig(include_unapproved=False)
    spec = generate_openapi(catalog, config)
    return JSONResponse(content=spec)


@app.get("/apps/{app_id}/spec.yaml")
async def get_spec_yaml(app_id: str):
    """Get OpenAPI 3.1 YAML spec for an app."""
    catalog = _get_catalog(app_id)
    config = OpenAPIGenConfig(include_unapproved=False)
    spec_yaml = generate_openapi_yaml(catalog, config)
    return Response(content=spec_yaml, media_type="text/yaml")


# === Session Routes ===

@app.post("/apps/{app_id}/sessions/start")
async def start_session(app_id: str, body: SessionStartRequest):
    """Bootstrap a session (login + token store)."""
    catalog = _get_catalog(app_id)
    session = await _session_manager.start_session(
        app_id=app_id,
        tenant_id=body.tenant_id,
        credentials=body.credentials,
        catalog=catalog,
        executor=_executor,
    )
    return {"session_id": session.session_id, "status": "active"}


@app.get("/apps/{app_id}/sessions")
async def list_sessions(app_id: str):
    """List active sessions for an app."""
    _get_catalog(app_id)
    return _session_manager.list_sessions(app_id)


@app.delete("/apps/{app_id}/sessions/{session_id}")
async def delete_session(app_id: str, session_id: str):
    """Clear a session."""
    _get_catalog(app_id)
    _session_manager.clear_session(app_id, session_id)
    return {"status": "cleared"}


# === Audit Routes ===

@app.get("/apps/{app_id}/audit")
async def get_audit_entries(
    app_id: str,
    action_id: Optional[str] = None,
    tenant_id: Optional[str] = None,
    limit: int = 100,
):
    """Inspect recent audit entries for an app (sensitive values masked)."""
    _get_catalog(app_id)
    return _audit_logger.get_entries(
        app_id=app_id,
        action_id=action_id,
        tenant_id=tenant_id,
        limit=max(1, min(limit, 1000)),
    )


# === Diff Routes (M9 — Multi-APK Diffing) ===

@app.get("/apps/{app_id}/diff/{other_app_id}")
async def diff_apps(app_id: str, other_app_id: str):
    """Compare the API surface of two catalogs (added/removed/changed actions)."""
    from packages.api_diff.src.differ import diff_catalogs

    old_catalog = _get_catalog(app_id)
    new_catalog = _get_catalog(other_app_id)
    diff = diff_catalogs(old_catalog, new_catalog)
    return diff.to_dict()


# === Job Routes ===

class JobSubmitRequest(BaseModel):
    apk_url: Optional[str] = None
    apk_path: Optional[str] = None
    skip_dynamic: bool = False
    skip_review: bool = False
    webhook_url: Optional[str] = None
    reference_har: Optional[str] = None


@app.post("/jobs")
async def submit_job(body: JobSubmitRequest):
    """Submit an APK for analysis and start the pipeline in the background."""
    try:
        job = await _job_manager.submit(
            apk_path=body.apk_path,
            apk_url=body.apk_url,
            skip_dynamic=body.skip_dynamic,
            skip_review=body.skip_review,
            webhook_url=body.webhook_url,
            reference_har=body.reference_har,
        )
    except JobError as exc:
        raise HTTPException(400, str(exc)) from exc

    return {
        "job_id": job.job_id,
        "status": job.stage.value,
        "message": "APK submitted for analysis",
    }


@app.get("/jobs")
async def list_jobs():
    """List all analysis jobs."""
    return _job_manager.list_jobs()


@app.get("/jobs/{job_id}")
async def get_job_status(job_id: str):
    """Get job status."""
    job = _job_manager.get(job_id)
    if job is None:
        raise HTTPException(404, f"Job {job_id} not found")
    return job.to_dict()


@app.delete("/jobs/{job_id}")
async def cancel_job(job_id: str):
    """Cancel a running job."""
    job = _job_manager.get(job_id)
    if job is None:
        raise HTTPException(404, f"Job {job_id} not found")
    cancelled = await _job_manager.cancel(job_id)
    return {"job_id": job_id, "cancelled": cancelled, "status": job.stage.value}


# === Helpers ===

def _get_catalog(app_id: str) -> ActionCatalog:
    """Retrieve a catalog or raise 404."""
    if app_id not in _catalogs:
        raise HTTPException(404, f"App {app_id} not found")
    return _catalogs[app_id]


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8080)
