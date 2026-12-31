"""DTO mappers — convert gateway domain models into the console's wire shapes."""

from __future__ import annotations

import re
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from packages.core_schema.models.action_catalog import ActionCatalog
from packages.core_schema.models.action_object import ActionObject

DYNAMIC_SOURCES = frozenset({"har", "frida_trace", "pcap"})

SOURCE_LABELS = {
    "smali": "static",
    "jsasset": "jsasset",
    "har": "dynamic",
    "frida_trace": "dynamic",
    "pcap": "dynamic",
}


def now_iso() -> str:
    """ISO-8601 UTC timestamp with millisecond precision."""
    now = datetime.now(UTC)
    return now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"


def ts_to_iso(value: float | None) -> str | None:
    """Convert a Unix timestamp (seconds) to ISO-8601 UTC."""
    if value is None:
        return None
    return datetime.fromtimestamp(value, UTC).strftime("%Y-%m-%dT%H:%M:%S.") + (
        f"{int((value % 1) * 1000):03d}Z"
    )


def band(confidence: float) -> str:
    """Map a confidence score to its band label."""
    if confidence >= 0.75:
        return "high"
    if confidence >= 0.4:
        return "medium"
    return "low"


def action_key(method: str, path: str) -> str:
    """Stable human-readable key derived from method + path template."""
    slug = re.sub(r"[^a-z0-9]+", "-", path.lower()).strip("-")
    return f"{method.lower()}-{slug}"[:80] if slug else method.lower()


def humanize_action_name(method: str, path: str) -> str:
    """Derive a readable action name from the method and path template."""
    segments = [s for s in path.split("/") if s and not s.startswith("{")]
    if segments:
        tail = segments[-1].replace("_", " ").replace("-", " ").strip()
        if tail:
            return f"{method.title()} {tail.title()}"
    return f"{method.title()} {path}"


def _param_dto(param: Any) -> dict[str, Any]:
    return {
        "name": param.name,
        "type": param.type,
        "required": bool(param.required),
        "example": param.example if param.example is not None else "",
        "description": param.description or "",
    }


def _sources_for(action: ActionObject) -> list[str]:
    sources: list[str] = []
    for evidence in action.evidence:
        label = SOURCE_LABELS.get(evidence.source_type, action.source)
        if label not in sources:
            sources.append(label)
    if not sources:
        sources.append(action.source)
    return sources


def _dynamic_verified(action: ActionObject) -> bool:
    if any(e.source_type in DYNAMIC_SOURCES for e in action.evidence):
        return True
    return action.source in ("dynamic", "merged") and bool(action.evidence)


def to_action_dto(
    action: ActionObject,
    catalog: ActionCatalog,
    *,
    review: dict[str, Any] | None = None,
    response: dict[str, Any] | None = None,
    call_count: int = 0,
) -> dict[str, Any]:
    """Map an ActionObject + console overlays into the console ActionDTO."""
    path_params = [_param_dto(p) for p in action.params if p.location == "path"]
    query_params = [_param_dto(p) for p in action.params if p.location == "query"]
    header_params = {p.name: (p.example or "") for p in action.params if p.location == "header"}
    body_params = [p for p in action.params if p.location == "body"]

    body_properties: dict[str, Any] = {}
    sample_body: dict[str, Any] = {}
    required_body: list[str] = []
    for param in body_params:
        body_properties[param.name] = {
            "type": param.type,
            "description": param.description or "",
        }
        if param.required:
            required_body.append(param.name)
        if param.example is not None:
            sample_body[param.name] = param.example
    body_schema: dict[str, Any] = {"type": "object", "properties": body_properties}
    if required_body:
        body_schema["required"] = required_body

    auth_schemes = [str(a) for a in action.auth_requirements if str(a) != "none"]
    status = (
        review["status"] if review is not None else ("approved" if action.approved else "pending")
    )
    notes = (
        review.get("notes") if review and review.get("notes") is not None else (action.notes or "")
    )
    reviewed_by = (
        review.get("reviewer") if review and review.get("reviewer") else action.approved_by
    )
    reviewed_at = review.get("reviewed_at") if review else None
    created_at = catalog.analysis_timestamp or now_iso()
    base_url = action.base_url.rstrip("/")
    path = action.url_template if action.url_template.startswith("/") else f"/{action.url_template}"

    return {
        "id": action.action_id,
        "appId": action.app_id,
        "key": action_key(action.method, path),
        "name": humanize_action_name(action.method, path),
        "summary": f"{action.method} {path} · {base_url}",
        "method": action.method,
        "urlTemplate": f"{base_url}{path}",
        "host": base_url,
        "path": path,
        "confidence": round(float(action.confidence_score), 2),
        "confidenceBand": band(float(action.confidence_score)),
        "status": status,
        "riskTags": list(action.risk_tags),
        "authRequired": bool(auth_schemes),
        "authSchemes": auth_schemes,
        "sources": _sources_for(action),
        "requestHeaders": header_params,
        "pathParams": path_params,
        "queryParams": query_params,
        "bodySchema": body_schema,
        "sampleBody": sample_body,
        "responseBody": response["body"] if response else {},
        "responseStatus": int(response["status_code"]) if response else 200,
        "notes": notes or "",
        "reviewedBy": reviewed_by,
        "reviewedAt": reviewed_at,
        "dynamicVerified": _dynamic_verified(action),
        "callCount": int(call_count),
        "createdAt": created_at,
    }


