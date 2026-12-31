"""Console REST API — real data plane for the Next.js web console.

Mounted under ``/api`` by ``apps.gateway.src.main``. Every endpoint returns the
same DTO shapes the console UI was built against, backed by the gateway's real
catalogs, executor, audit trail, sessions, jobs and the console SQLite store.
"""

from __future__ import annotations

import json
import mimetypes
import os
import re
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import httpx
from cryptography.fernet import Fernet
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse

from apps.gateway.src.audit import AuditLogger
from apps.gateway.src.console import auth as auth_mod
from apps.gateway.src.console import diff as diff_engine
from apps.gateway.src.console import dto as dto_mod
from apps.gateway.src.console import keys as keys_mod
from apps.gateway.src.console import signals as signals_mod
from apps.gateway.src.console import skills as skills_mod
from apps.gateway.src.console.job_stream import job_event_stream
from apps.gateway.src.console.store import ConsoleStore, now_iso
from apps.gateway.src.executor import ExecutionRequest, Executor
from apps.gateway.src.jobs import JobError, JobManager
from apps.gateway.src.rate_limit import RateLimiter
from apps.gateway.src.session import SessionManager
from packages.core_schema.models.action_catalog import ActionCatalog
from packages.core_schema.models.action_object import ActionObject, EvidenceRef
from packages.openapi_gen.src.generator import (
    OpenAPIGenConfig,
    generate_openapi,
    generate_openapi_yaml,
)

DAMRU_REST = os.environ.get("DAMRU_SERVICE_URL", "http://127.0.0.1:17311")

SENSITIVE_PARAM_NAMES = frozenset(
    {
        "password",
        "passwd",
        "secret",
        "token",
        "access_token",
        "refresh_token",
        "api_key",
        "apikey",
        "authorization",
        "cookie",
        "credential",
        "credentials",
        "cvv",
        "card_number",
        "ssn",
    }
)

DEVICE_PROFILES: list[dict[str, Any]] = [
    {
        "key": "pixel_8_pro",
        "brand": "Google",
        "model": "Pixel 8 Pro",
        "android_version": "14",
        "screen_w": 1344,
        "screen_h": 2992,
        "dpi": 480,
        "ram_gb": 12,
        "cores": 9,
        "gpu": "Mali-G715",
        "tier": "premium",
    },
    {
        "key": "pixel_7",
        "brand": "Google",
        "model": "Pixel 7",
        "android_version": "14",
        "screen_w": 1080,
        "screen_h": 2400,
        "dpi": 420,
        "ram_gb": 8,
        "cores": 8,
        "gpu": "Mali-G710",
        "tier": "premium",
    },
    {
        "key": "samsung_s24_ultra",
        "brand": "Samsung",
        "model": "Galaxy S24 Ultra",
        "android_version": "14",
        "screen_w": 1440,
        "screen_h": 3120,
        "dpi": 505,
        "ram_gb": 12,
        "cores": 8,
        "gpu": "Adreno 750",
        "tier": "premium",
    },
    {
        "key": "samsung_s23",
        "brand": "Samsung",
        "model": "Galaxy S23",
        "android_version": "14",
        "screen_w": 1080,
        "screen_h": 2340,
        "dpi": 425,
        "ram_gb": 8,
        "cores": 8,
        "gpu": "Adreno 740",
        "tier": "premium",
    },
    {
        "key": "xiaomi_14",
        "brand": "Xiaomi",
        "model": "Xiaomi 14",
        "android_version": "14",
        "screen_w": 1200,
        "screen_h": 2670,
        "dpi": 460,
        "ram_gb": 12,
        "cores": 8,
        "gpu": "Adreno 750",
        "tier": "premium",
    },
    {
        "key": "oneplus_12",
        "brand": "OnePlus",
        "model": "OnePlus 12",
        "android_version": "14",
        "screen_w": 1440,
        "screen_h": 3168,
        "dpi": 510,
        "ram_gb": 12,
        "cores": 8,
        "gpu": "Adreno 750",
        "tier": "premium",
    },
    {
        "key": "nothing_phone_2",
        "brand": "Nothing",
        "model": "Phone (2)",
        "android_version": "14",
        "screen_w": 1080,
        "screen_h": 2412,
        "dpi": 394,
        "ram_gb": 12,
        "cores": 8,
        "gpu": "Adreno 730",
        "tier": "standard",
    },
    {
        "key": "motorola_edge_50",
        "brand": "Motorola",
        "model": "Edge 50",
        "android_version": "14",
        "screen_w": 1220,
        "screen_h": 2712,
        "dpi": 446,
        "ram_gb": 12,
        "cores": 8,
        "gpu": "Adreno 735",
        "tier": "standard",
    },
    {
        "key": "oppo_find_x7",
        "brand": "OPPO",
        "model": "Find X7",
        "android_version": "14",
        "screen_w": 1264,
        "screen_h": 2780,
        "dpi": 450,
        "ram_gb": 12,
        "cores": 8,
        "gpu": "Immortalis-G720",
        "tier": "premium",
    },
    {
        "key": "vivo_x100",
        "brand": "Vivo",
        "model": "X100",
        "android_version": "14",
        "screen_w": 1260,
        "screen_h": 2800,
        "dpi": 453,
        "ram_gb": 12,
        "cores": 8,
        "gpu": "Immortalis-G720",
        "tier": "premium",
    },
    {
        "key": "redmi_note_13",
        "brand": "Xiaomi",
        "model": "Redmi Note 13",
        "android_version": "14",
        "screen_w": 1080,
        "screen_h": 2400,
        "dpi": 395,
        "ram_gb": 8,
        "cores": 8,
        "gpu": "Mali-G610",
        "tier": "budget",
    },
    {
        "key": "galaxy_a55",
        "brand": "Samsung",
        "model": "Galaxy A55",
        "android_version": "14",
        "screen_w": 1080,
        "screen_h": 2340,
        "dpi": 390,
        "ram_gb": 8,
        "cores": 8,
        "gpu": "Xclipse 530",
        "tier": "standard",
    },
]


@dataclass
class ConsoleDeps:
    """Runtime dependencies injected by the gateway application."""

    catalogs: dict[str, ActionCatalog]
    catalog_paths: dict[str, Path]
    persist_catalog: Any
    job_manager: JobManager
    session_manager: SessionManager
    audit_logger: AuditLogger
    rate_limiter: RateLimiter
    executor: Executor
    store: ConsoleStore
    data_dir: Path
    skill_registry: Any = None
    auth_manager: Any = None


def _source_ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for", "")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "127.0.0.1"


def _mask_value(value: Any) -> Any:
    if isinstance(value, dict):
        return {
            k: ("***REDACTED***" if k.lower() in SENSITIVE_PARAM_NAMES else _mask_value(v))
            for k, v in value.items()
        }
    if isinstance(value, list):
        return [_mask_value(v) for v in value]
    return value


def _mask_params(params: dict[str, Any], sensitive_names: list[str]) -> dict[str, Any]:
    masked: dict[str, Any] = {}
    sensitive = {n.lower() for n in sensitive_names}
    for key, value in params.items():
        if key.lower() in sensitive or key.lower() in SENSITIVE_PARAM_NAMES:
            masked[key] = "***REDACTED***"
        else:
            masked[key] = _mask_value(value)
    return masked


def _status_text(status: int) -> str:
    return {
        200: "OK",
        201: "Created",
        202: "Accepted",
        204: "No Content",
        400: "Bad Request",
        401: "Unauthorized",
        403: "Forbidden",
        404: "Not Found",
        409: "Conflict",
        422: "Unprocessable Entity",
        429: "Too Many Requests",
        500: "Internal Server Error",
        502: "Bad Gateway",
        503: "Service Unavailable",
    }.get(status, "OK" if status < 400 else "Error")


def _iso_from_iso(value: str | None) -> str | None:
    return value


