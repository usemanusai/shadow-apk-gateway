"""Audit Logger — Structured JSON audit logging for action executions.

Writes one JSON line per execution to a configurable log file.
Masks sensitive fields to prevent credential leakage:
- URL query parameters (token, password, secret, key, auth)
- HTTP headers (Authorization, Cookie, Set-Cookie, X-API-Key)
- Request body fields (password, secret, token, credential, cvv, card_number)
"""

from __future__ import annotations

import json
import re
import time
import uuid
from pathlib import Path
from typing import Any, Optional


REDACTED = "***REDACTED***"

# Sensitive header names (case-insensitive matching)
SENSITIVE_HEADERS = frozenset({
    "authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-gateway-key",
    "proxy-authorization",
})

# Sensitive body field names (case-insensitive matching)
SENSITIVE_BODY_FIELDS = frozenset({
    "password",
    "secret",
    "token",
    "access_token",
    "refresh_token",
    "credential",
    "credentials",
    "cvv",
    "card_number",
    "card",
    "ssn",
    "api_key",
    "apikey",
    "private_key",
})


class AuditLogger:
    """Structured audit logger for gateway action executions.

    Writes JSON-lines (JSONL) to a configurable log file.
    All sensitive parameter values, headers, and body fields are masked.
    """

    def __init__(self, log_path: Optional[str | Path] = None):
        self.log_path = Path(log_path) if log_path else None
        self._entries: list[dict] = []  # In-memory for testing

    def log_execution(
        self,
        app_id: str,
        action_id: str,
        tenant_id: str,
        request_url: str,
        response_status: int,
        latency_ms: int,
        error: Optional[str] = None,
        sensitive_params: Optional[list[str]] = None,
        request_headers: Optional[dict[str, str]] = None,
        request_body: Optional[dict[str, Any]] = None,
        correlation_id: Optional[str] = None,
    ) -> dict:
        """Log an action execution event.

        Sensitive parameter names are recorded but their values in the
        URL are masked with ***REDACTED***. Headers and body fields
        containing sensitive data are also masked.

        ``correlation_id`` should be the same ID returned in the execution
        result so callers can correlate audit entries with responses.
        """
        correlation_id = correlation_id or str(uuid.uuid4())

        # Mask sensitive values in the URL
        masked_url = request_url
        if sensitive_params:
            for param_name in sensitive_params:
                masked_url = re.sub(
                    rf'({re.escape(param_name)}=)[^&]*',
                    rf'\1{REDACTED}',
                    masked_url,
                )

        # Mask sensitive headers
        masked_headers: Optional[dict[str, str]] = None
        if request_headers:
            masked_headers = _mask_headers(request_headers)

        # Mask sensitive body fields
        masked_body: Optional[dict[str, Any]] = None
        if request_body:
            masked_body = _mask_body(request_body)

        entry = {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "timestamp_ms": int(time.time() * 1000),
            "correlation_id": correlation_id,
            "app_id": app_id,
            "action_id": action_id,
            "tenant_id": tenant_id,
            "request_url": masked_url,
            "response_status": response_status,
            "latency_ms": latency_ms,
            "error": error,
        }

        if masked_headers is not None:
            entry["request_headers"] = masked_headers
        if masked_body is not None:
            entry["request_body"] = masked_body

        # Store in memory
        self._entries.append(entry)

        # Write to file if configured
        if self.log_path:
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
            with open(self.log_path, "a") as f:
                f.write(json.dumps(entry) + "\n")

        return entry

    def get_entries(
        self,
        app_id: Optional[str] = None,
        action_id: Optional[str] = None,
        tenant_id: Optional[str] = None,
        correlation_id: Optional[str] = None,
        since_ms: Optional[int] = None,
        limit: int = 100,
    ) -> list[dict]:
        """Retrieve audit log entries with optional filters."""
        entries = self._entries

        if app_id:
            entries = [e for e in entries if e.get("app_id") == app_id]
        if action_id:
            entries = [e for e in entries if e.get("action_id") == action_id]
        if tenant_id:
            entries = [e for e in entries if e.get("tenant_id") == tenant_id]
        if correlation_id:
            entries = [e for e in entries if e.get("correlation_id") == correlation_id]
        if since_ms is not None:
            entries = [e for e in entries if e.get("timestamp_ms", 0) >= since_ms]

        return entries[-limit:]

    def clear(self) -> None:
        """Clear in-memory entries."""
        self._entries.clear()


def _mask_headers(headers: dict[str, str]) -> dict[str, str]:
    """Mask sensitive HTTP header values."""
    masked = {}
    for name, value in headers.items():
        if name.lower() in SENSITIVE_HEADERS:
            masked[name] = REDACTED
        else:
            masked[name] = value
    return masked


def _mask_body(body: dict[str, Any]) -> dict[str, Any]:
    """Recursively mask sensitive fields in a request body."""
    masked: dict[str, Any] = {}
    for key, value in body.items():
        if key.lower() in SENSITIVE_BODY_FIELDS:
            masked[key] = REDACTED
        elif isinstance(value, dict):
            masked[key] = _mask_body(value)
        else:
            masked[key] = value
    return masked
