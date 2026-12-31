"""API Authentication middleware for the gateway.

Provides two layers of protection:
1. API key authentication via X-Gateway-Key header or api_key query param
2. HMAC-SHA256 constant-time comparison to prevent timing attacks

Configure via GATEWAY_API_KEY environment variable.
"""

from __future__ import annotations

import hmac
import os

from fastapi import Request
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware

# Paths excluded from authentication
AUTH_EXEMPT_PATHS = frozenset(
    {
        "/health",
        "/healthz",
        "/ready",
        "/docs",
        "/openapi.json",
        "/redoc",
    }
)


class AuthMiddleware(BaseHTTPMiddleware):
    """API key authentication middleware with constant-time comparison.

    When api_key is set, all requests must include a valid
    X-Gateway-Key header or api_key query parameter.

    Uses HMAC-SHA256 constant-time comparison to prevent timing attacks
    that could leak the API key byte-by-byte.

    Exempt paths (health checks, docs) are always allowed.
    """

    def __init__(
        self,
        app,
        api_key: str | None = None,
        auth_manager=None,
        store=None,
    ):
        super().__init__(app)
        self.api_key = api_key or os.environ.get("GATEWAY_API_KEY", "")
        self.auth_manager = auth_manager
        self.store = store
        self.auth_required = os.environ.get("GATEWAY_AUTH_REQUIRED", "").strip().lower() in (
            "1",
            "true",
            "yes",
            "on",
        )

    async def dispatch(self, request: Request, call_next):
        # Skip auth for exempt paths. The console API (/api/*) enforces its own
        # scope model (X-Api-Key + issued keys) inside the router.
        if request.url.path in AUTH_EXEMPT_PATHS or request.url.path.startswith("/api/"):
            return await call_next(request)

        if self.auth_required and self.auth_manager is not None:
            if self.auth_manager.verify_request(request) is not None:
                return await call_next(request)
            provided_key = (
                request.headers.get("X-Gateway-Key", "")
                or request.headers.get("X-Api-Key", "")
                or request.query_params.get("api_key", "")
            )
            if not provided_key:
                return JSONResponse(
                    status_code=401,
                    content={"detail": "Admin login required. Sign in at /login."},
                )
            if self.store is not None:
                from apps.gateway.src.console import keys as keys_mod

                auth = keys_mod.authenticate(self.store, provided_key, self.api_key)
                valid = auth.presented and (auth.env_matched or auth.key is not None)
            else:
                valid = bool(self.api_key) and _constant_time_compare(
                    provided_key, self.api_key
                )
            if not valid:
                return JSONResponse(status_code=401, content={"detail": "Invalid API key"})
            return await call_next(request)

        if self.api_key:
            provided_key = (
                request.headers.get("X-Gateway-Key", "")
                or request.headers.get("X-Api-Key", "")
                or request.query_params.get("api_key", "")
            )

            if not provided_key:
                return JSONResponse(
                    status_code=401,
                    content={
                        "detail": (
                            "Missing API key — provide X-Gateway-Key header "
                            "or api_key query parameter"
                        )
                    },
                )

            # HMAC-SHA256 constant-time comparison — prevents timing attacks
            if not _constant_time_compare(provided_key, self.api_key):
                return JSONResponse(
                    status_code=401,
                    content={"detail": "Invalid API key"},
                )

        return await call_next(request)


def _constant_time_compare(provided: str, expected: str) -> bool:
    """Compare two strings in constant time using HMAC.

    Even if the strings are different lengths, this function will
    not leak timing information about which bytes matched.
    """
    return hmac.compare_digest(
        provided.encode("utf-8"),
        expected.encode("utf-8"),
    )