class ConsoleService:
    """Implements every console endpoint against real gateway state."""

    def __init__(self, deps: ConsoleDeps):
        self.deps = deps
        self.store = deps.store
        self._fernet = self._load_fernet()
        self._ensure_profiles()

    # ── Infrastructure helpers ───────────────────────────────────────────

    def _load_fernet(self) -> Fernet:
        env_key = os.environ.get("GATEWAY_FERNET_KEY", "").strip()
        if env_key:
            return Fernet(env_key.encode("utf-8"))
        key_path = self.deps.data_dir / "console.key"
        if key_path.is_file():
            return Fernet(key_path.read_bytes().strip())
        key = Fernet.generate_key()
        key_path.parent.mkdir(parents=True, exist_ok=True)
        key_path.write_bytes(key)
        return Fernet(key)

    def _ensure_profiles(self) -> None:
        existing = {p["key"] for p in self.store.list_profiles()}
        for profile in DEVICE_PROFILES:
            if profile["key"] not in existing:
                self.store.upsert_profile(profile)

    def _env_key(self) -> str:
        return os.environ.get("GATEWAY_API_KEY", "").strip()

    def _auth_manager(self) -> Any:
        return getattr(self.deps, "auth_manager", None)

    def _authorize(
        self,
        request: Request,
        scope: str,
        path: str,
        *,
        app_id: str | None = None,
        action_name: str | None = None,
        method: str = "",
    ) -> tuple[keys_mod.AuthContext | None, JSONResponse | None]:
        auth_manager = self._auth_manager()
        if (
            auth_manager is not None
            and getattr(auth_manager, "auth_required", False)
        ):
            session = auth_manager.verify_request(request)
            if session is not None:
                return (
                    keys_mod.AuthContext(
                        presented=True,
                        env_matched=True,
                        source_ip=_source_ip(request),
                        scopes=sorted(keys_mod.VALID_SCOPES),
                    ),
                    None,
                )
            if not request.headers.get("x-api-key"):
                return None, JSONResponse(
                    status_code=401,
                    content={
                        "error": "unauthorized",
                        "detail": "Admin login required. Sign in at /login.",
                    },
                )
            auth, error = keys_mod.authorize(
                self.store,
                request.headers.get("x-api-key"),
                scope,
                self._env_key(),
                source_ip=_source_ip(request),
                path=path,
                app_id=app_id,
                action_name=action_name,
                method=method,
            )
            if error is not None:
                status = int(error.pop("status"))
                return auth, JSONResponse(status_code=status, content=error)
            return auth, None
        auth, error = keys_mod.authorize(
            self.store,
            request.headers.get("x-api-key"),
            scope,
            self._env_key(),
            source_ip=_source_ip(request),
            path=path,
            app_id=app_id,
            action_name=action_name,
            method=method,
        )
        if error is not None:
            status = int(error.pop("status"))
            return auth, JSONResponse(status_code=status, content=error)
        return auth, None

    def _authenticate_request(self, request: Request) -> JSONResponse | None:
        """Require a valid admin session or API key without enforcing a scope."""
        auth_manager = self._auth_manager()
        auth_required = bool(
            auth_manager is not None and getattr(auth_manager, "auth_required", False)
        )
        if auth_required:
            if auth_manager is not None and auth_manager.verify_request(request) is not None:
                return None
            presented = request.headers.get("x-api-key")
            if not presented:
                return JSONResponse(
                    status_code=401,
                    content={
                        "error": "unauthorized",
                        "detail": "Admin login required. Sign in at /login.",
                    },
                )
            auth = keys_mod.authenticate(
                self.store, presented, self._env_key(), _source_ip(request)
            )
            if not auth.presented or (not auth.env_matched and auth.key is None):
                return JSONResponse(
                    status_code=401,
                    content={"error": "unauthorized", "detail": "Invalid API key"},
                )
            return None
        if self._env_key():
            presented = request.headers.get("x-api-key")
            auth = keys_mod.authenticate(
                self.store, presented, self._env_key(), _source_ip(request)
            )
            if not auth.presented or (not auth.env_matched and auth.key is None):
                return JSONResponse(
                    status_code=401,
                    content={
                        "error": "unauthorized",
                        "detail": "Missing or invalid X-Api-Key header",
                    },
                )
        return None

    def _find_action(self, action_id: str) -> tuple[ActionCatalog, ActionObject] | None:
        for catalog in self.deps.catalogs.values():
            action = catalog.get_action(action_id)
            if action is not None:
                return catalog, action
        return None

    def _action_dto(self, catalog: ActionCatalog, action: ActionObject) -> dict[str, Any]:
        review = self.store.get_review(action.action_id)
        response = self.store.get_response(action.action_id)
        call_count = self.store.count_action_executions(action.action_id)
        return dto_mod.to_action_dto(
            action, catalog, review=review, response=response, call_count=call_count
        )

    def _app_actions(self, catalog: ActionCatalog) -> list[dict[str, Any]]:
        actions = [self._action_dto(catalog, action) for action in catalog.actions]
        actions.sort(key=lambda a: (-a["confidence"], a["name"]))
        return actions

    def _app_dto(self, catalog: ActionCatalog) -> dict[str, Any]:
        return dto_mod.to_app_dto(catalog, self._app_actions(catalog))

    def _all_action_rows(self) -> list[tuple[ActionCatalog, ActionObject, dict[str, Any]]]:
        rows: list[tuple[ActionCatalog, ActionObject, dict[str, Any]]] = []
        for catalog in self.deps.catalogs.values():
            for action in catalog.actions:
                rows.append((catalog, action, self._action_dto(catalog, action)))
        return rows

    def _catalog_dir(self, app_id: str) -> Path | None:
        path = self.deps.catalog_paths.get(app_id)
        return path.parent if path is not None else None

    def _load_har_entries(self, app_id: str) -> list[dict[str, Any]]:
        directory = self._catalog_dir(app_id)
        if directory is None:
            return []
        har_path = directory / "capture.har"
        if not har_path.is_file():
            return []
        try:
            data = json.loads(har_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return []
        entries = data.get("log", {}).get("entries", [])
        return entries if isinstance(entries, list) else []

    def _traces_for_action(
        self, catalog: ActionCatalog, action: ActionObject
    ) -> list[dict[str, Any]]:
        entries = self._load_har_entries(catalog.app_id)
        if not entries:
            return []
        pattern = self._path_regex(action.url_template)
        traces: list[dict[str, Any]] = []
        for index, entry in enumerate(entries):
            request = entry.get("request", {})
            method = str(request.get("method", "")).upper()
            if method != action.method:
                continue
            url = str(request.get("url", ""))
            parsed = urlparse(url)
            if not pattern.match(parsed.path):
                continue
            headers = {
                h.get("name", ""): h.get("value", "")
                for h in request.get("headers", [])
                if isinstance(h, dict)
            }
            response = entry.get("response", {})
            content = response.get("content", {})
            traces.append(
                {
                    "id": f"{action.action_id}:trace:{index}",
                    "requestUrl": url,
                    "requestHeaders": headers,
                    "responseStatus": int(response.get("status") or 0),
                    "responseTimeMs": int(entry.get("time") or 0),
                    "responseBodySample": str(content.get("text") or ""),
                    "harEntryId": f"har_{index}",
                    "capturedAt": str(entry.get("startedDateTime") or now_iso()),
                }
            )
        return traces

    @staticmethod
    def _path_regex(template: str) -> re.Pattern[str]:
        escaped = re.escape(template)
        escaped = re.sub(r"\\\{[^/}]+\\\}", r"[^/]+", escaped)
        return re.compile(f"^{escaped}$")

    def _resolve_action_url(self, action: ActionObject) -> str:
        path = action.url_template
        for param in action.params:
            if param.location == "path":
                value = param.example if param.example is not None else "1"
                path = path.replace(f"{{{param.name}}}", str(value))
        query = [
            f"{p.name}={p.example if p.example is not None else ''}"
            for p in action.params
            if p.location == "query" and p.example is not None
        ]
        base = action.base_url.rstrip("/")
        url = f"{base}{path if path.startswith('/') else '/' + path}"
        return f"{url}?{'&'.join(query)}" if query else url

    # ── Stats ────────────────────────────────────────────────────────────

    def stats(self) -> dict[str, Any]:
        rows = self._all_action_rows()
        actions = [dto for _, _, dto in rows]
        audits = self.store.audit_executions(
            since=(datetime.now(UTC).replace(microsecond=0) - _timedelta(hours=24)).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            )
        )
        jobs = self.deps.job_manager.list_jobs()
        running_jobs = [
            j for j in jobs if str(j.get("stage")) not in ("complete", "failed", "queued")
        ]

        band_counts = {"high": 0, "medium": 0, "low": 0}
        sources: dict[str, int] = {}
        methods: dict[str, int] = {}
        risks: dict[str, int] = {}
        for action in actions:
            if action["confidence"] >= 0.75:
                band_counts["high"] += 1
            elif action["confidence"] >= 0.4:
                band_counts["medium"] += 1
            else:
                band_counts["low"] += 1
            for source in action["sources"]:
                sources[source] = sources.get(source, 0) + 1
            methods[action["method"]] = methods.get(action["method"], 0) + 1
            for tag in action["riskTags"]:
                risks[tag] = risks.get(tag, 0) + 1

        by_day: dict[str, int] = {}
        today = datetime.now(UTC).date()
        for offset in range(6, -1, -1):
            day = (today - _timedelta(days=offset)).isoformat()
            by_day[day] = 0
        for entry in audits:
            day = str(entry["created_at"])[:10]
            if day in by_day:
                by_day[day] += 1

        grouped: dict[str, dict[str, Any]] = {}
        for entry in audits:
            action_id = entry.get("action_id")
            if not action_id:
                continue
            group = grouped.setdefault(
                action_id,
                {
                    "count": 0,
                    "latency_sum": 0,
                    "last": entry["created_at"],
                    "path": entry.get("path") or "",
                    "method": entry.get("method") or "",
                },
            )
            group["count"] += 1
            group["latency_sum"] += int(entry.get("duration_ms") or 0)
            if entry["created_at"] > group["last"]:
                group["last"] = entry["created_at"]

        action_meta = {dto["id"]: dto for _, _, dto in rows}
        app_names = {
            catalog.app_id: dto_mod.app_name_for(catalog) for catalog in self.deps.catalogs.values()
        }
        top_actions: list[dict[str, Any]] = []
        for action_id, group in sorted(
            grouped.items(), key=lambda item: item[1]["count"], reverse=True
        )[:6]:
            meta = action_meta.get(action_id)
            top_actions.append(
                {
                    "actionId": action_id,
                    "name": meta["name"] if meta else group["path"],
                    "method": meta["method"] if meta else group["method"],
                    "path": meta["path"] if meta else group["path"],
                    "appName": app_names.get(meta["appId"]) if meta else None,
                    "count": group["count"],
                    "avgLatencyMs": round(group["latency_sum"] / group["count"]),
                    "lastCalledAt": group["last"],
                }
            )

        code_groups: dict[str, int] = {}
        for entry in audits:
            bucket = f"{int(entry.get('status_code') or 0) // 100}xx"
            code_groups[bucket] = code_groups.get(bucket, 0) + 1

        total = len(actions)
        return {
            "apps": len(self.deps.catalogs),
            "actions": total,
            "approved": sum(1 for a in actions if a["status"] == "approved"),
            "pending": sum(1 for a in actions if a["status"] == "pending"),
            "rejected": sum(1 for a in actions if a["status"] == "rejected"),
            "dynamicVerified": sum(1 for a in actions if a["dynamicVerified"]),
            "avgConfidence": round(sum(a["confidence"] for a in actions) / total, 2)
            if total
            else 0,
            "riskActions": sum(1 for a in actions if a["riskTags"]),
            "executions24h": len(audits),
            "jobsRunning": len(running_jobs),
            "confidenceHistogram": [
                {"band": "🟢 High (≥0.75)", "count": band_counts["high"]},
                {"band": "🟡 Medium (0.40–0.74)", "count": band_counts["medium"]},
                {"band": "🔴 Low (<0.40)", "count": band_counts["low"]},
            ],
            "sourceBreakdown": [
                {"source": k, "count": v}
                for k, v in sorted(sources.items(), key=lambda i: i[1], reverse=True)
            ],
            "methodBreakdown": [
                {"method": k, "count": v}
                for k, v in sorted(methods.items(), key=lambda i: i[1], reverse=True)
            ],
            "executionsByDay": [{"day": k, "count": v} for k, v in by_day.items()],
            "riskBreakdown": [
                {"tag": k, "count": v}
                for k, v in sorted(risks.items(), key=lambda i: i[1], reverse=True)
            ],
            "topActions": top_actions,
            "errorRates": [
                {"code": k, "count": v}
                for k, v in sorted(code_groups.items(), key=lambda i: i[1], reverse=True)
            ],
        }

    # ── Apps / actions ───────────────────────────────────────────────────

    def list_apps(self) -> list[dict[str, Any]]:
        apps = [self._app_dto(catalog) for catalog in self.deps.catalogs.values()]
        apps.sort(key=lambda a: a["createdAt"], reverse=True)
        return apps

    def get_app(self, app_id: str) -> dict[str, Any] | None:
        catalog = self.deps.catalogs.get(app_id)
        return self._app_dto(catalog) if catalog else None

    def list_app_actions(self, app_id: str, query: dict[str, str]) -> dict[str, Any] | None:
        catalog = self.deps.catalogs.get(app_id)
        if catalog is None:
            return None
        actions = self._app_actions(catalog)
        q = (query.get("q") or "").lower()
        method = query.get("method") or ""
        status = query.get("status") or ""
        source = query.get("source") or ""
        band = query.get("band") or ""
        risk = query.get("risk") or ""

        out = actions
        if q:
            out = [
                a
                for a in out
                if q in " ".join([a["name"], a["path"], a["host"], a["key"], a["summary"]]).lower()
            ]
        if method:
            out = [a for a in out if a["method"] == method]
        if status:
            out = [a for a in out if a["status"] == status]
        if source:
            out = [a for a in out if source in a["sources"]]
        if band == "high":
            out = [a for a in out if a["confidence"] >= 0.75]
        elif band == "medium":
            out = [a for a in out if 0.4 <= a["confidence"] < 0.75]
        elif band == "low":
            out = [a for a in out if a["confidence"] < 0.4]
        if risk:
            out = [a for a in out if risk in a["riskTags"]]

        risk_tags = sorted({tag for a in actions for tag in a["riskTags"]})
        return {"actions": out, "total": len(out), "riskTags": risk_tags}

    def search_actions(self, q: str) -> dict[str, Any]:
        if len(q.strip()) < 2:
            return {"results": []}
        needle = q.strip().lower()
        results: list[dict[str, Any]] = []
        for catalog, _action, dto in self._all_action_rows():
            haystack = " ".join([dto["name"], dto["path"], dto["host"], dto["key"]]).lower()
            if needle in haystack:
                results.append({**dto, "appName": dto_mod.app_name_for(catalog)})
        results.sort(key=lambda a: a["confidence"], reverse=True)
        return {"results": results[:8]}

    def get_action_detail(self, action_id: str) -> dict[str, Any] | None:
        found = self._find_action(action_id)
        if found is None:
            return None
        catalog, action = found
        evidences = [dto_mod.to_evidence_dto(action, i) for i in range(len(action.evidence))]
        traces = self._traces_for_action(catalog, action)
        has_dynamic = any(e.source_type in dto_mod.DYNAMIC_SOURCES for e in action.evidence)
        has_static = any(e.source_type not in dto_mod.DYNAMIC_SOURCES for e in action.evidence) or (
            action.source in ("static", "merged")
        )
        http2xx = any(200 <= t["responseStatus"] < 300 for t in traces)
        derived = signals_mod.derive_input(
            float(action.confidence_score), has_dynamic, has_static, http2xx
        )
        return {
            "action": self._action_dto(catalog, action),
            "evidences": evidences,
            "traces": traces,
            "signals": derived["signals"],
            "signalsExact": derived["exact"],
        }

    def patch_action(
        self, action_id: str, body: dict[str, Any], reviewer: str
    ) -> dict[str, Any] | None:
        found = self._find_action(action_id)
        if found is None:
            return None
        catalog, action = found
        status = body.get("status") or ("approved" if action.approved else "pending")
        if status not in ("approved", "rejected", "pending"):
            raise ValueError("invalid_status")
        notes = body.get("notes")
        self.store.set_review(action_id, status, notes, reviewer)
        action.approved = status == "approved"
        if notes is not None:
            action.notes = str(notes)
        if status == "approved":
            action.approved_by = reviewer
        self.deps.persist_catalog(catalog.app_id)
        if body.get("status"):
            self.store.add_audit(
                event="review",
                method="REVIEW",
                path=action.url_template,
                status_code=200,
                app_id=catalog.app_id,
                action_id=action.action_id,
                action_name=dto_mod.humanize_action_name(action.method, action.url_template),
                params_masked={"status": status},
            )
        return self._action_dto(catalog, action)

    def review_queue(self) -> dict[str, Any]:
        rows = self._all_action_rows()
        pending = [
            {**dto, "appName": dto_mod.app_name_for(catalog)}
            for catalog, _action, dto in rows
            if dto["status"] == "pending"
        ]
        pending.sort(key=lambda a: a["confidence"], reverse=True)
        return {
            "queue": pending,
            "counts": {
                "pending": len(pending),
                "approved": sum(1 for _, _, d in rows if d["status"] == "approved"),
                "rejected": sum(1 for _, _, d in rows if d["status"] == "rejected"),
            },
        }

    def bulk_review(self, body: dict[str, Any], reviewer: str) -> dict[str, Any]:
        status = body.get("status") or "approved"
        if status not in ("approved", "rejected"):
            raise ValueError("invalid_status")
        confidence_min = float(body.get("confidenceMin") or 0.75)
        app_filter = body.get("appId")
        updated = 0
        touched: set[str] = set()
        for catalog in self.deps.catalogs.values():
            if app_filter and catalog.app_id != app_filter:
                continue
            for action in catalog.actions:
                dto = self._action_dto(catalog, action)
                if dto["status"] != "pending" or dto["confidence"] < confidence_min:
                    continue
                self.store.set_review(action.action_id, status, None, reviewer)
                action.approved = status == "approved"
                if status == "approved":
                    action.approved_by = reviewer
                updated += 1
                touched.add(catalog.app_id)
        for app_id in touched:
            self.deps.persist_catalog(app_id)
        self.store.add_audit(
            event="review",
            method="REVIEW",
            path="/review/bulk",
            status_code=200,
            params_masked={"bulk": True, "count": updated, "status": status},
        )
        return {"updated": updated, "status": status}

    # ── Exports ──────────────────────────────────────────────────────────

    def catalog_export(self, app_id: str, include_unapproved: bool) -> dict[str, Any] | None:
        catalog = self.deps.catalogs.get(app_id)
        if catalog is None:
            return None
        actions = []
        for action in sorted(catalog.actions, key=lambda a: a.confidence_score, reverse=True):
            dto = self._action_dto(catalog, action)
            if not include_unapproved and dto["status"] == "rejected":
                continue
            actions.append(
                {
                    "id": action.action_id,
                    "key": dto["key"],
                    "name": dto["name"],
                    "summary": dto["summary"],
                    "method": dto["method"],
                    "url_template": dto["urlTemplate"],
                    "host": dto["host"],
                    "path": dto["path"],
                    "query_template": "&".join(
                        f"{p['name']}={{{p['name']}}}" for p in dto["queryParams"]
                    ),
                    "confidence": {"score": dto["confidence"], "band": dto["confidenceBand"]},
                    "review": {
                        "status": dto["status"],
                        "reviewed_by": dto["reviewedBy"],
                        "reviewed_at": dto["reviewedAt"],
                        "notes": dto["notes"],
                    },
                    "risk_tags": dto["riskTags"],
                    "auth": {"required": dto["authRequired"], "schemes": dto["authSchemes"]},
                    "sources": dto["sources"],
                    "dynamic_verified": dto["dynamicVerified"],
                    "call_count": dto["callCount"],
                    "params": {"path": dto["pathParams"], "query": dto["queryParams"]},
                    "body_schema": dto["bodySchema"],
                    "example_response": {
                        "status": dto["responseStatus"],
                        "body": dto["responseBody"],
                    },
                }
            )
        return {
            "schema_version": "1.0",
            "tool": "shadow-apk-gateway/1.0 (web export)",
            "generated_at": now_iso(),
            "app": {
                "id": catalog.app_id,
                "name": dto_mod.app_name_for(catalog),
                "package": catalog.package_name,
                "version": catalog.version_name,
                "version_code": catalog.version_code,
                "sha256": "",
                "analysis_mode": "full" if catalog.trace_record_count > 0 else "static",
                "analyzers": sorted(
                    {
                        dto_mod.SOURCE_LABELS.get(e.source_type, "static")
                        for a in catalog.actions
                        for e in a.evidence
                    }
                )
                or ["static"],
            },
            "action_count": len(actions),
            "include_unapproved": include_unapproved,
            "actions": actions,
        }

    def spec(self, app_id: str, fmt: str) -> tuple[str, str] | None:
        catalog = self.deps.catalogs.get(app_id)
        if catalog is None:
            return None
        config = OpenAPIGenConfig(
            gateway_base_url=os.environ.get("GATEWAY_PUBLIC_URL", "http://localhost:18473"),
            min_confidence=0.0,
            include_unapproved=True,
        )
        if fmt == "yaml":
            return generate_openapi_yaml(catalog, config), "application/x-yaml; charset=utf-8"
        return json.dumps(
            generate_openapi(catalog, config), indent=2
        ), "application/json; charset=utf-8"

    def har(self, app_id: str) -> dict[str, Any] | None:
        catalog = self.deps.catalogs.get(app_id)
        if catalog is None:
            return None
        directory = self._catalog_dir(app_id)
        har_path = directory / "capture.har" if directory else None
        if har_path is not None and har_path.is_file():
            try:
                data = json.loads(har_path.read_text(encoding="utf-8"))
                log = data.setdefault("log", {})
                log.setdefault("version", "1.2")
                log.setdefault("creator", {"name": "shadow-apk-gateway", "version": "1.0.0"})
                log["comment"] = (
                    f"Frida-captured traffic for {catalog.package_name} "
                    f"v{catalog.version_name}. {len(log.get('entries', []))} entries."
                )
                return data
            except (OSError, json.JSONDecodeError):
                pass
        return {
            "log": {
                "version": "1.2",
                "creator": {"name": "shadow-apk-gateway", "version": "1.0.0"},
                "comment": (
                    f"No dynamic capture available for {catalog.package_name} "
                    f"v{catalog.version_name}."
                ),
                "pages": [],
                "entries": [],
            }
        }

    def postman(self, app_id: str) -> dict[str, Any] | None:
        catalog = self.deps.catalogs.get(app_id)
        if catalog is None:
            return None
        app = self._app_dto(catalog)
        actions = [a for a in self._app_actions(catalog) if a["status"] != "rejected"]
        hosts = sorted({a["host"] for a in actions})
        host_vars = [
            {
                "key": f"host{i + 1}",
                "value": host,
                "type": "string",
                "description": f"Discovered server {i + 1} (from merged static + dynamic evidence)",
            }
            for i, host in enumerate(hosts)
        ]
        items = []
        for action in actions:
            host_index = max(0, hosts.index(action["host"]))
            raw_query = "&".join(
                f"{p['name']}={p['example']}"
                for p in action["queryParams"]
                if p.get("example") not in (None, "")
            )
            url_template = f"{{{{host{host_index + 1}}}}}{action['path']}"
            if raw_query:
                url_template += f"?{raw_query}"
            headers = [{"key": "Accept", "value": "application/json"}]
            if action["method"] != "GET":
                headers.append({"key": "Content-Type", "value": "application/json"})
            if action["authRequired"]:
                headers.append({"key": "Authorization", "value": "Bearer <session-token>"})
            request: dict[str, Any] = {
                "method": action["method"],
                "header": headers,
                "url": {
                    "raw": url_template,
                    "host": f"{{{{host{host_index + 1}}}}}",
                    "path": [seg for seg in action["path"].split("/") if seg],
                    "queryParam": [
                        {
                            "key": p["name"],
                            "value": str(p.get("example") or ""),
                            "description": (
                                f"{'Required' if p['required'] else 'Optional'} "
                                f"({p['type']})"
                            ),
                        }
                        for p in action["queryParams"]
                    ],
                },
                "description": (
                    f"{action['summary']}\n\nx-confidence: {action['confidence']:.2f} "
                    f"({action['confidenceBand']})\nx-sources: {', '.join(action['sources'])}"
                    + (
                        f"\nx-risk-tags: {', '.join(action['riskTags'])}"
                        if action["riskTags"]
                        else ""
                    )
                    + (
                        "\n\nDynamically verified via Frida capture."
                        if action["dynamicVerified"]
                        else ""
                    )
                ),
            }
            if action["method"] != "GET" and action["sampleBody"]:
                request["body"] = {
                    "mode": "raw",
                    "raw": json.dumps(action["sampleBody"], indent=2),
                    "options": {"raw": {"language": "json"}},
                }
            items.append(
                {
                    "name": f"{action['method']} {action['path']} — {action['name']}",
                    "request": request,
                    "response": [],
                    "meta": {
                        "actionKey": action["key"],
                        "confidence": action["confidence"],
                        "status": action["status"],
                    },
                }
            )
        return {
            "info": {
                "name": f"{app['name']} — Shadow Gateway",
                "_postman_id": f"shadow-{catalog.app_id}",
                "description": (
                    f"Reverse-engineered API surface of {catalog.package_name} "
                    f"v{catalog.version_name} (versionCode {catalog.version_code}).\n\n"
                    f"Generated by Shadow APK Gateway — {len(actions)} action"
                    f"{'' if len(actions) == 1 else 's'} from {app['analysisMode']} analysis."
                ),
                "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
                "_exporter": "shadow-apk-gateway/1.0",
            },
            "item": items,
            "variable": host_vars,
        }

    # ── Sessions ─────────────────────────────────────────────────────────

    def list_sessions(self, app_id: str) -> list[dict[str, Any]] | None:
        if app_id not in self.deps.catalogs:
            return None
        return [dto_mod.to_session_dto(row) for row in self.store.list_sessions(app_id)]

    async def create_session(self, app_id: str, body: dict[str, Any]) -> dict[str, Any] | None:
        catalog = self.deps.catalogs.get(app_id)
        if catalog is None:
            return None
        ttl = min(max(int(body.get("ttl_s") or 3600), 300), 86_400)
        tenant_id = str(body.get("tenant_id") or "default")
        credentials = body.get("credentials") or {}
        if not isinstance(credentials, dict):
            credentials = {}
        session = await self.deps.session_manager.start_session(
            app_id=app_id,
            tenant_id=tenant_id,
            credentials={str(k): str(v) for k, v in credentials.items()},
            catalog=catalog,
            executor=self.deps.executor,
        )
        session.expires_at = time.time() + ttl
        self.deps.session_manager._save_store()
        label = str(body.get("label") or f"session-{uuid.uuid4().hex[:5]}")[:60]
        scopes = body.get("scopes") if isinstance(body.get("scopes"), list) else ["*"]
        encrypted = self._fernet.encrypt(
            json.dumps({"session_id": session.session_id, "tenant_id": tenant_id}).encode()
        ).decode()
        expires_at = (
            datetime.fromtimestamp(session.expires_at, UTC).strftime("%Y-%m-%dT%H:%M:%S.")
            + f"{int((session.expires_at % 1) * 1000):03d}Z"
        )
        row = self.store.create_session(
            app_id, label, encrypted, [str(s) for s in scopes], expires_at
        )
        self.store.add_audit(
            event="session",
            method="SESSION",
            path=f"/apps/{app_id}/sessions/start",
            status_code=201,
            duration_ms=12,
            app_id=app_id,
            params_masked={"label": label, "ttl_s": ttl},
        )
        return dto_mod.to_session_dto(row)

    def patch_session(
        self, app_id: str, session_id: str, body: dict[str, Any]
    ) -> dict[str, Any] | None:
        row = self.store.get_session(app_id, session_id)
        if row is None:
            return None
        action = body.get("action") or "rotate"
        ttl = min(max(int(body.get("ttl_s") or 3600), 300), 86_400)
        gateway_session = self.deps.session_manager.get_session_by_id(app_id, session_id)

        if action == "extend":
            new_expiry = _parse_iso(row["expires_at"]) + ttl
            expires_at = _iso_from_epoch(new_expiry)
            updated = self.store.update_session(session_id, {"expires_at": expires_at})
            if gateway_session is not None:
                gateway_session.expires_at = new_expiry
                self.deps.session_manager._save_store()
            self._session_audit(
                app_id, session_id, "session_extend", {"label": row["label"], "ttl_s": ttl}
            )
            return dto_mod.to_session_dto(updated) if updated else None

        if action == "rename":
            label = body.get("label")
            if not label:
                raise ValueError("label_required")
            updated = self.store.update_session(session_id, {"label": str(label)[:60]})
            self._session_audit(app_id, session_id, "session_rename", {"label": str(label)[:60]})
            return dto_mod.to_session_dto(updated) if updated else None

        new_expiry = time.time() + ttl
        encrypted = self._fernet.encrypt(
            json.dumps({"session_id": session_id, "rotated": True, "at": now_iso()}).encode()
        ).decode()
        fields: dict[str, Any] = {
            "encrypted_token": encrypted,
            "expires_at": _iso_from_epoch(new_expiry),
        }
        if isinstance(body.get("scopes"), list):
            fields["scopes"] = [str(s) for s in body["scopes"]]
        updated = self.store.update_session(session_id, fields)
        if gateway_session is not None:
            gateway_session.expires_at = new_expiry
            self.deps.session_manager._save_store()
        self._session_audit(
            app_id,
            session_id,
            "session_rotate",
            {"label": row["label"], "ttl_s": ttl, "token_rotated": True},
        )
        return dto_mod.to_session_dto(updated) if updated else None

    def delete_session(self, app_id: str, session_id: str) -> dict[str, Any] | None:
        row = self.store.get_session(app_id, session_id)
        if row is None:
            return None
        self.deps.session_manager.clear_session(app_id, session_id)
        self.store.delete_session(session_id)
        self._session_audit(
            app_id,
            session_id,
            "session_revoke",
            {"label": row["label"], "revoked": True},
        )
        return {"ok": True, "revoked": session_id}

    def _session_audit(
        self, app_id: str, session_id: str, event: str, params: dict[str, Any]
    ) -> None:
        self.store.add_audit(
            event=event,
            method="SESSION" if event == "session_revoke" else "PATCH",
            path=f"/apps/{app_id}/sessions/{session_id}",
            status_code=200,
            duration_ms=9,
            app_id=app_id,
            params_masked=params,
        )

    # ── Execution ────────────────────────────────────────────────────────

    async def execute_action(
        self, action_id: str, body: dict[str, Any], request: Request
    ) -> JSONResponse:
        found = self._find_action(action_id)
        if found is None:
            return JSONResponse(status_code=404, content={"error": "action_not_found"})
        catalog, action = found
        auth, denied = self._authorize(
            request,
            "execute",
            action.url_template,
            app_id=catalog.app_id,
            action_name=dto_mod.humanize_action_name(action.method, action.url_template),
            method=action.method,
        )
        if denied is not None:
            return denied

        ip = _source_ip(request)
        input_params = body.get("params") if isinstance(body.get("params"), dict) else {}
        body_payload = body.get("body") if isinstance(body.get("body"), dict) else {}

        missing: list[str] = []
        for param in action.params:
            if (
                param.location in ("path", "query")
                and param.required
                and input_params.get(param.name) in (None, "")
            ):
                missing.append(param.name)
            if (
                param.location == "body"
                and param.required
                and body_payload.get(param.name) is None
            ):
                missing.append(f"body.{param.name}")
        if missing and not body.get("force"):
            return JSONResponse(
                status_code=422,
                content={
                    "error": "validation_error",
                    "detail": f"Missing required parameters: {', '.join(missing)}",
                    "missing": missing,
                },
            )

        session_id = body.get("session_id")
        auth_session: dict[str, Any] | None = None
        auth_injected: str | None = None
        tenant_id = str(body.get("tenant_id") or "default")
        if session_id:
            console_session = self.store.get_session(catalog.app_id, str(session_id))
            if console_session is None:
                return JSONResponse(status_code=403, content={"error": "invalid_session"})
            if dto_mod.to_session_dto(console_session)["expired"]:
                return JSONResponse(status_code=403, content={"error": "session_expired"})
            gateway_session = self.deps.session_manager.get_session_by_id(
                catalog.app_id, str(session_id)
            )
            if gateway_session is not None:
                auth_session = {
                    "auth_headers": dict(gateway_session.auth_headers),
                    "cookies": dict(gateway_session.cookies),
                }
                if gateway_session.auth_headers.get("Authorization"):
                    auth_injected = gateway_session.auth_headers["Authorization"][:24] + "…"
                tenant_id = gateway_session.tenant_id
        elif any(str(a) != "none" for a in action.auth_requirements):
            return JSONResponse(
                status_code=401,
                content={
                    "error": "auth_required",
                    "detail": (
                        "This action requires an authenticated session. Start one via "
                        "/apps/{id}/sessions/start and pass session_id."
                    ),
                },
            )

        scenario = None
        if body.get("scenario_id"):
            candidate = self.store.get_scenario(str(body["scenario_id"]))
            if candidate and candidate["action_id"] == action.action_id:
                scenario = candidate
        if scenario is None:
            scenario = self.store.enabled_scenario(action.action_id)

        merged_params = {**input_params, **body_payload}
        sensitive_names = [p.name for p in action.params if p.sensitive]

        if scenario is not None:
            delay_ms = max(0, min(int(scenario["delay_ms"]), 5000))
            if delay_ms:
                import asyncio

                await asyncio.sleep(delay_ms / 1000)
            status = int(scenario["status"])
            result_body = scenario["body"]
            duration_ms = delay_ms
            request_url = self._resolve_action_url(action)
            response_headers = {
                "content-type": "application/json",
                "x-powered-by": "shadow-gateway/1.0",
                "x-shadow-action": dto_mod.action_key(action.method, action.url_template),
                "x-shadow-simulated": "false",
                "x-shadow-scenario": scenario["name"],
            }
            if auth_injected:
                response_headers["x-shadow-auth-injected"] = auth_injected
            self.store.add_audit(
                event="execute",
                method=action.method,
                path=action.url_template,
                status_code=status,
                duration_ms=duration_ms,
                app_id=catalog.app_id,
                action_id=action.action_id,
                action_name=dto_mod.humanize_action_name(action.method, action.url_template),
                source_ip=ip,
                params_masked=_mask_params(merged_params, sensitive_names),
            )
            self.store.set_response(action.action_id, status, result_body)
            return JSONResponse(
                content={
                    "ok": status < 400,
                    "status": status,
                    "statusText": _status_text(status),
                    "durationMs": duration_ms,
                    "url": request_url,
                    "headers": response_headers,
                    "body": result_body,
                    "rateLimit": {
                        "limit": self.deps.rate_limiter.max_requests,
                        "remaining": self.deps.rate_limiter.remaining(
                            catalog.app_id, action.action_id, tenant_id
                        ),
                        "resetInMs": 0,
                    },
                    "meta": {
                        "simulated": False,
                        "authInjected": auth_injected,
                        "sessionId": session_id,
                        "scenario": scenario["name"],
                    },
                }
            )

        try:
            self.deps.rate_limiter.check(catalog.app_id, action.action_id, tenant_id)
        except HTTPException as exc:
            retry_after = (exc.headers or {}).get("Retry-After", "60")
            self.store.add_audit(
                event="rate_limit",
                method=action.method,
                path=action.url_template,
                status_code=429,
                app_id=catalog.app_id,
                action_id=action.action_id,
                action_name=dto_mod.humanize_action_name(action.method, action.url_template),
                source_ip=ip,
            )
            return JSONResponse(
                status_code=429,
                headers={"Retry-After": str(retry_after)},
                content={
                    "error": "rate_limited",
                    "detail": f"Rate limit exceeded. Retry in {retry_after}s.",
                    "rateLimit": {
                        "limit": self.deps.rate_limiter.max_requests,
                        "remaining": 0,
                        "resetInMs": int(retry_after) * 1000,
                    },
                },
            )

        exec_request = ExecutionRequest(
            action=action,
            params=merged_params,
            tenant_id=tenant_id,
        )
        result = await self.deps.executor.execute(exec_request, auth_session)
        if session_id:
            self.deps.session_manager.record_execution(catalog.app_id, tenant_id)

        self.deps.audit_logger.log_execution(
            app_id=catalog.app_id,
            action_id=action.action_id,
            tenant_id=tenant_id,
            request_url=result.request_url or self._resolve_action_url(action),
            response_status=result.status_code,
            latency_ms=result.latency_ms,
            error=result.error,
            sensitive_params=sensitive_names,
            request_headers=result.request_headers,
            request_body=result.request_body,
            correlation_id=result.correlation_id,
        )
        self.store.add_audit(
            event="execute",
            method=action.method,
            path=action.url_template,
            status_code=result.status_code,
            duration_ms=result.latency_ms,
            app_id=catalog.app_id,
            action_id=action.action_id,
            action_name=dto_mod.humanize_action_name(action.method, action.url_template),
            source_ip=ip,
            params_masked=_mask_params(merged_params, sensitive_names),
        )
        self.store.set_response(action.action_id, result.status_code, result.body)

        response_headers = {
            **{str(k): str(v) for k, v in (result.headers or {}).items()},
            "x-powered-by": "shadow-gateway/1.0",
            "x-shadow-action": dto_mod.action_key(action.method, action.url_template),
            "x-shadow-simulated": "false",
        }
        if auth_injected:
            response_headers["x-shadow-auth-injected"] = auth_injected

        return JSONResponse(
            content={
                "ok": result.status_code < 400,
                "status": result.status_code,
                "statusText": _status_text(result.status_code),
                "durationMs": result.latency_ms,
                "url": result.request_url or self._resolve_action_url(action),
                "headers": response_headers,
                "body": result.body,
                "rateLimit": {
                    "limit": self.deps.rate_limiter.max_requests,
                    "remaining": self.deps.rate_limiter.remaining(
                        catalog.app_id, action.action_id, tenant_id
                    ),
                    "resetInMs": 0,
                },
                "meta": {
                    "simulated": False,
                    "authInjected": auth_injected,
                    "sessionId": session_id,
                    "scenario": None,
                },
            }
        )

    async def replay_diff(
        self, action_id: str, body: dict[str, Any], request: Request
    ) -> JSONResponse:
        found = self._find_action(action_id)
        if found is None:
            return JSONResponse(status_code=404, content={"error": "action_not_found"})
        catalog, action = found
        _auth, denied = self._authorize(
            request,
            "execute",
            action.url_template,
            app_id=catalog.app_id,
            action_name=dto_mod.humanize_action_name(action.method, action.url_template),
            method=action.method,
        )
        if denied is not None:
            return denied

        traces = self._traces_for_action(catalog, action)
        if not traces:
            return JSONResponse(
                status_code=409,
                content={
                    "error": "no_trace",
                    "detail": "This action has no captured HAR trace. Run dynamic analysis first.",
                },
            )
        trace = traces[-1]

        input_params = body.get("params") if isinstance(body.get("params"), dict) else {}
        captured_url = urlparse(trace["requestUrl"])
        segments = [s for s in captured_url.path.split("/") if s]
        template_segments = [s for s in action.url_template.split("/") if s]
        for index, segment in enumerate(template_segments):
            match = re.fullmatch(r"\{([^}]+)\}", segment)
            if match and match.group(1) not in input_params and index < len(segments):
                input_params[match.group(1)] = segments[index]
        for key, values in parse_qs(captured_url.query).items():
            if key not in input_params and values:
                input_params[key] = values[0]

        result = await self.deps.executor.execute(
            ExecutionRequest(action=action, params=input_params, tenant_id="default")
        )

        captured_parsed: Any = None
        parsed = False
        try:
            captured_parsed = json.loads(trace["responseBodySample"])
            parsed = isinstance(captured_parsed, (dict, list))
        except (TypeError, ValueError):
            parsed = False

        captured_keys = diff_engine.json_keys(captured_parsed) if parsed else []
        replayed_keys = (
            diff_engine.json_keys(result.body)
            if parsed and isinstance(result.body, (dict, list))
            else []
        )
        missing_keys = [k for k in captured_keys if k not in replayed_keys]
        new_keys = [k for k in replayed_keys if k not in captured_keys]
        jac = diff_engine.jaccard(captured_keys, replayed_keys) if parsed else 1.0
        status_match = trace["responseStatus"] == result.status_code
        verdict = diff_engine.diff_verdict(
            status_match=status_match,
            status_from=trace["responseStatus"],
            status_to=result.status_code,
            jaccard_score=jac,
            missing_keys=missing_keys,
            parsed=parsed,
        )

        self.store.add_audit(
            event="replay",
            method=action.method,
            path=action.url_template,
            status_code=result.status_code,
            duration_ms=result.latency_ms,
            app_id=catalog.app_id,
            action_id=action.action_id,
            action_name=dto_mod.humanize_action_name(action.method, action.url_template),
            source_ip=_source_ip(request),
            params_masked={"har_entry": trace["harEntryId"], "verdict": verdict},
        )
        self.store.set_response(action.action_id, result.status_code, result.body)

        return JSONResponse(
            content={
                "trace": {
                    "requestUrl": trace["requestUrl"],
                    "responseStatus": trace["responseStatus"],
                    "responseTimeMs": trace["responseTimeMs"],
                    "responseBodySample": trace["responseBodySample"],
                    "harEntryId": trace["harEntryId"],
                    "capturedAt": trace["capturedAt"],
                },
                "replay": {
                    "status": result.status_code,
                    "durationMs": result.latency_ms,
                    "body": result.body,
                },
                "diff": {
                    "statusMatch": status_match,
                    "statusFrom": trace["responseStatus"],
                    "statusTo": result.status_code,
                    "jaccard": jac,
                    "capturedKeys": captured_keys,
                    "replayedKeys": replayed_keys,
                    "missingKeys": missing_keys,
                    "newKeys": new_keys,
                    "latencyDeltaMs": result.latency_ms - trace["responseTimeMs"],
                    "verdict": verdict,
                    "parsed": parsed,
                },
            }
        )

    # ── Scenarios ────────────────────────────────────────────────────────

    def list_scenarios(self, action_id: str) -> list[dict[str, Any]] | None:
        if self._find_action(action_id) is None:
            return None
        return [dto_mod.to_scenario_dto(row) for row in self.store.list_scenarios(action_id)]

    def create_scenario(
        self, action_id: str, body: dict[str, Any], request: Request
    ) -> JSONResponse:
        found = self._find_action(action_id)
        if found is None:
            return JSONResponse(status_code=404, content={"error": "action_not_found"})
        catalog, action = found
        _auth, denied = self._authorize(
            request,
            "review",
            f"/api/actions/{action_id}/scenarios",
            app_id=catalog.app_id,
            action_name=dto_mod.humanize_action_name(action.method, action.url_template),
            method="POST",
        )
        if denied is not None:
            return denied
        name = str(body.get("name") or "").strip()
        if not name:
            return JSONResponse(
                status_code=422,
                content={"error": "validation_error", "detail": "Scenario name is required"},
            )
        status = int(body["status"]) if isinstance(body.get("status"), (int, float)) else 200
        delay = max(0, min(5000, int(body.get("delayMs") or 0)))
        created = self.store.create_scenario(
            action_id,
            name[:80],
            status,
            delay,
            body.get("body") if body.get("body") is not None else {},
            bool(body.get("enabled")),
        )
        return JSONResponse(status_code=201, content=dto_mod.to_scenario_dto(created))

    def patch_scenario(
        self, scenario_id: str, body: dict[str, Any], request: Request
    ) -> JSONResponse:
        scenario = self.store.get_scenario(scenario_id)
        if scenario is None:
            return JSONResponse(status_code=404, content={"error": "scenario_not_found"})
        found = self._find_action(scenario["action_id"])
        app_id = found[0].app_id if found else None
        action_name = (
            dto_mod.humanize_action_name(found[1].method, found[1].url_template) if found else ""
        )
        _auth, denied = self._authorize(
            request,
            "review",
            f"/api/scenarios/{scenario_id}",
            app_id=app_id,
            action_name=action_name,
            method="PATCH",
        )
        if denied is not None:
            return denied
        fields: dict[str, Any] = {}
        if isinstance(body.get("name"), str) and body["name"].strip():
            fields["name"] = body["name"].strip()[:80]
        if isinstance(body.get("status"), (int, float)):
            fields["status"] = int(body["status"])
        if isinstance(body.get("delayMs"), (int, float)):
            fields["delay_ms"] = max(0, min(5000, int(body["delayMs"])))
        if "body" in body:
            fields["body"] = body["body"]
        if isinstance(body.get("enabled"), bool):
            fields["enabled"] = body["enabled"]
        updated = self.store.update_scenario(scenario_id, fields)
        return JSONResponse(content=dto_mod.to_scenario_dto(updated or scenario))

    def delete_scenario(self, scenario_id: str, request: Request) -> JSONResponse:
        scenario = self.store.get_scenario(scenario_id)
        if scenario is None:
            return JSONResponse(status_code=404, content={"error": "scenario_not_found"})
        found = self._find_action(scenario["action_id"])
        app_id = found[0].app_id if found else None
        action_name = (
            dto_mod.humanize_action_name(found[1].method, found[1].url_template) if found else ""
        )
        _auth, denied = self._authorize(
            request,
            "review",
            f"/api/scenarios/{scenario_id}",
            app_id=app_id,
            action_name=action_name,
            method="DELETE",
        )
        if denied is not None:
            return denied
        self.store.delete_scenario(scenario_id)
        return JSONResponse(content={"ok": True})

    # ── Audit ────────────────────────────────────────────────────────────

    def list_audit(self, event: str, app_id: str, limit: int) -> dict[str, Any]:
        rows = self.store.list_audit(event=event or None, app_id=app_id or None, limit=limit)
        return {"logs": [dto_mod.to_audit_dto(r) for r in rows], "total": len(rows)}

    def add_audit(self, body: dict[str, Any]) -> dict[str, Any]:
        entry = self.store.add_audit(
            event=str(body.get("event") or "execute"),
            method=str(body.get("method") or ""),
            path=str(body.get("path") or ""),
            status_code=int(body.get("statusCode") or 200),
            duration_ms=int(body.get("durationMs") or 0),
            app_id=body.get("appId"),
            action_id=body.get("actionId"),
            action_name=str(body.get("actionName") or ""),
            source_ip=str(body.get("sourceIp") or "127.0.0.1"),
            params_masked=body.get("paramsMasked")
            if isinstance(body.get("paramsMasked"), dict)
            else {},
        )
        return dto_mod.to_audit_dto(entry)

    # ── Analytics ────────────────────────────────────────────────────────

    def analytics(self, window: str) -> dict[str, Any]:
        window_ms = (
            24 * 3600_000
            if window == "24h"
            else 7 * 24 * 3600_000
            if window == "7d"
            else 365 * 24 * 3600_000
        )
        now_ms = int(time.time() * 1000)
        from_ms = now_ms - window_ms
        prev_from_ms = from_ms - window_ms

        def iso(ms: int) -> str:
            return _iso_from_epoch(ms / 1000)

        execs = self.store.audit_executions(since=iso(from_ms))
        prev_execs = self.store.audit_executions(since=iso(prev_from_ms), until=iso(from_ms))
        jobs = self.deps.job_manager.list_jobs()
        keys = self.store.list_keys()
        apps = self.list_apps()
        app_names = {a["id"]: a["name"] for a in apps}
        action_meta = {dto["id"]: dto for _, _, dto in self._all_action_rows()}

        def percentile(sorted_values: list[int], p: float) -> int:
            if not sorted_values:
                return 0
            idx = min(
                len(sorted_values) - 1, max(0, int(-(-p / 100 * len(sorted_values) // 1)) - 1)
            )
            return sorted_values[max(0, idx)]

        compare: dict[str, Any] | None = None
        if window != "all":
            prev_durations = sorted(int(e["duration_ms"]) for e in prev_execs)
            prev_errors = sum(1 for e in prev_execs if int(e["status_code"]) >= 400)
            compare = {
                "label": f"previous {window}",
                "executions": len(prev_execs),
                "errorRate": round(prev_errors / len(prev_execs) * 100) if prev_execs else 0,
                "avgLatencyMs": round(sum(prev_durations) / len(prev_durations))
                if prev_durations
                else 0,
                "p90LatencyMs": percentile(prev_durations, 90),
                "uniquePaths": len({e["path"] for e in prev_execs}),
            }

        durations = sorted(int(e["duration_ms"]) for e in execs)
        errors = sum(1 for e in execs if int(e["status_code"]) >= 400)
        avg_latency = round(sum(durations) / len(durations)) if durations else 0
        p90 = percentile(durations, 90)

        hour_counts = [0] * 24
        for entry in execs:
            hour = datetime.fromisoformat(str(entry["created_at"]).replace("Z", "+00:00")).hour
            hour_counts[hour] += 1
        busiest_idx = hour_counts.index(max(hour_counts)) if execs else -1
        trend_pct = (
            round((len(execs) - len(prev_execs)) / len(prev_execs) * 100) if prev_execs else None
        )

        hourly: list[dict[str, Any]] = []
        bucket_count = 24 if window == "24h" else 28 if window == "7d" else 30
        bucket_ms = window_ms / bucket_count
        for i in range(bucket_count - 1, -1, -1):
            end = now_ms - i * bucket_ms
            start = end - bucket_ms
            dt = datetime.fromtimestamp(start / 1000, UTC)
            if window == "24h":
                label = f"{dt.hour:02d}:00"
            elif window == "7d":
                label = f"{dt.strftime('%m-%d')} {dt.hour:02d}h"
            else:
                label = dt.strftime("%m-%d")
            hourly.append({"bucket": iso(int(start)), "label": label, "count": 0, "errors": 0})
        for entry in execs:
            ts = _parse_iso_ms(str(entry["created_at"]))
            idx = int((ts - from_ms) // bucket_ms)
            if 0 <= idx < bucket_count:
                hourly[idx]["count"] += 1
                if int(entry["status_code"]) >= 400:
                    hourly[idx]["errors"] += 1

        by_action: dict[str, dict[str, Any]] = {}
        for entry in execs:
            action_id = (
                entry.get("action_id") or f"__path:{entry.get('method')} {entry.get('path')}"
            )
            group = by_action.setdefault(
                action_id,
                {
                    "durs": [],
                    "errors": 0,
                    "path": entry.get("path") or "",
                    "method": entry.get("method") or "",
                },
            )
            group["durs"].append(int(entry["duration_ms"]))
            if int(entry["status_code"]) >= 400:
                group["errors"] += 1
        top_entries = sorted(
            by_action.items(), key=lambda item: len(item[1]["durs"]), reverse=True
        )[:8]
        latency_by_action = []
        for action_id, group in top_entries:
            sorted_durs = sorted(group["durs"])
            meta = action_meta.get(action_id)
            latency_by_action.append(
                {
                    "actionId": None if action_id.startswith("__path:") else action_id,
                    "name": meta["name"] if meta else group["path"],
                    "method": meta["method"] if meta else group["method"],
                    "path": meta["path"] if meta else group["path"],
                    "appName": app_names.get(meta["appId"]) if meta else None,
                    "count": len(sorted_durs),
                    "p50": percentile(sorted_durs, 50),
                    "p90": percentile(sorted_durs, 90),
                    "max": sorted_durs[-1] if sorted_durs else 0,
                    "avg": round(sum(sorted_durs) / len(sorted_durs)),
                    "errors": group["errors"],
                }
            )

        codes: dict[str, int] = {}
        for entry in execs:
            bucket = f"{int(entry['status_code']) // 100}xx"
            codes[bucket] = codes.get(bucket, 0) + 1
        status_breakdown = [
            {"code": k, "count": v}
            for k, v in sorted(codes.items(), key=lambda i: i[1], reverse=True)
        ]

        by_app: dict[str, dict[str, int]] = {}
        for entry in execs:
            app_id = entry.get("app_id")
            if not app_id:
                continue
            group = by_app.setdefault(app_id, {"count": 0, "latency_sum": 0, "errors": 0})
            group["count"] += 1
            group["latency_sum"] += int(entry["duration_ms"])
            if int(entry["status_code"]) >= 400:
                group["errors"] += 1
        total_exec = len(execs) or 1
        app_share = sorted(
            [
                {
                    "appId": app_id,
                    "name": app_names.get(app_id, app_id),
                    "executions": group["count"],
                    "sharePct": round(group["count"] / total_exec * 100),
                    "avgLatencyMs": round(group["latency_sum"] / group["count"]),
                    "errorRate": round(group["errors"] / group["count"] * 100),
                }
                for app_id, group in by_app.items()
            ],
            key=lambda a: a["executions"],
            reverse=True,
        )

        heatmap: list[dict[str, Any]] = []
        day_maps: dict[str, list[int]] = {}
        today = datetime.now(UTC).date()
        for offset in range(6, -1, -1):
            day = (today - _timedelta(days=offset)).isoformat()
            day_maps[day] = [0] * 24
        for entry in execs:
            dt = datetime.fromisoformat(str(entry["created_at"]).replace("Z", "+00:00"))
            day = dt.date().isoformat()
            if day in day_maps:
                day_maps[day][dt.hour] += 1
        for day, hours in day_maps.items():
            weekday = datetime.fromisoformat(day).strftime("%a")
            heatmap.append({"day": day, "weekday": weekday, "hours": hours})

        modes: dict[str, dict[str, int]] = {}
        for job in jobs:
            stage = str(job.get("stage") or "")
            if stage in ("running", "queued"):
                continue
            mode = "dynamic" if str(job.get("profile") or "api") == "uichat" else "full"
            group = modes.setdefault(mode, {"jobs": 0, "ok": 0, "dur_sum": 0, "actions_sum": 0})
            group["jobs"] += 1
            if stage == "complete":
                group["ok"] += 1
            if job.get("started_at") and job.get("completed_at"):
                group["dur_sum"] += int(job["completed_at"] - job["started_at"])
            group["actions_sum"] += int(job.get("actions_discovered") or 0)
        pipeline = [
            {
                "mode": mode,
                "jobs": group["jobs"],
                "successRate": round(group["ok"] / group["jobs"] * 100) if group["jobs"] else 0,
                "avgDurationSec": round(group["dur_sum"] / group["jobs"]) if group["jobs"] else 0,
                "avgActionsFound": round(group["actions_sum"] / group["jobs"])
                if group["jobs"]
                else 0,
            }
            for mode, group in modes.items()
        ]

        key_usage = [
            {
                "name": k["name"],
                "prefix": k["prefix"],
                "callCount": int(k.get("call_count") or 0),
                "active": not k.get("revoked_at"),
            }
            for k in sorted(keys, key=lambda k: int(k.get("call_count") or 0), reverse=True)[:6]
        ]

        insights: list[dict[str, str]] = []
        if trend_pct is not None:
            insights.append(
                {
                    "kind": "good" if trend_pct >= 0 else "info",
                    "icon": "trending-up" if trend_pct >= 0 else "trending-down",
                    "text": (
                        f"Traffic {'up' if trend_pct >= 0 else 'down'} {abs(trend_pct)}% "
                        f"vs the previous {window}."
                    ),
                }
            )
        if execs:
            err_rate = round(errors / len(execs) * 100)
            insights.append(
                {
                    "kind": "warn" if err_rate > 15 else "info" if err_rate > 0 else "good",
                    "icon": "alert" if err_rate > 15 else "shield",
                    "text": (
                        "Zero gateway errors in this window — all replays healthy."
                        if err_rate == 0
                        else (
                            f"Error rate {err_rate}% ({errors}/{len(execs)}) across "
                            f"{len(status_breakdown)} status classes."
                        )
                    ),
                }
            )
            slow = sorted(latency_by_action, key=lambda a: a["p90"], reverse=True)
            if slow and slow[0]["p90"] > 0:
                insights.append(
                    {
                        "kind": "warn" if slow[0]["p90"] > 800 else "info",
                        "icon": "timer",
                        "text": (
                            f"Slowest endpoint: {slow[0]['method']} {slow[0]['path']} at p90 "
                            f"{slow[0]['p90']}ms (max {slow[0]['max']}ms)."
                        ),
                    }
                )
            if busiest_idx >= 0:
                insights.append(
                    {
                        "kind": "info",
                        "icon": "clock",
                        "text": (
                            f"Busiest hour of day: {busiest_idx:02d}:00–"
                            f"{(busiest_idx + 1) % 24:02d}:00 with "
                            f"{hour_counts[busiest_idx]} calls."
                        ),
                    }
                )
            if len(app_share) > 1:
                insights.append(
                    {
                        "kind": "info",
                        "icon": "layers",
                        "text": (
                            f"{app_share[0]['name']} dominates traffic with "
                            f"{app_share[0]['sharePct']}% of executions across "
                            f"{len(app_share)} active apps."
                        ),
                    }
                )
        else:
            insights.append(
                {
                    "kind": "info",
                    "icon": "sparkles",
                    "text": (
                        "No executions in this window yet — run an action from the "
                        "Apps & Actions explorer."
                    ),
                }
            )

        return {
            "window": window,
            "from": iso(from_ms),
            "summary": {
                "executions": len(execs),
                "errorRate": round(errors / len(execs) * 100) if execs else 0,
                "avgLatencyMs": avg_latency,
                "p90LatencyMs": p90,
                "uniquePaths": len({e["path"] for e in execs}),
                "executionsPrev": len(prev_execs),
                "trendPct": trend_pct,
                "busiestHour": f"{busiest_idx:02d}:00" if busiest_idx >= 0 else None,
            },
            "compare": compare,
            "hourly": hourly,
            "latencyByAction": latency_by_action,
            "statusBreakdown": status_breakdown,
            "appShare": app_share,
            "heatmap": heatmap,
            "pipeline": pipeline,
            "keyUsage": key_usage,
            "insights": insights,
        }

    # ── Diff ─────────────────────────────────────────────────────────────

    def diff(self, left_id: str, right_id: str) -> tuple[dict[str, Any] | None, str | None]:
        left = self.deps.catalogs.get(left_id)
        right = self.deps.catalogs.get(right_id)
        if left is None or right is None:
            return None, "app_not_found"
        left_app = self._app_dto(left)
        right_app = self._app_dto(right)
        return (
            diff_engine.build_diff(
                {
                    "id": left.app_id,
                    "name": left_app["name"],
                    "packageName": left.package_name,
                    "version": left.version_name,
                },
                {
                    "id": right.app_id,
                    "name": right_app["name"],
                    "packageName": right.package_name,
                    "version": right.version_name,
                },
                self._app_actions(left),
                self._app_actions(right),
            ),
            None,
        )

    def diff_matrix(self) -> dict[str, Any]:
        apps = self.list_apps()
        actions_by_app = {
            catalog.app_id: self._app_actions(catalog) for catalog in self.deps.catalogs.values()
        }
        return diff_engine.build_matrix(apps, actions_by_app)

    # ── Keys ─────────────────────────────────────────────────────────────

    def list_keys(self) -> dict[str, Any]:
        usage = self.store.usage_by_key()
        keys = []
        for row in self.store.list_keys():
            keys.append(
                {
                    **keys_mod.serialize_key(row),
                    "usage": usage.get(
                        row["id"],
                        {"requests": 0, "promptTokens": 0, "completionTokens": 0, "totalTokens": 0},
                    ),
                }
            )
        total_usage = {
            "requests": sum(u["requests"] for u in usage.values()),
            "promptTokens": sum(u["promptTokens"] for u in usage.values()),
            "completionTokens": sum(u["completionTokens"] for u in usage.values()),
            "totalTokens": sum(u["totalTokens"] for u in usage.values()),
        }
        return {
            "keys": keys,
            "envKeyRequired": bool(self._env_key()),
            "totalUsage": total_usage,
        }

    def create_key(self, body: dict[str, Any], request: Request) -> JSONResponse:
        _auth, denied = self._authorize(request, "admin", "/api/keys", method="POST")
        if denied is not None:
            return denied
        name = str(body.get("name") or "").strip() or "unnamed-key"
        scopes = body.get("scopes")
        if not isinstance(scopes, list) or not scopes:
            scopes = ["execute", "read"]
        raw, prefix, key_hash = keys_mod.generate_key()
        created = self.store.create_key(name, prefix, key_hash, [str(s) for s in scopes])
        self.store.add_audit(
            event="auth",
            method="POST",
            path="/api/keys",
            status_code=201,
            action_name=f"api-key:{name}",
            params_masked={"name": name, "scopes": scopes},
        )
        return JSONResponse(
            status_code=201,
            content={"key": keys_mod.serialize_key(created), "secret": raw},
        )

    def revoke_key(self, key_id: str, request: Request) -> JSONResponse:
        _auth, denied = self._authorize(request, "admin", f"/api/keys/{key_id}", method="DELETE")
        if denied is not None:
            return denied
        existing = self.store.get_key(key_id)
        if existing is None:
            return JSONResponse(status_code=404, content={"error": "key_not_found"})
        if existing.get("revoked_at"):
            return JSONResponse(status_code=409, content={"error": "already_revoked"})
        updated = self.store.revoke_key(key_id)
        self.store.add_audit(
            event="auth",
            method="DELETE",
            path=f"/api/keys/{key_id}",
            status_code=200,
            action_name=f"api-key:{existing['name']}",
            params_masked={"revoked": existing["prefix"]},
        )
        return JSONResponse(content={"key": keys_mod.serialize_key(updated or existing)})

    def verify_key(self, body: dict[str, Any]) -> dict[str, Any]:
        raw = str(body.get("key") or "")
        required_scope = body.get("requiredScope")
        auth = keys_mod.authenticate(self.store, raw, self._env_key())
        if not auth.presented or (not auth.env_matched and auth.key is None):
            return {"ok": False, "error": "invalid_api_key", "scopes": []}
        if required_scope and required_scope not in auth.scopes:
            return {
                "ok": False,
                "error": "scope_denied",
                "scopes": auth.scopes,
                "requiredScope": required_scope,
            }
        return {
            "ok": True,
            "scopes": auth.scopes,
            "envMatched": auth.env_matched,
            "key": {
                "id": auth.key["id"] if auth.key else "env",
                "name": auth.key["name"] if auth.key else "env-key",
                "scopes": auth.scopes,
                "isEnvKey": auth.env_matched,
            },
        }

    def meter_key_usage(self, body: dict[str, Any]) -> dict[str, Any]:
        key_row: dict[str, Any] | None = None
        if body.get("keyId"):
            key_row = self.store.get_key(str(body["keyId"]))
        elif body.get("key"):
            key_row = self.store.get_key_by_hash(keys_mod.hash_key(str(body["key"])))
        usage = body.get("usage") if isinstance(body.get("usage"), dict) else {}
        keys_mod.meter_usage(self.store, key_row, usage)
        return {"ok": True}

    # ── Jobs ─────────────────────────────────────────────────────────────

    def list_jobs(self) -> list[dict[str, Any]]:
        jobs = self.deps.job_manager.list_jobs()
        out = []
        for job in jobs:
            job_id = str(job.get("job_id") or "")
            log_text = self.deps.job_manager.get_log(job_id) if job_id else ""
            out.append(dto_mod.to_job_dto(job, log_text.splitlines() if log_text else []))
        out.sort(key=lambda j: j["createdAt"], reverse=True)
        return out

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        job = self.deps.job_manager.get(job_id)
        if job is None:
            return None
        log_text = self.deps.job_manager.get_log(job_id)
        return dto_mod.to_job_dto(job.to_dict(), log_text.splitlines() if log_text else [])

    def job_result(self, job_id: str) -> dict[str, Any] | None:
        """Return the browser-compatible pipeline result for *job_id*."""
        try:
            return self.deps.job_manager.result(job_id)
        except JobError:
            return None

    def job_log(self, job_id: str) -> str | None:
        """Return the captured log for *job_id*, or None when unknown."""
        if self.deps.job_manager.get(job_id) is None:
            return None
        return self.deps.job_manager.get_log(job_id)

    def job_artifact(self, job_id: str) -> bytes | None:
        """Return the ZIP artifact for *job_id*, or None when unavailable."""
        try:
            return self.deps.job_manager.artifact_zip(job_id)
        except JobError:
            return None

    def job_artifact_file(self, job_id: str, relative_path: str) -> Path | None:
        """Return one file from a job output directory, or None when unavailable."""
        try:
            return self.deps.job_manager.artifact_file(job_id, relative_path)
        except (JobError, ValueError):
            return None

    # ── Runtime skills (apk2skill) ───────────────────────────────────────

    def _skill_registry(self) -> Any:
        return getattr(self.deps, "skill_registry", None)

    def list_skills(self) -> list[dict[str, Any]]:
        registry = self._skill_registry()
        if registry is None:
            return []
        out: list[dict[str, Any]] = []
        for item in registry.list():
            skill_id = str(item.get("skill_id") or "")
            spec = registry.get(skill_id)
            if spec is None:
                continue
            out.append(skills_mod.skill_summary(spec, item.get("path")))
        out.sort(key=lambda s: s["skillId"])
        return out

    def get_skill(self, skill_id: str) -> dict[str, Any] | None:
        registry = self._skill_registry()
        if registry is None:
            return None
        spec = registry.get(skill_id)
        if spec is None:
            return None
        return spec.model_dump(mode="json")

    def skill_markdown(self, skill_id: str) -> str | None:
        registry = self._skill_registry()
        if registry is None:
            return None
        return registry.markdown(skill_id)

    def skill_mcp(self, skill_id: str, device_serial: str | None = None) -> dict[str, Any] | None:
        registry = self._skill_registry()
        if registry is None:
            return None
        spec = registry.get(skill_id)
        if spec is None:
            return None
        return skills_mod.build_mcp_payload(spec, registry.skills_dir, device_serial)

    def app_skill_markdown(self, app_id: str) -> str | None:
        registry = self._skill_registry()
        if registry is None:
            return None
        catalog = self.deps.catalogs.get(app_id)
        if catalog is None:
            return None
        spec = registry.resolve_by_package(catalog.package_name)
        if spec is None:
            return None
        return registry.markdown(spec.frontmatter.skill_id)

    def verify_skill(
        self,
        skill_id: str,
        *,
        static_only: bool = True,
        device_serial: str | None = None,
    ) -> tuple[dict[str, Any] | None, str | None]:
        """Verify a compiled skill; returns (report, error)."""
        registry = self._skill_registry()
        if registry is None:
            return None, "skill_registry_unavailable"
        spec = registry.get(skill_id)
        if spec is None:
            return None, "skill_not_found"
        from apps.analyzer.src.ui_device import DeviceError, create_device
        from apps.gateway.src.skill_compiler import verify_skill as verify_skill_fn

        device = None
        if not static_only:
            try:
                device = create_device(device_serial)
            except DeviceError as exc:
                return None, str(exc)
        report = verify_skill_fn(spec, device, static_only=static_only or device is None)
        return skills_mod.verification_dto(report), None

    async def submit_job(self, request: Request) -> JSONResponse:
        _auth, denied = self._authorize(request, "execute", "/api/jobs", method="PIPELINE")
        if denied is not None:
            return denied
        content_type = request.headers.get("content-type", "")
        try:
            if "multipart/form-data" in content_type:
                form = await request.form()
                upload = form.get("apk") or form.get("apk_file") or form.get("file")
                if upload is None or not hasattr(upload, "read"):
                    return JSONResponse(
                        status_code=400,
                        content={
                            "error": "invalid_file",
                            "detail": "apk file required (multipart field 'apk' or 'apk_file')",
                        },
                    )
                data = await upload.read()
                filename = getattr(upload, "filename", "upload.apk") or "upload.apk"
                webhook_url = form.get("webhook_url")
                device_serial = form.get("device_serial")
                vision_model = form.get("vision_model")
                job = await self.deps.job_manager.submit_upload(
                    data,
                    filename,
                    profile=str(form.get("profile") or "api"),
                    skip_dynamic=str(form.get("skip_dynamic") or "").lower() in ("1", "true"),
                    skip_review=str(form.get("skip_review") or "").lower() in ("1", "true"),
                    webhook_url=str(webhook_url) if webhook_url else None,
                    device_serial=str(device_serial) if device_serial else None,
                    vision_model=str(vision_model) if vision_model else None,
                )
            else:
                body = await request.json()
                if not isinstance(body, dict):
                    body = {}
                apk_path = body.get("apk_path")
                apk_url = body.get("apk_url")
                if not apk_path and not apk_url:
                    return JSONResponse(
                        status_code=400,
                        content={
                            "error": "invalid_body",
                            "detail": (
                                "Provide an APK upload (multipart field 'apk' or 'apk_file'), "
                                "apk_path, or apk_url"
                            ),
                        },
                    )
                job = await self.deps.job_manager.submit(
                    apk_path=apk_path,
                    apk_url=apk_url,
                    skip_dynamic=bool(body.get("skip_dynamic")),
                    skip_review=bool(body.get("skip_review")),
                    profile=str(body.get("profile") or "api"),
                    device_serial=body.get("device_serial"),
                    vision_model=body.get("vision_model"),
                )
        except JobError as exc:
            return JSONResponse(
                status_code=400, content={"error": "job_rejected", "detail": str(exc)}
            )
        except Exception as exc:  # pragma: no cover - defensive
            return JSONResponse(
                status_code=500, content={"error": "job_failed", "detail": str(exc)}
            )
        dto = self.get_job(job.job_id) or dto_mod.to_job_dto(job.to_dict(), [])
        return JSONResponse(status_code=202, content=dto)

    async def cancel_job(self, job_id: str) -> JSONResponse:
        job = self.deps.job_manager.get(job_id)
        if job is None:
            return JSONResponse(status_code=404, content={"error": "job_not_found"})
        cancelled = await self.deps.job_manager.cancel(job_id)
        return JSONResponse(content={"ok": True, "cancelled": cancelled, "id": job_id})

    # ── Damru stealth farm ───────────────────────────────────────────────

    async def _damru_state(self) -> dict[str, Any] | None:
        try:
            async with httpx.AsyncClient(timeout=2.5) as client:
                response = await client.get(f"{DAMRU_REST}/state")
            if response.status_code != 200:
                return None
            return response.json()
        except Exception:
            return None

    async def _sync_damru(self) -> dict[str, Any] | None:
        state = await self._damru_state()
        if state is None:
            return None
        for worker in state.get("workers") or []:
            if not isinstance(worker, dict) or not worker.get("serial"):
                continue
            self.store.upsert_worker(
                {
                    "serial": worker["serial"],
                    "name": worker.get("name") or worker["serial"],
                    "container_name": worker.get("containerName") or f"damru-{worker['serial']}",
                    "profile_key": worker.get("profileKey") or "pixel_8_pro",
                    "proxy": worker.get("proxy"),
                    "chrome_version": worker.get("chromeVersion"),
                    "status": worker.get("status") or "stopped",
                    "booted_at": worker.get("bootedAt"),
                    "last_used_at": worker.get("lastUsedAt"),
                    "sessions_total": int(worker.get("sessionsTotal") or 0),
                    "last_error": worker.get("lastError"),
                }
            )
        for session in state.get("sessions") or []:
            if not isinstance(session, dict) or not session.get("id"):
                continue
            if session.get("status") == "running" or not session.get("finishedAt"):
                continue
            if self.store.get_stealth_session(session["id"]) is not None:
                continue
            self._persist_stealth_session(session)
        return state

    def _persist_stealth_session(self, session: dict[str, Any]) -> None:
        created = self.store.create_stealth_session(
            {
                "id": session["id"],
                "worker_serial": session.get("workerSerial") or "",
                "kind": session.get("kind") or "browse",
                "app_id": session.get("appId"),
                "action_id": session.get("actionId"),
                "action_name": session.get("actionName"),
                "url": session.get("url"),
                "device_key": session.get("deviceKey") or "worker-default",
                "proxy": session.get("proxy"),
                "status": session.get("status") or "running",
                "http_status": session.get("httpStatus"),
                "duration_ms": session.get("durationMs"),
                "logs": session.get("logs") or [],
                "scores": session.get("scores"),
                "har_entry_id": session.get("harEntryId"),
                "screenshot": session.get("screenshot"),
                "created_at": session.get("createdAt") or now_iso(),
                "finished_at": session.get("finishedAt"),
            }
        )
        self.store.add_audit(
            event="damru",
            method="DAMRU",
            path=session.get("url") or f"/{session.get('kind')}",
            status_code=int(
                session.get("httpStatus") or (200 if session.get("status") == "success" else 502)
            ),
            duration_ms=int(session.get("durationMs") or 0),
            app_id=session.get("appId"),
            action_id=session.get("actionId"),
            action_name=session.get("actionName") or f"damru-{session.get('kind')}",
            source_ip="damru-stealth",
            params_masked={
                "kind": session.get("kind"),
                "device": session.get("deviceKey"),
                "status": session.get("status"),
            },
        )
        if (
            session.get("kind") == "replay"
            and session.get("actionId")
            and session.get("httpStatus")
        ):
            self._apply_stealth_evidence(session)
        _ = created

    def _apply_stealth_evidence(self, session: dict[str, Any]) -> None:
        found = self._find_action(str(session["actionId"]))
        if found is None:
            return
        catalog, action = found
        status = int(session["httpStatus"])
        action.evidence.append(
            EvidenceRef(
                source_type="har",
                file_path=f"damru://{session.get('workerSerial')}/{session.get('deviceKey')}",
                timestamp_ms=int(time.time() * 1000),
                ui_activity=f"damru-stealth:{session.get('deviceKey')}",
            )
        )
        has_static = any(e.source_type not in dto_mod.DYNAMIC_SOURCES for e in action.evidence)
        derived = signals_mod.derive_input(float(action.confidence_score), False, has_static, False)
        inp = dict(derived["input"])
        inp["hasDynamic"] = True
        inp["agree"] = bool(has_static)
        inp["http2xx"] = 200 <= status < 300
        new_confidence = signals_mod.compute_confidence(inp)
        action.confidence_score = new_confidence
        if new_confidence >= 0.75 and not action.approved:
            review = self.store.get_review(action.action_id)
            if review is None or review["status"] == "pending":
                action.approved = True
                action.approved_by = "auto-scorer"
                self.store.set_review(action.action_id, "approved", None, "auto-scorer")
        self.deps.persist_catalog(catalog.app_id)

    def damru_profiles(self) -> list[dict[str, Any]]:
        return [
            {
                "key": p["key"],
                "brand": p["brand"],
                "model": p["model"],
                "androidVersion": p["android_version"],
                "screenW": p["screen_w"],
                "screenH": p["screen_h"],
                "dpi": p["dpi"],
                "ramGB": p["ram_gb"],
                "cores": p["cores"],
                "gpu": p["gpu"],
                "tier": p["tier"],
            }
            for p in self.store.list_profiles()
        ]

    def _worker_dto(self, row: dict[str, Any]) -> dict[str, Any]:
        return {
            "serial": row["serial"],
            "name": row["name"],
            "containerName": row["container_name"],
            "profileKey": row["profile_key"],
            "proxy": row.get("proxy"),
            "chromeVersion": row.get("chrome_version"),
            "status": row.get("status") or "stopped",
            "bootedAt": row.get("booted_at"),
            "lastUsedAt": row.get("last_used_at"),
            "sessionsTotal": int(row.get("sessions_total") or 0),
            "lastError": row.get("last_error"),
        }

    def _stealth_dto(self, row: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": row["id"],
            "workerSerial": row["worker_serial"],
            "kind": row["kind"],
            "appId": row.get("app_id"),
            "actionId": row.get("action_id"),
            "actionName": row.get("action_name"),
            "url": row.get("url"),
            "deviceKey": row["device_key"],
            "proxy": row.get("proxy"),
            "status": row["status"],
            "httpStatus": row.get("http_status"),
            "durationMs": row.get("duration_ms"),
            "logs": row.get("logs") or [],
            "scores": row.get("scores"),
            "harEntryId": row.get("har_entry_id"),
            "screenshot": row.get("screenshot"),
            "createdAt": row["created_at"],
            "finishedAt": row.get("finished_at"),
        }

    async def damru_workers(self) -> dict[str, Any]:
        state = await self._sync_damru()
        if state is not None:
            workers = state.get("workers") or []
            return {"workers": workers}
        return {"workers": [self._worker_dto(row) for row in self.store.list_workers()]}

    async def damru_worker_action(self, body: dict[str, Any], request: Request) -> JSONResponse:
        serial = str(body.get("serial") or "")
        action = str(body.get("action") or "")
        if not serial or action not in ("start", "stop"):
            return JSONResponse(
                status_code=400,
                content={"error": "bad_request", "need": ["serial", "action(start|stop)"]},
            )
        worker = self.store.get_worker(serial)
        if worker is None:
            return JSONResponse(status_code=404, content={"error": "worker_not_found"})
        _auth, denied = self._authorize(
            request,
            "admin",
            "/api/damru/workers",
            action_name=f"damru:{action}:{worker['name']}",
            method="DAMRU",
        )
        if denied is not None:
            return denied
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                upstream = await client.post(f"{DAMRU_REST}/workers/{serial}/{action}")
        except Exception:
            return JSONResponse(
                status_code=502,
                content={
                    "error": "damru_service_unreachable",
                    "hint": "start mini-services/damru-service (bun run dev)",
                },
            )
        payload = (
            upstream.json()
            if upstream.headers.get("content-type", "").startswith("application/json")
            else {}
        )
        worker_payload = payload.get("worker") if isinstance(payload, dict) else None
        fields: dict[str, Any] = {}
        if isinstance(worker_payload, dict):
            if worker_payload.get("status"):
                fields["status"] = worker_payload["status"]
            if worker_payload.get("bootedAt"):
                fields["booted_at"] = worker_payload["bootedAt"]
            if action == "stop":
                fields["booted_at"] = None
        if fields:
            self.store.update_worker(serial, fields)
        self.store.add_audit(
            event="damru",
            method="DAMRU",
            path=f"/workers/{serial}/{action}",
            status_code=upstream.status_code,
            action_name=f"damru:{action}:{worker['name']}",
            source_ip=_source_ip(request),
            params_masked={"serial": serial, "action": action},
        )
        return JSONResponse(
            status_code=upstream.status_code, content=payload if isinstance(payload, dict) else {}
        )

    async def damru_sessions(self) -> dict[str, Any]:
        state = await self._sync_damru()
        sessions = [self._stealth_dto(row) for row in self.store.list_stealth_sessions(30)]
        if state is not None:
            running = [s for s in (state.get("sessions") or []) if s.get("status") == "running"]
            return {
                "mode": state.get("mode") or "offline",
                "connected": True,
                "workers": state.get("workers") or [],
                "running": running,
                "sessions": sessions,
            }
        return {
            "mode": "offline",
            "connected": False,
            "workers": [self._worker_dto(row) for row in self.store.list_workers()],
            "running": [],
            "sessions": sessions,
        }

    async def damru_create_session(self, body: dict[str, Any], request: Request) -> JSONResponse:
        kind = body.get("kind")
        if kind not in ("replay", "benchmark", "browse"):
            return JSONResponse(status_code=400, content={"error": "bad_kind"})
        url = body.get("url")
        action_name = None
        app_id = body.get("appId")
        action_id = body.get("actionId")
        if kind == "replay":
            if not action_id:
                return JSONResponse(status_code=400, content={"error": "actionId_required"})
            found = self._find_action(str(action_id))
            if found is None:
                return JSONResponse(status_code=404, content={"error": "action_not_found"})
            catalog, action = found
            url = self._resolve_action_url(action)
            action_name = dto_mod.humanize_action_name(action.method, action.url_template)
            app_id = catalog.app_id
        device_key = body.get("deviceKey")
        if device_key and not any(
            p["key"] == device_key for p in self.store.list_profiles()
        ):
            return JSONResponse(status_code=404, content={"error": "profile_not_found"})
        _auth, denied = self._authorize(
            request,
            "execute",
            "/api/damru/sessions",
            app_id=app_id,
            action_name=action_name,
            method="DAMRU",
        )
        if denied is not None:
            return denied
        payload = {
            "kind": kind,
            "workerSerial": body.get("workerSerial"),
            "deviceKey": device_key,
            "appId": app_id,
            "actionId": action_id,
            "actionName": action_name,
            "url": url,
        }
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                upstream = await client.post(f"{DAMRU_REST}/sessions", json=payload)
        except Exception:
            return JSONResponse(
                status_code=502,
                content={
                    "error": "damru_service_unreachable",
                    "hint": "start mini-services/damru-service (bun run dev)",
                },
            )
        data = (
            upstream.json()
            if upstream.headers.get("content-type", "").startswith("application/json")
            else {}
        )
        if upstream.status_code >= 400:
            return JSONResponse(status_code=upstream.status_code, content=data)
        session = data.get("session") if isinstance(data, dict) else None
        if isinstance(session, dict) and session.get("id"):
            self._persist_stealth_session(session)
            self.store.add_audit(
                event="damru",
                method="DAMRU",
                path=url or f"/{kind}",
                status_code=202,
                app_id=app_id,
                action_id=action_id,
                action_name=action_name or f"damru-{kind}",
                source_ip=_source_ip(request),
                params_masked={
                    "kind": kind,
                    "device": device_key,
                    "worker": body.get("workerSerial"),
                },
            )
        return JSONResponse(status_code=202, content=data)


def _timedelta(**kwargs: int) -> Any:
    from datetime import timedelta

    return timedelta(**kwargs)


def _parse_iso(value: str) -> float:
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


def _parse_iso_ms(value: str) -> int:
    return int(_parse_iso(value) * 1000)


def _iso_from_epoch(epoch: float) -> str:
    dt = datetime.fromtimestamp(epoch, UTC)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{int((epoch % 1) * 1000):03d}Z"


class ConsoleAuthError(Exception):
    """Raised by the console read guard to return the exact JSON error body."""

    def __init__(self, status_code: int, content: dict[str, Any]):
        super().__init__(str(content))
        self.status_code = status_code
        self.content = content


def build_console_router(deps: ConsoleDeps) -> APIRouter:
    """Build the ``/api`` router wired to the given gateway dependencies."""
    service = ConsoleService(deps)

    async def _read_guard(request: Request) -> None:
        if request.url.path.startswith("/api/auth/"):
            return
        if request.method in ("GET", "HEAD"):
            _auth, denied = service._authorize(
                request, "read", request.url.path, method=request.method
            )
            if denied is not None:
                raise ConsoleAuthError(denied.status_code, json.loads(denied.body.decode()))
            return
        denied = service._authenticate_request(request)
        if denied is not None:
            raise ConsoleAuthError(denied.status_code, json.loads(denied.body.decode()))

    router = APIRouter(prefix="/api", dependencies=[Depends(_read_guard)])

    def _auth_manager() -> Any:
        return getattr(deps, "auth_manager", None)

    def _auth_error(exc: auth_mod.AuthError) -> JSONResponse:
        headers = {"Retry-After": str(exc.retry_after)} if exc.retry_after else None
        return JSONResponse(status_code=exc.status_code, content=exc.to_dict(), headers=headers)

    def _auth_unavailable() -> JSONResponse:
        return JSONResponse(
            status_code=503,
            content={
                "error": "auth_unavailable",
                "detail": "Admin authentication is not configured on this gateway.",
            },
        )

    def _is_secure_request(request: Request) -> bool:
        forwarded = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
        return forwarded == "https" or request.url.scheme == "https"

    def _set_session_cookie(
        response: JSONResponse, token: str, max_age: int, request: Request
    ) -> None:
        response.set_cookie(
            key=auth_mod.SESSION_COOKIE,
            value=token,
            max_age=max_age,
            httponly=True,
            secure=_is_secure_request(request),
            samesite="lax",
            path="/",
        )

    def _clear_session_cookie(response: JSONResponse, request: Request) -> None:
        response.delete_cookie(
            key=auth_mod.SESSION_COOKIE,
            path="/",
            httponly=True,
            secure=_is_secure_request(request),
            samesite="lax",
        )

    async def _json_body(request: Request) -> dict[str, Any]:
        try:
            body = await request.json()
        except Exception:
            return {}
        return body if isinstance(body, dict) else {}

    def _require_admin(request: Request) -> tuple[dict[str, Any] | None, JSONResponse | None]:
        manager = _auth_manager()
        if manager is None:
            return None, _auth_unavailable()
        session = manager.verify_request(request)
        if session is None:
            return None, JSONResponse(
                status_code=401,
                content={"error": "unauthorized", "detail": "Admin login required."},
            )
        return session, None

    @router.get("/auth/status")
    async def auth_status():
        manager = _auth_manager()
        if manager is None:
            return {
                "initialized": False,
                "auth_required": False,
                "totp_enabled": False,
                "username": "admin",
                "account": "",
                "issuer": "Shadow APK Gateway",
                "setup_required": True,
            }
        return manager.status()

    @router.post("/auth/login")
    async def auth_login(request: Request):
        manager = _auth_manager()
        if manager is None:
            return _auth_unavailable()
        body = await _json_body(request)
        try:
            result = manager.login(
                str(body.get("username") or ""),
                str(body.get("password") or ""),
                str(body.get("totp_code") or body.get("totp") or body.get("code") or ""),
                source_ip=_source_ip(request),
                user_agent=request.headers.get("user-agent", ""),
            )
        except auth_mod.AuthError as exc:
            return _auth_error(exc)
        response = JSONResponse(content=result)
        _set_session_cookie(response, result["token"], int(result["expires_in"]), request)
        return response

    @router.post("/auth/logout")
    async def auth_logout(request: Request):
        manager = _auth_manager()
        if manager is not None:
            manager.logout(manager.token_from_request(request))
        response = JSONResponse(content={"ok": True})
        _clear_session_cookie(response, request)
        return response

    @router.get("/auth/session")
    async def auth_session(request: Request):
        manager = _auth_manager()
        session = manager.verify_request(request) if manager is not None else None
        if session is None:
            return {"authenticated": False, "username": None, "role": None, "expires_at": None}
        return {
            "authenticated": True,
            "username": session["username"],
            "role": session["role"],
            "expires_at": session["expires_at"],
        }

    @router.get("/auth/verify")
    async def auth_verify(request: Request):
        manager = _auth_manager()
        if manager is None or not getattr(manager, "auth_required", False):
            return {"ok": True}
        if manager.verify_request(request) is not None:
            return {"ok": True}
        presented = request.headers.get("x-api-key")
        if presented:
            auth = keys_mod.authenticate(
                service.store, presented, service._env_key(), _source_ip(request)
            )
            if auth.presented and (auth.env_matched or auth.key is not None):
                return {"ok": True}
        return JSONResponse(
            status_code=401,
            content={"error": "unauthorized", "detail": "Admin login required."},
        )

    @router.post("/auth/setup/begin")
    async def auth_setup_begin(request: Request):
        manager = _auth_manager()
        if manager is None:
            return _auth_unavailable()
        body = await _json_body(request)
        try:
            return manager.setup_begin(str(body.get("setup_token") or ""))
        except auth_mod.AuthError as exc:
            return _auth_error(exc)

    @router.post("/auth/setup/complete")
    async def auth_setup_complete(request: Request):
        manager = _auth_manager()
        if manager is None:
            return _auth_unavailable()
        body = await _json_body(request)
        try:
            result = manager.setup_complete(
                str(body.get("setup_id") or ""),
                str(body.get("password") or ""),
                str(body.get("totp_code") or body.get("totp") or body.get("code") or ""),
                source_ip=_source_ip(request),
                user_agent=request.headers.get("user-agent", ""),
            )
        except auth_mod.AuthError as exc:
            return _auth_error(exc)
        response = JSONResponse(content=result)
        _set_session_cookie(response, result["token"], int(result["expires_in"]), request)
        return response

    @router.post("/auth/change-password")
    async def auth_change_password(request: Request):
        _session, denied = _require_admin(request)
        if denied is not None:
            return denied
        manager = _auth_manager()
        if manager is None:
            return _auth_unavailable()
        body = await _json_body(request)
        try:
            result = manager.change_password(
                str(body.get("current_password") or ""),
                str(body.get("new_password") or ""),
                str(body.get("totp_code") or body.get("totp") or body.get("code") or ""),
            )
        except auth_mod.AuthError as exc:
            return _auth_error(exc)
        response = JSONResponse(content=result)
        _clear_session_cookie(response, request)
        return response

    @router.get("/auth/2fa/setup")
    async def auth_2fa_setup(request: Request):
        _session, denied = _require_admin(request)
        if denied is not None:
            return denied
        manager = _auth_manager()
        if manager is None:
            return _auth_unavailable()
        try:
            return manager.two_factor_setup()
        except auth_mod.AuthError as exc:
            return _auth_error(exc)

    @router.post("/auth/2fa/rotate")
    async def auth_2fa_rotate(request: Request):
        session, denied = _require_admin(request)
        if denied is not None:
            return denied
        manager = _auth_manager()
        if manager is None:
            return _auth_unavailable()
        body = await _json_body(request)
        try:
            return manager.rotate_2fa_begin(
                str(body.get("totp_code") or body.get("totp") or body.get("code") or ""),
                session_jti=str(session.get("jti") or "") if session else "",
            )
        except auth_mod.AuthError as exc:
            return _auth_error(exc)

    @router.post("/auth/2fa/rotate/complete")
    async def auth_2fa_rotate_complete(request: Request):
        session, denied = _require_admin(request)
        if denied is not None:
            return denied
        manager = _auth_manager()
        if manager is None:
            return _auth_unavailable()
        body = await _json_body(request)
        try:
            return manager.rotate_2fa_complete(
                str(body.get("setup_id") or ""),
                str(body.get("totp_code") or body.get("totp") or body.get("code") or ""),
                session_jti=str(session.get("jti") or "") if session else "",
            )
        except auth_mod.AuthError as exc:
            return _auth_error(exc)

    @router.get("/stats")
    async def stats():
        return service.stats()

    @router.get("/apps")
    async def list_apps():
        return service.list_apps()

    @router.get("/apps/{app_id}")
    async def get_app(app_id: str):
        app = service.get_app(app_id)
        if app is None:
            return JSONResponse(status_code=404, content={"error": "app_not_found"})
        return app

    @router.get("/apps/{app_id}/actions")
    async def list_app_actions(app_id: str, request: Request):
        result = service.list_app_actions(app_id, dict(request.query_params))
        if result is None:
            return JSONResponse(status_code=404, content={"error": "app_not_found"})
        return result

    @router.get("/apps/{app_id}/catalog")
    async def catalog_export(app_id: str, request: Request):
        include_unapproved = request.query_params.get("include_unapproved") == "true"
        payload = service.catalog_export(app_id, include_unapproved)
        if payload is None:
            return JSONResponse(status_code=404, content={"error": "app_not_found"})
        catalog = deps.catalogs[app_id]
        return Response(
            content=json.dumps(payload, indent=2),
            media_type="application/json",
            headers={
                "Content-Disposition": f'attachment; filename="{catalog.package_name}-catalog.json"'
            },
        )

    @router.get("/apps/{app_id}/spec")
    async def spec(app_id: str, request: Request):
        fmt = request.query_params.get("fmt") or "json"
        result = service.spec(app_id, fmt)
        if result is None:
            return JSONResponse(status_code=404, content={"error": "app_not_found"})
        content, media_type = result
        filename = f"{app_id}-openapi.{'yaml' if fmt == 'yaml' else 'json'}"
        return Response(
            content=content,
            media_type=media_type,
            headers={"Content-Disposition": f'inline; filename="{filename}"'},
        )

    @router.get("/apps/{app_id}/har")
    async def har(app_id: str, request: Request):
        payload = service.har(app_id)
        if payload is None:
            return JSONResponse(status_code=404, content={"error": "app_not_found"})
        catalog = deps.catalogs[app_id]
        return Response(
            content=json.dumps(payload, indent=2),
            media_type="application/json",
            headers={
                "Content-Disposition": f'attachment; filename="{catalog.package_name}-capture.har"'
            },
        )

    @router.get("/apps/{app_id}/postman")
    async def postman(app_id: str, request: Request):
        payload = service.postman(app_id)
        if payload is None:
            return JSONResponse(status_code=404, content={"error": "app_not_found"})
        return Response(
            content=json.dumps(payload, indent=2),
            media_type="application/json",
            headers={
                "Content-Disposition": f'attachment; filename="{app_id}-postman_collection.json"'
            },
        )

    @router.get("/apps/{app_id}/sessions")
    async def list_sessions(app_id: str):
        sessions = service.list_sessions(app_id)
        if sessions is None:
            return JSONResponse(status_code=404, content={"error": "app_not_found"})
        return sessions

    @router.post("/apps/{app_id}/sessions")
    async def create_session(app_id: str, request: Request):
        _auth, denied = service._authorize(
            request, "execute", f"/apps/{app_id}/sessions/start", method="SESSION"
        )
        if denied is not None:
            return denied
        body = await _json_body(request)
        session = await service.create_session(app_id, body)
        if session is None:
            return JSONResponse(status_code=404, content={"error": "app_not_found"})
        return JSONResponse(status_code=201, content=session)

    @router.patch("/apps/{app_id}/sessions/{session_id}")
    async def patch_session(app_id: str, session_id: str, request: Request):
        _auth, denied = service._authorize(
            request,
            "execute",
            f"/apps/{app_id}/sessions/{session_id}",
            method="PATCH",
        )
        if denied is not None:
            return denied
        body = await _json_body(request)
        try:
            session = service.patch_session(app_id, session_id, body)
        except ValueError as exc:
            return JSONResponse(status_code=422, content={"error": str(exc)})
        if session is None:
            return JSONResponse(status_code=404, content={"error": "session_not_found"})
        return session

    @router.delete("/apps/{app_id}/sessions/{session_id}")
    async def delete_session(app_id: str, session_id: str, request: Request):
        _auth, denied = service._authorize(
            request,
            "execute",
            f"/apps/{app_id}/sessions/{session_id}",
            method="DELETE",
        )
        if denied is not None:
            return denied
        result = service.delete_session(app_id, session_id)
        if result is None:
            return JSONResponse(status_code=404, content={"error": "session_not_found"})
        return result

    @router.get("/actions/search")
    async def search_actions(request: Request):
        return service.search_actions(request.query_params.get("q") or "")

    @router.get("/actions/{action_id}")
    async def get_action(action_id: str):
        detail = service.get_action_detail(action_id)
        if detail is None:
            return JSONResponse(status_code=404, content={"error": "action_not_found"})
        return detail

    @router.patch("/actions/{action_id}")
    async def patch_action(action_id: str, request: Request):
        found = service._find_action(action_id)
        if found is None:
            return JSONResponse(status_code=404, content={"error": "action_not_found"})
        catalog, action = found
        _auth, denied = service._authorize(
            request,
            "review",
            action.url_template,
            app_id=catalog.app_id,
            action_name=dto_mod.humanize_action_name(action.method, action.url_template),
            method="REVIEW",
        )
        if denied is not None:
            return denied
        body = await _json_body(request)
        reviewer = str(body.get("reviewer") or "web-analyst")[:60]
        try:
            updated = service.patch_action(action_id, body, reviewer)
        except ValueError as exc:
            return JSONResponse(status_code=400, content={"error": str(exc)})
        if updated is None:
            return JSONResponse(status_code=404, content={"error": "action_not_found"})
        return updated

    @router.post("/actions/{action_id}/execute")
    async def execute_action(action_id: str, request: Request):
        body = await _json_body(request)
        return await service.execute_action(action_id, body, request)

    @router.post("/actions/{action_id}/replay-diff")
    async def replay_diff(action_id: str, request: Request):
        body = await _json_body(request)
        return await service.replay_diff(action_id, body, request)

    @router.get("/actions/{action_id}/scenarios")
    async def list_scenarios(action_id: str):
        scenarios = service.list_scenarios(action_id)
        if scenarios is None:
            return JSONResponse(status_code=404, content={"error": "action_not_found"})
        return scenarios

    @router.post("/actions/{action_id}/scenarios")
    async def create_scenario(action_id: str, request: Request):
        body = await _json_body(request)
        return service.create_scenario(action_id, body, request)

    @router.patch("/scenarios/{scenario_id}")
    async def patch_scenario(scenario_id: str, request: Request):
        body = await _json_body(request)
        return service.patch_scenario(scenario_id, body, request)

    @router.delete("/scenarios/{scenario_id}")
    async def delete_scenario(scenario_id: str, request: Request):
        return service.delete_scenario(scenario_id, request)

    @router.get("/review")
    async def review_queue():
        return service.review_queue()

    @router.post("/review")
    async def bulk_review(request: Request):
        _auth, denied = service._authorize(request, "review", "/review/bulk", method="REVIEW")
        if denied is not None:
            return denied
        body = await _json_body(request)
        reviewer = str(body.get("reviewer") or "web-analyst")[:60]
        try:
            return service.bulk_review(body, reviewer)
        except ValueError as exc:
            return JSONResponse(status_code=400, content={"error": str(exc)})

    @router.get("/audit")
    async def list_audit(request: Request):
        event = request.query_params.get("event") or ""
        app_id = request.query_params.get("appId") or ""
        try:
            limit = min(int(request.query_params.get("limit") or 100), 500)
        except ValueError:
            limit = 100
        return service.list_audit(event, app_id, limit)

    @router.post("/audit")
    async def add_audit(request: Request):
        _auth, denied = service._authorize(request, "review", "/api/audit", method="POST")
        if denied is not None:
            return denied
        body = await _json_body(request)
        return service.add_audit(body)

    @router.get("/analytics")
    async def analytics(request: Request):
        return service.analytics(request.query_params.get("window") or "24h")

    @router.get("/diff")
    async def diff(request: Request):
        left = request.query_params.get("left")
        right = request.query_params.get("right")
        if not left or not right:
            return JSONResponse(
                status_code=400,
                content={
                    "error": "missing_params",
                    "detail": "left and right app ids are required",
                },
            )
        if left == right:
            return JSONResponse(
                status_code=400,
                content={"error": "same_app", "detail": "Pick two different apps to diff"},
            )
        payload, error = service.diff(left, right)
        if error:
            return JSONResponse(status_code=404, content={"error": error})
        return payload

    @router.get("/diff/matrix")
    async def diff_matrix():
        return service.diff_matrix()

    @router.get("/keys")
    async def list_keys():
        return service.list_keys()

    @router.post("/keys")
    async def create_key(request: Request):
        body = await _json_body(request)
        return service.create_key(body, request)

    @router.delete("/keys/{key_id}")
    async def revoke_key(key_id: str, request: Request):
        return service.revoke_key(key_id, request)

    @router.post("/keys/verify")
    async def verify_key(request: Request):
        _auth, denied = service._authorize(request, "admin", "/api/keys/verify", method="POST")
        if denied is not None:
            return denied
        body = await _json_body(request)
        return service.verify_key(body)

    @router.post("/keys/usage")
    async def meter_key_usage(request: Request):
        _auth, denied = service._authorize(request, "admin", "/api/keys/usage", method="POST")
        if denied is not None:
            return denied
        body = await _json_body(request)
        return service.meter_key_usage(body)

    @router.get("/jobs")
    async def list_jobs():
        return service.list_jobs()

    @router.post("/jobs")
    async def submit_job(request: Request):
        return await service.submit_job(request)

    @router.get("/jobs/{job_id}")
    async def get_job(job_id: str):
        job = service.get_job(job_id)
        if job is None:
            return JSONResponse(status_code=404, content={"error": "job_not_found"})
        return job

    @router.get("/jobs/{job_id}/result")
    async def get_job_result(job_id: str):
        result = service.job_result(job_id)
        if result is None:
            return JSONResponse(status_code=404, content={"error": "job_not_found"})
        return result

    @router.get("/jobs/{job_id}/events")
    async def get_job_events(job_id: str):
        if service.deps.job_manager.get(job_id) is None:
            return JSONResponse(status_code=404, content={"error": "job_not_found"})
        return StreamingResponse(
            job_event_stream(service.deps.job_manager, job_id),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @router.get("/jobs/{job_id}/log")
    async def get_job_log(job_id: str):
        log = service.job_log(job_id)
        if log is None:
            return JSONResponse(status_code=404, content={"error": "job_not_found"})
        return Response(content=log, media_type="text/plain")

    @router.get("/jobs/{job_id}/artifact")
    async def get_job_artifact(job_id: str):
        data = service.job_artifact(job_id)
        if data is None:
            return JSONResponse(status_code=404, content={"error": "artifact_not_found"})
        return Response(
            content=data,
            media_type="application/zip",
            headers={"Content-Disposition": f'attachment; filename="{job_id}.zip"'},
        )

    @router.get("/jobs/{job_id}/artifact/{file_path:path}")
    async def get_job_artifact_file(job_id: str, file_path: str):
        path = service.job_artifact_file(job_id, file_path)
        if path is None or not path.is_file():
            return JSONResponse(status_code=404, content={"error": "artifact_not_found"})
        media_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        return FileResponse(
            path,
            media_type=media_type,
            filename=path.name,
            headers={
                "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": "default-src 'none'; sandbox",
                "Cache-Control": "no-store",
            },
        )

    @router.get("/skills")
    async def list_skills():
        return service.list_skills()

    @router.get("/skills/{skill_id}")
    async def get_skill(skill_id: str):
        spec = service.get_skill(skill_id)
        if spec is None:
            return JSONResponse(status_code=404, content={"error": "skill_not_found"})
        return spec

    @router.get("/skills/{skill_id}/skill.md")
    async def get_skill_markdown(skill_id: str):
        markdown = service.skill_markdown(skill_id)
        if markdown is None:
            return JSONResponse(status_code=404, content={"error": "skill_not_found"})
        return Response(content=markdown, media_type="text/markdown")

    @router.get("/skills/{skill_id}/mcp")
    async def get_skill_mcp(skill_id: str, request: Request):
        payload = service.skill_mcp(skill_id, request.query_params.get("device_serial"))
        if payload is None:
            return JSONResponse(status_code=404, content={"error": "skill_not_found"})
        return payload

    @router.post("/skills/{skill_id}/verify")
    async def verify_skill(skill_id: str, request: Request):
        _auth, denied = service._authorize(
            request, "execute", f"/api/skills/{skill_id}/verify", method="POST"
        )
        if denied is not None:
            return denied
        body = await _json_body(request)
        static_only = bool(body.get("static_only", True))
        device_serial = body.get("device_serial")
        report, error = service.verify_skill(
            skill_id,
            static_only=static_only,
            device_serial=str(device_serial) if device_serial else None,
        )
        if error == "skill_not_found":
            return JSONResponse(status_code=404, content={"error": "skill_not_found"})
        if error is not None:
            return JSONResponse(
                status_code=503,
                content={"error": "verification_unavailable", "detail": error},
            )
        return report

    @router.get("/apps/{app_id}/skill.md")
    async def get_app_skill_markdown(app_id: str):
        markdown = service.app_skill_markdown(app_id)
        if markdown is None:
            return JSONResponse(status_code=404, content={"error": "skill_not_found"})
        return Response(content=markdown, media_type="text/markdown")

    @router.delete("/jobs/{job_id}")
    async def cancel_job(job_id: str, request: Request):
        _auth, denied = service._authorize(
            request, "execute", f"/api/jobs/{job_id}", method="DELETE"
        )
        if denied is not None:
            return denied
        return await service.cancel_job(job_id)

    @router.get("/damru/profiles")
    async def damru_profiles():
        return service.damru_profiles()

    @router.get("/damru/workers")
    async def damru_workers():
        return await service.damru_workers()

    @router.post("/damru/workers")
    async def damru_worker_action(request: Request):
        body = await _json_body(request)
        return await service.damru_worker_action(body, request)

    @router.get("/damru/sessions")
    async def damru_sessions():
        return await service.damru_sessions()

    @router.post("/damru/sessions")
    async def damru_create_session(request: Request):
        body = await _json_body(request)
        return await service.damru_create_session(body, request)

    return router


async def _json_body(request: Request) -> dict[str, Any]:
    try:
        body = await request.json()
    except Exception:
        return {}
    return body if isinstance(body, dict) else {}
