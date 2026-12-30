"""Replayer — Load and replay HAR files through the gateway executor.

Respects original timing intervals and records results for comparison.

Two replay modes are supported:
- **Gateway mode** (``ReplayConfig.gateway_app_id`` + an ``Executor``): each
  HAR entry is matched to an ActionObject in the gateway catalog and executed
  through the gateway executor, exercising session/auth handling.
- **Direct mode** (default): each HAR entry is replayed directly against the
  original URL with httpx.
"""

from __future__ import annotations

import asyncio
import json
import time
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Optional
from urllib.parse import parse_qsl, urlparse

import httpx

from packages.trace_model.src.merger import normalize_url


@dataclass
class ReplayConfig:
    """Configuration for HAR replay."""

    speed_multiplier: float = 1.0  # 1.0 = original timing, 2.0 = double speed
    gateway_base_url: str = "http://localhost:8080"
    gateway_app_id: str = ""
    tenant_id: str = "default"
    timeout: float = 30.0
    respect_timing: bool = True


@dataclass
class ReplayResult:
    """Result of replaying a single HAR entry."""

    entry_index: int
    original_url: str
    original_method: str
    original_status: int
    replayed_status: int
    status_match: bool
    body_similarity: float  # 0.0 to 1.0
    latency_ms: int
    error: Optional[str] = None
    replayed_body: str = ""

    @property
    def is_success(self) -> bool:
        return self.status_match and self.error is None


class Replayer:
    """HAR file replayer.

    Loads a HAR file, iterates entries in order, and fires each request
    through the gateway executor (when configured) or directly.
    Records a ReplayResult for each entry.
    """

    def __init__(self, config: Optional[ReplayConfig] = None, executor: Optional[Any] = None):
        self.config = config or ReplayConfig()
        self.executor = executor
        self.results: list[ReplayResult] = []
        self._gateway_actions: Optional[list[dict]] = None

    async def replay_har(self, har_data: dict) -> list[ReplayResult]:
        """Replay all entries in a HAR document."""
        entries = har_data.get("log", {}).get("entries", [])
        self.results = []
        self._gateway_actions = None

        previous_start: Optional[datetime] = None

        for i, entry in enumerate(entries):
            # Respect original timing using startedDateTime offsets when present
            if self.config.respect_timing and i > 0:
                delay = self._compute_delay(entry, previous_start)
                if delay > 0:
                    await asyncio.sleep(delay)

            started = _parse_started_datetime(entry)
            if started is not None:
                previous_start = started

            result = await self._replay_entry(i, entry)
            self.results.append(result)

        return self.results

    def _compute_delay(self, entry: dict, previous_start: Optional[datetime]) -> float:
        """Compute the delay before replaying an entry.

        Uses the delta between consecutive ``startedDateTime`` values when
        available, falling back to the entry's own duration.
        """
        started = _parse_started_datetime(entry)
        if started is not None and previous_start is not None:
            delta = (started - previous_start).total_seconds()
            if delta > 0:
                return min(delta / max(self.config.speed_multiplier, 0.01), 60.0)

        entry_time = entry.get("time", 0)
        if entry_time and entry_time > 0:
            return max(entry_time / (self.config.speed_multiplier * 1000), 0.01)
        return 0.0

    async def replay_har_file(self, har_path: str | Path) -> list[ReplayResult]:
        """Load and replay a HAR file."""
        with open(har_path, encoding="utf-8") as f:
            har_data = json.load(f)
        return await self.replay_har(har_data)

    async def _replay_entry(self, index: int, entry: dict) -> ReplayResult:
        """Replay a single HAR entry."""
        request = entry.get("request", {})
        original_response = entry.get("response", {})

        method = request.get("method", "GET")
        url = request.get("url", "")
        original_status = original_response.get("status", 0)
        original_body = original_response.get("content", {}).get("text", "")

        if self.config.gateway_app_id and self.executor is not None:
            gateway_result = await self._replay_via_gateway(
                index, method, url, original_status, original_body
            )
            if gateway_result is not None:
                return gateway_result

        return await self._replay_direct(
            index, request, method, url, original_status, original_body
        )

    async def _replay_direct(
        self,
        index: int,
        request: dict,
        method: str,
        url: str,
        original_status: int,
        original_body: str,
    ) -> ReplayResult:
        """Replay a HAR entry directly against the original URL."""
        # Build headers
        headers = {
            h["name"]: h["value"]
            for h in request.get("headers", [])
            if h["name"].lower() not in ("host", "content-length")
        }

        # Build body
        body = None
        post_data = request.get("postData", {})
        if post_data:
            body = post_data.get("text")

        start_time = time.monotonic()
        try:
            async with httpx.AsyncClient(
                timeout=self.config.timeout,
                follow_redirects=True,
            ) as client:
                response = await client.request(
                    method=method,
                    url=url,
                    headers=headers,
                    content=body,
                )

            latency_ms = int((time.monotonic() - start_time) * 1000)
            status_match = response.status_code == original_status
            replayed_body = response.text
            body_similarity = self._compute_body_similarity(original_body, replayed_body)

            return ReplayResult(
                entry_index=index,
                original_url=url,
                original_method=method,
                original_status=original_status,
                replayed_status=response.status_code,
                status_match=status_match,
                body_similarity=body_similarity,
                latency_ms=latency_ms,
                replayed_body=replayed_body,
            )

        except Exception as e:
            latency_ms = int((time.monotonic() - start_time) * 1000)
            return ReplayResult(
                entry_index=index,
                original_url=url,
                original_method=method,
                original_status=original_status,
                replayed_status=0,
                status_match=False,
                body_similarity=0.0,
                latency_ms=latency_ms,
                error=str(e),
            )

    # ------------------------------------------------------------------
    # Gateway mode
    # ------------------------------------------------------------------

    async def _get_gateway_actions(self) -> list[dict]:
        """Fetch and cache the action list from the gateway."""
        if self._gateway_actions is not None:
            return self._gateway_actions
        try:
            async with httpx.AsyncClient(timeout=self.config.timeout) as client:
                base = self.config.gateway_base_url.rstrip("/")
                response = await client.get(
                    f"{base}/apps/{self.config.gateway_app_id}/actions"
                )
            if response.status_code == 200:
                self._gateway_actions = response.json()
            else:
                self._gateway_actions = []
        except Exception:
            self._gateway_actions = []
        return self._gateway_actions

    async def _replay_via_gateway(
        self,
        index: int,
        method: str,
        url: str,
        original_status: int,
        original_body: str,
    ) -> Optional[ReplayResult]:
        """Replay an entry through the gateway executor.

        Returns None when no matching action exists in the gateway catalog so
        the caller can fall back to a direct replay.
        """
        from packages.core_schema.models.action_object import ActionObject
        from apps.gateway.src.executor import ExecutionRequest

        actions = await self._get_gateway_actions()
        if not actions:
            return None

        parsed = urlparse(url)
        normalized = normalize_url(parsed.path)
        match: Optional[dict] = None
        for candidate in actions:
            if candidate.get("method", "").upper() != method.upper():
                continue
            if normalize_url(candidate.get("url_template", "")) == normalized:
                match = candidate
                break
        if match is None:
            return None

        try:
            action = ActionObject.model_validate(match)
        except Exception:
            return None

        params = _extract_params(action, parsed)
        start_time = time.monotonic()
        try:
            result = await self.executor.execute(
                ExecutionRequest(
                    action=action,
                    params=params,
                    tenant_id=self.config.tenant_id,
                    timeout=self.config.timeout,
                )
            )
            latency_ms = int((time.monotonic() - start_time) * 1000)
            if isinstance(result.body, (dict, list)):
                replayed_body = json.dumps(result.body)
            else:
                replayed_body = str(result.body or "")
            return ReplayResult(
                entry_index=index,
                original_url=url,
                original_method=method,
                original_status=original_status,
                replayed_status=result.status_code,
                status_match=result.status_code == original_status,
                body_similarity=self._compute_body_similarity(original_body, replayed_body),
                latency_ms=latency_ms,
                error=result.error,
                replayed_body=replayed_body,
            )
        except Exception as exc:
            latency_ms = int((time.monotonic() - start_time) * 1000)
            return ReplayResult(
                entry_index=index,
                original_url=url,
                original_method=method,
                original_status=original_status,
                replayed_status=0,
                status_match=False,
                body_similarity=0.0,
                latency_ms=latency_ms,
                error=str(exc),
            )

    @staticmethod
    def _compute_body_similarity(original: str, replayed: str) -> float:
        """Compute structural similarity between two response bodies.

        For JSON, compares key sets using Jaccard similarity.
        For text, uses a simple length-based heuristic.
        """
        if not original and not replayed:
            return 1.0
        if not original or not replayed:
            return 0.0

        try:
            orig_json = json.loads(original)
            repl_json = json.loads(replayed)
            return _jaccard_keys(orig_json, repl_json)
        except (json.JSONDecodeError, ValueError):
            pass

        # Fallback: text similarity by length ratio
        min_len = min(len(original), len(replayed))
        max_len = max(len(original), len(replayed))
        return min_len / max_len if max_len > 0 else 1.0


