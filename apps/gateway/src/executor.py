"""Executor — Translates ActionObject executions into live HTTP requests.

Validates parameters, templates URLs, attaches auth, and logs results.
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Optional
from urllib.parse import quote

import httpx

from packages.core_schema.models.action_object import ActionObject, ParamSchema

logger = logging.getLogger("shadow-apk-gateway.executor")

# HTTP status codes that are safe to retry (transient server-side failures).
RETRYABLE_STATUS_CODES = frozenset({408, 425, 429, 500, 502, 503, 504})

# JSON-schema type names accepted by ParamSchema.type.
VALID_PARAM_TYPES = frozenset({"string", "number", "integer", "boolean", "object", "array"})


@dataclass
class ExecutionRequest:
    """Request to execute an action."""

    action: ActionObject
    params: dict[str, Any] = field(default_factory=dict)
    tenant_id: str = "default"
    timeout: float = 30.0
    retries: int = 1
    correlation_id: Optional[str] = None


@dataclass
class ExecutionResult:
    """Result of an action execution."""

    correlation_id: str
    status_code: int
    headers: dict[str, str]
    body: Any
    latency_ms: int
    error: Optional[str] = None
    request_url: Optional[str] = None
    request_headers: Optional[dict[str, str]] = None
    request_body: Optional[dict[str, Any]] = None

    def to_dict(self) -> dict:
        return {
            "correlation_id": self.correlation_id,
            "status_code": self.status_code,
            "headers": self.headers,
            "body": self.body,
            "latency_ms": self.latency_ms,
            "error": self.error,
        }


class ExecutionError(Exception):
    """Raised when action execution fails."""


class Executor:
    """Executes ActionObjects as live HTTP requests.

    Handles URL templating, parameter validation, auth attachment,
    timeout/retry, and result normalization.
    """

    def __init__(
        self,
        default_timeout: float = 30.0,
        max_retries: int = 2,
        retry_backoff_seconds: float = 0.25,
    ):
        self.default_timeout = default_timeout
        self.max_retries = max_retries
        self.retry_backoff_seconds = retry_backoff_seconds
        self._client: Optional[httpx.AsyncClient] = None

    def _get_client(self, timeout: float) -> httpx.AsyncClient:
        """Return a lazily-created shared AsyncClient.

        Reusing one client keeps the connection pool warm across executions.
        The timeout is applied per-request so a single client can serve
        requests with different timeout budgets.
        """
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(follow_redirects=True, timeout=timeout)
        return self._client

    async def aclose(self) -> None:
        """Close the shared HTTP client (called on gateway shutdown)."""
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()
        self._client = None

    async def execute(
        self,
        request: ExecutionRequest,
        session: Optional[dict] = None,
    ) -> ExecutionResult:
        """Execute an action request and return the result."""
        correlation_id = request.correlation_id or str(uuid.uuid4())
        action = request.action
        start_time = time.monotonic()

        # Validate parameters
        validation_error = self._validate_params(action, request.params)
        if validation_error:
            return ExecutionResult(
                correlation_id=correlation_id,
                status_code=400,
                headers={},
                body={"error": validation_error},
                latency_ms=0,
                error=validation_error,
            )

        # Build URL
        url = self._build_url(action, request.params)

        # Build headers
        headers = self._build_headers(action, request.params, session)

        # Build query params
        query_params = self._build_query_params(action, request.params)

        # Build body
        body = self._build_body(action, request.params)

        # Execute with retries
        attempts = max(request.retries, 1)
        last_error: Optional[str] = None
        last_status: Optional[int] = None

        for attempt in range(attempts):
            try:
                client = self._get_client(request.timeout)
                response = await client.request(
                    method=action.method,
                    url=url,
                    headers=headers,
                    params=query_params,
                    json=body if body else None,
                    timeout=request.timeout,
                )

                latency_ms = int((time.monotonic() - start_time) * 1000)

                # Retry transient server-side failures when attempts remain
                if response.status_code in RETRYABLE_STATUS_CODES and attempt < attempts - 1:
                    last_status = response.status_code
                    last_error = f"Upstream returned retryable status {response.status_code}"
                    await self._backoff(attempt)
                    continue

                # Parse response body
                resp_body: Any = None
                try:
                    resp_body = response.json()
                except Exception:
                    resp_body = response.text

                final_error: Optional[str] = None
                if response.status_code in RETRYABLE_STATUS_CODES:
                    final_error = f"Upstream returned retryable status {response.status_code}"

                return ExecutionResult(
                    correlation_id=correlation_id,
                    status_code=response.status_code,
                    headers=_collect_response_headers(response),
                    body=resp_body,
                    latency_ms=latency_ms,
                    error=final_error,
                    request_url=url,
                    request_headers=headers,
                    request_body=body,
                )

            except httpx.TimeoutException:
                last_error = f"Request timed out after {request.timeout}s"
            except httpx.ConnectError as e:
                last_error = f"Connection error: {e}"
            except Exception as e:
                last_error = f"Execution error: {e}"

            if attempt < attempts - 1:
                await self._backoff(attempt)

        latency_ms = int((time.monotonic() - start_time) * 1000)
        return ExecutionResult(
            correlation_id=correlation_id,
            status_code=last_status or 502,
            headers={},
            body={"error": last_error},
            latency_ms=latency_ms,
            error=last_error,
            request_url=url,
            request_headers=headers,
            request_body=body,
        )

    async def _backoff(self, attempt: int) -> None:
        """Sleep with exponential backoff between retry attempts."""
        delay = self.retry_backoff_seconds * (2 ** attempt)
        if delay > 0:
            await asyncio.sleep(delay)

    def _validate_params(self, action: ActionObject, params: dict) -> Optional[str]:
        """Validate caller-supplied params against action's param schema.

        Checks required presence, JSON-schema type compatibility, and rejects
        unknown parameters that are not declared by the action.
        """
        declared = {p.name: p for p in action.params}

        for param in action.params:
            if param.required and param.name not in params:
                return f"Missing required parameter: {param.name}"

        for name, value in params.items():
            schema = declared.get(name)
            if schema is None:
                return f"Unknown parameter: {name}"
            if value is None:
                if schema.required:
                    return f"Parameter {name} must not be null"
                continue
            type_error = _validate_param_type(name, value, schema)
            if type_error:
                return type_error

        return None

    def _build_url(self, action: ActionObject, params: dict) -> str:
        """Build the full URL from base_url + url_template with path params."""
        base = (action.base_url or "").rstrip("/")
        template = action.url_template or ""
        if template and not template.startswith("/"):
            template = "/" + template
        url = f"{base}{template}"

        # Substitute path parameters (URL-encoded to prevent path injection)
        for param in action.params:
            if param.location == "path" and param.name in params:
                encoded = quote(str(params[param.name]), safe="")
                url = url.replace(f"{{{param.name}}}", encoded)

        return url

    def _build_headers(
        self,
        action: ActionObject,
        params: dict,
        session: Optional[dict] = None,
    ) -> dict[str, str]:
        """Build request headers from action params and session."""
        headers: dict[str, str] = {}

        # Add header params
        for param in action.params:
            if param.location == "header" and param.name in params:
                headers[param.name] = str(params[param.name])

        # Attach session auth
        if session:
            if "Authorization" in session:
                headers["Authorization"] = session["Authorization"]
            if "cookies" in session:
                headers["Cookie"] = session["cookies"]

        return headers

    def _build_query_params(self, action: ActionObject, params: dict) -> dict[str, str]:
        """Build query parameters."""
        query: dict[str, str] = {}
        for param in action.params:
            if param.location == "query" and param.name in params:
                query[param.name] = str(params[param.name])
        return query

    def _build_body(self, action: ActionObject, params: dict) -> Optional[dict]:
        """Build request body from body params.

        A single body parameter whose type is ``object`` is sent as the raw
        JSON body (allowing nested payloads); otherwise body params are
        assembled into a flat JSON object.
        """
        body_params = [p for p in action.params if p.location == "body"]
        if not body_params:
            return None

        if len(body_params) == 1 and body_params[0].type == "object":
            value = params.get(body_params[0].name)
            if isinstance(value, dict):
                return value

        body: dict[str, Any] = {}
        for param in body_params:
            if param.name in params:
                body[param.name] = params[param.name]

        return body if body else None


def _validate_param_type(name: str, value: Any, schema: ParamSchema) -> Optional[str]:
    """Validate a single parameter value against its declared JSON type."""
    expected = (schema.type or "string").lower()
    if expected not in VALID_PARAM_TYPES:
        return None

    if expected == "string":
        if not isinstance(value, str):
            return f"Parameter {name} must be a string"
    elif expected == "integer":
        if isinstance(value, bool) or not isinstance(value, int):
            return f"Parameter {name} must be an integer"
    elif expected == "number":
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return f"Parameter {name} must be a number"
    elif expected == "boolean":
        if not isinstance(value, bool):
            return f"Parameter {name} must be a boolean"
    elif expected == "object":
        if not isinstance(value, dict):
            return f"Parameter {name} must be an object"
    elif expected == "array":
        if not isinstance(value, list):
            return f"Parameter {name} must be an array"

    return None


def _collect_response_headers(response: httpx.Response) -> dict[str, str]:
    """Collect response headers, preserving multiple Set-Cookie values.

    httpx exposes duplicate headers through ``get_list``. Multiple Set-Cookie
    headers are joined with newlines so the session manager can parse each
    cookie individually.
    """
    headers = dict(response.headers)
    try:
        set_cookies = response.headers.get_list("set-cookie")
    except Exception:
        set_cookies = []
    if len(set_cookies) > 1:
        headers["set-cookie"] = "\n".join(set_cookies)
    return headers