def app_stats(actions: list[dict[str, Any]]) -> dict[str, Any]:
    """Aggregate AppStats from action DTOs."""
    sources: dict[str, int] = {}
    for action in actions:
        for source in action.get("sources") or []:
            sources[source] = sources.get(source, 0) + 1
    total = len(actions)
    return {
        "actions": total,
        "approved": sum(1 for a in actions if a["status"] == "approved"),
        "pending": sum(1 for a in actions if a["status"] == "pending"),
        "rejected": sum(1 for a in actions if a["status"] == "rejected"),
        "dynamicVerified": sum(1 for a in actions if a["dynamicVerified"]),
        "avgConfidence": round(sum(a["confidence"] for a in actions) / total, 2) if total else 0,
        "highConfidence": sum(1 for a in actions if a["confidence"] >= 0.75),
        "riskActions": sum(1 for a in actions if a["riskTags"]),
        "sources": sources,
    }


def app_name_for(catalog: ActionCatalog) -> str:
    """Derive a display name from the package name."""
    tail = catalog.package_name.rsplit(".", 1)[-1] if catalog.package_name else ""
    if tail:
        return tail.replace("_", " ").title()
    return catalog.app_id


def to_app_dto(catalog: ActionCatalog, actions: list[dict[str, Any]]) -> dict[str, Any]:
    """Map an ActionCatalog + its action DTOs into the console AppDTO."""
    analyzers = sorted(
        {SOURCE_LABELS.get(e.source_type, "static") for a in catalog.actions for e in a.evidence}
    )
    created_at = catalog.analysis_timestamp or now_iso()
    return {
        "id": catalog.app_id,
        "name": app_name_for(catalog),
        "packageName": catalog.package_name,
        "version": catalog.version_name,
        "versionCode": str(catalog.version_code),
        "sizeBytes": 0,
        "sha256": "",
        "minSdk": "",
        "targetSdk": "",
        "status": "ready",
        "analysisMode": "full" if catalog.trace_record_count > 0 else "static",
        "analyzers": analyzers or ["static"],
        "createdAt": created_at,
        "analyzedAt": catalog.analysis_timestamp,
        "stats": app_stats(actions),
    }


def to_evidence_dto(action: ActionObject, index: int) -> dict[str, Any]:
    """Map an ActionObject evidence reference into the console EvidenceDTO."""
    evidence = action.evidence[index]
    location_parts = [p for p in (evidence.file_path, evidence.ui_activity) if p]
    if evidence.line_number is not None:
        location_parts.append(f"line {evidence.line_number}")
    if evidence.ui_event:
        location_parts.append(evidence.ui_event)
    return {
        "id": f"{action.action_id}:ev:{index}",
        "source": SOURCE_LABELS.get(evidence.source_type, evidence.source_type),
        "location": " · ".join(location_parts) or evidence.source_type,
        "snippet": f"{action.method} {action.url_template}",
        "confidence": round(float(action.confidence_score), 2),
        "createdAt": ts_to_iso(evidence.timestamp_ms / 1000 if evidence.timestamp_ms else None)
        or now_iso(),
    }


def to_audit_dto(row: dict[str, Any]) -> dict[str, Any]:
    """Map an audit row into the console AuditDTO."""
    return {
        "id": row["id"],
        "appId": row.get("app_id"),
        "actionId": row.get("action_id"),
        "actionName": row.get("action_name") or "",
        "method": row.get("method") or "",
        "path": row.get("path") or "",
        "statusCode": int(row.get("status_code") or 0),
        "durationMs": int(row.get("duration_ms") or 0),
        "sourceIp": row.get("source_ip") or "127.0.0.1",
        "paramsMasked": row.get("params_masked") or "{}",
        "event": row.get("event") or "execute",
        "createdAt": row.get("created_at") or now_iso(),
    }


def to_session_dto(row: dict[str, Any]) -> dict[str, Any]:
    """Map a console session row into the console SessionDTO."""
    expires_at = row.get("expires_at") or now_iso()
    try:
        expired = datetime.fromisoformat(expires_at.replace("Z", "+00:00")) < datetime.now(UTC)
    except ValueError:
        expired = False
    return {
        "id": row["id"],
        "appId": row["app_id"],
        "label": row["label"],
        "encryptedToken": row["encrypted_token"],
        "scopes": row.get("scopes") or [],
        "createdAt": row["created_at"],
        "expiresAt": expires_at,
        "expired": expired,
    }


def to_scenario_dto(row: dict[str, Any]) -> dict[str, Any]:
    """Map a scenario row into the console ScenarioDTO."""
    return {
        "id": row["id"],
        "actionId": row["action_id"],
        "name": row["name"],
        "status": int(row["status"]),
        "delayMs": int(row["delay_ms"]),
        "body": row.get("body") or {},
        "enabled": bool(row.get("enabled")),
        "createdAt": row["created_at"],
    }


