"""Web console backend — real data plane for the Next.js console.

The console UI talks to ``/api/*``. Every endpoint in this package is backed
by the gateway's real catalogs, executor, audit trail, session manager, job
manager and a SQLite store for console-owned state (review decisions, mock
scenarios, API keys, stealth sessions, device profiles).
"""

from apps.gateway.src.console.router import build_console_router

__all__ = ["build_console_router"]