def _parse_started_datetime(entry: dict) -> Optional[datetime]:
    """Parse a HAR entry's ``startedDateTime`` (ISO-8601) into a datetime."""
    raw = entry.get("startedDateTime")
    if not raw or not isinstance(raw, str):
        return None
    try:
        normalized = raw.replace("Z", "+00:00")
        return datetime.fromisoformat(normalized)
    except ValueError:
        return None


def _extract_params(action: Any, parsed_url: Any) -> dict[str, Any]:
    """Extract path and query parameters for an action from a parsed URL."""
    params: dict[str, Any] = {}

    # Query parameters
    for key, value in parse_qsl(parsed_url.query, keep_blank_values=True):
        params[key] = value

    # Path parameters — match template segments against URL path segments
    template_segments = [s for s in action.url_template.split("/") if s]
    path_segments = [s for s in parsed_url.path.split("/") if s]
    if len(template_segments) == len(path_segments):
        for template_seg, path_seg in zip(template_segments, path_segments):
            if template_seg.startswith("{") and template_seg.endswith("}"):
                name = template_seg[1:-1]
                params[name] = path_seg

    return params


def _jaccard_keys(a: Any, b: Any) -> float:
    """Compute Jaccard similarity of keys in two JSON objects/arrays."""
    keys_a = _extract_keys(a)
    keys_b = _extract_keys(b)

    if not keys_a and not keys_b:
        return 1.0

    intersection = keys_a & keys_b
    union = keys_a | keys_b

    return len(intersection) / len(union) if union else 1.0


def _extract_keys(obj: Any, prefix: str = "") -> set[str]:
    """Recursively extract all key paths from a JSON structure."""
    keys: set[str] = set()

    if isinstance(obj, dict):
        for k, v in obj.items():
            full_key = f"{prefix}.{k}" if prefix else k
            keys.add(full_key)
            keys.update(_extract_keys(v, full_key))
    elif isinstance(obj, list) and obj:
        keys.update(_extract_keys(obj[0], f"{prefix}[]"))

    return keys