def to_job_dto(job: dict[str, Any], log_lines: list[str] | None = None) -> dict[str, Any]:
    """Map a PipelineJob dict into the console JobDTO.

    The DTO carries both the console's legacy fields (id/status/mode) and the
    full apk2skill pipeline result (profile, skill, verification, warnings) so
    the Pipeline view and the standalone APK editor consume the same payload.
    """
    stage = str(job.get("stage") or "queued")
    if stage == "complete":
        status = "done"
        result_status = "completed"
    elif stage == "failed":
        status = "failed"
        result_status = "failed"
    elif stage == "queued":
        status = "queued"
        result_status = "queued"
    else:
        status = "running"
        result_status = "processing"

    profile = str(job.get("profile") or "api")
    skip_dynamic = bool(job.get("skip_dynamic", False))
    if skip_dynamic:
        mode = "static"
    elif profile == "uichat":
        mode = "dynamic"
    else:
        mode = "full"

    apk_path = str(job.get("apk_path") or "")
    file_name = Path(apk_path).name if apk_path else ""
    size_bytes = 0
    try:
        if apk_path and Path(apk_path).is_file():
            size_bytes = Path(apk_path).stat().st_size
    except OSError:
        size_bytes = 0

    app_name = str(job.get("package_name") or "").strip() or (
        Path(file_name).stem if file_name else str(job.get("job_id") or "job")
    )

    layer_logs: list[dict[str, Any]] = []
    for line in log_lines or []:
        match = re.match(
            r"\[(\d{2}:\d{2}:\d{2})\]\s+(\S+)\s+stage=(\S+)\s+progress=([\d.]+)(.*)", line
        )
        if match:
            time_part, event, stage_part, progress_part, rest = match.groups()
            layer_logs.append(
                {
                    "ts": now_iso(),
                    "layer": stage_part.split("_")[0].upper(),
                    "level": "error" if event == "failed" else "info",
                    "msg": f"{event} · {stage_part} · {progress_part}{rest}",
                }
            )
        elif line.strip():
            layer_logs.append(
                {"ts": now_iso(), "layer": "PIPELINE", "level": "info", "msg": line.strip()}
            )

    skill_path = job.get("skill_path")
    catalog_path = job.get("catalog_path")
    openapi_path = job.get("openapi_path")
    output_kind = None
    output_name = None
    if skill_path:
        output_kind = "skill"
        output_name = Path(str(skill_path)).parent.name
    elif catalog_path:
        output_kind = "catalog"
        output_name = Path(str(catalog_path)).name
    verified = (
        bool(job.get("skill_verified"))
        if skill_path
        else bool(openapi_path)
    )
    verification = {
        "skillPath": skill_path,
        "catalogPath": catalog_path,
        "openapiPath": openapi_path,
        "verifiedDynamically": bool(job.get("verified_dynamically", False)),
        "aetherCapturePath": job.get("aether_capture_path"),
        "aetherCaptureOk": bool(job.get("aether_capture_ok", False)),
    }
    job_id = str(job.get("job_id") or "")
    elapsed = job.get("elapsed_seconds")
    if elapsed is None:
        elapsed = 0.0

    return {
        "id": job_id,
        "jobId": job_id,
        "job_id": job_id,
        "appId": job.get("app_id") or None,
        "appName": app_name,
        "fileName": file_name,
        "sizeBytes": size_bytes,
        "mode": mode,
        "profile": profile,
        "skipDynamic": skip_dynamic,
        "status": status,
        "resultStatus": result_status,
        "stage": stage,
        "progress": int(round(float(job.get("progress") or 0) * 100)),
        "layerLogs": layer_logs,
        "actionsFound": int(job.get("actions_discovered") or 0),
        "createdAt": ts_to_iso(job.get("started_at")) or now_iso(),
        "finishedAt": ts_to_iso(job.get("completed_at")),
        "elapsedSeconds": float(elapsed),
        "skillId": job.get("skill_id"),
        "skillPath": skill_path,
        "skillVerified": bool(job.get("skill_verified", False)),
        "verified": verified,
        "verifiedDynamically": bool(job.get("verified_dynamically", False)),
        "needsHuman": bool(job.get("needs_human", False)),
        "warnings": list(job.get("warnings") or []),
        "error": job.get("error"),
        "outputKind": output_kind,
        "outputName": output_name,
        "verification": verification,
        "uiFramework": job.get("ui_framework"),
        "launcherActivity": job.get("launcher_activity"),
        "deviceSerial": job.get("device_serial"),
        "catalogPath": catalog_path,
        "openapiPath": openapi_path,
        "harPath": job.get("har_path"),
        "replayReportPath": job.get("replay_report_path"),
        "aetherCapturePath": job.get("aether_capture_path"),
        "aetherCaptureOk": bool(job.get("aether_capture_ok", False)),
        "aetherCapture": job.get("aether_capture"),
    }
