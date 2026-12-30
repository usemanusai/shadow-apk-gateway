"""Rate Limiter — In-memory sliding-window rate limiting for action executions.

Limits the number of executions per (app, action) — and optionally per tenant —
within a rolling time window to prevent accidental DDoS of target backends.

Memory safety: buckets are pruned on every check and empty buckets are removed
so long-running gateways do not accumulate unbounded state.
"""

from __future__ import annotations

import threading
import time
from collections import defaultdict
from typing import Optional

from fastapi import HTTPException


class RateLimiter:
    """Sliding-window rate limiter for action execution.

    Limits the number of executions per action per time window
    to prevent accidental DDoS of target backends.
    """

    def __init__(
        self,
        max_requests: int = 60,
        window_seconds: int = 60,
        per_tenant: bool = False,
    ):
        if max_requests < 1:
            raise ValueError("max_requests must be >= 1")
        if window_seconds < 1:
            raise ValueError("window_seconds must be >= 1")
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self.per_tenant = per_tenant
        self._buckets: dict[str, list[float]] = defaultdict(list)
        self._lock = threading.Lock()

    def _bucket_key(self, app_id: str, action_id: str, tenant_id: Optional[str] = None) -> str:
        if self.per_tenant and tenant_id:
            return f"{app_id}:{action_id}:{tenant_id}"
        return f"{app_id}:{action_id}"

    def check(self, app_id: str, action_id: str, tenant_id: Optional[str] = None) -> None:
        """Check rate limit. Raises HTTPException(429) if exceeded.

        The 429 response includes a ``Retry-After`` header telling the caller
        how many seconds remain until the oldest request leaves the window.
        """
        key = self._bucket_key(app_id, action_id, tenant_id)
        now = time.time()
        cutoff = now - self.window_seconds

        with self._lock:
            # Clean old entries
            recent = [t for t in self._buckets.get(key, []) if t > cutoff]

            if len(recent) >= self.max_requests:
                retry_after = max(1, int(self.window_seconds - (now - recent[0])) + 1)
                self._buckets[key] = recent
                raise HTTPException(
                    429,
                    f"Rate limit exceeded: {self.max_requests} requests per {self.window_seconds}s",
                    headers={"Retry-After": str(retry_after)},
                )

            recent.append(now)
            self._buckets[key] = recent

    def remaining(self, app_id: str, action_id: str, tenant_id: Optional[str] = None) -> int:
        """Return how many requests remain in the current window."""
        key = self._bucket_key(app_id, action_id, tenant_id)
        cutoff = time.time() - self.window_seconds
        with self._lock:
            recent = [t for t in self._buckets.get(key, []) if t > cutoff]
            return max(0, self.max_requests - len(recent))

    def reset(self, app_id: Optional[str] = None) -> None:
        """Reset rate limit counters."""
        with self._lock:
            if app_id:
                keys = [k for k in self._buckets if k.startswith(f"{app_id}:")]
                for k in keys:
                    del self._buckets[k]
            else:
                self._buckets.clear()
