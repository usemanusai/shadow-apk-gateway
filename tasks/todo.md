# Project Task & Architecture Ledger (Append-Only)

> **IMMUTABILITY RULE:** Never delete, replace, or truncate any previous task, section, review, or Mermaid diagram in this file. Always preserve full historical state and append new sections chronologically.

---

## Section 1: Production-Readiness Completion — M9, M10, and Gateway Hardening (Completed: 2026-12-30)

- [x] 1.1 Audited the repository against the engineering specification (M1–M7) and roadmap (M8–M10); identified stubbed `/jobs` endpoints, a broken static-analysis stage, a credential-rotation corruption bug, and missing M9/M10 deliverables.
- [x] 1.2 Fixed `apps/gateway/src/orchestrator.py`: `_static_analysis` now validates and passes the `IngestManifest` object to `run_all_parsers`; dynamic analysis is wired to `EmulatorManager` + `FridaRunner` + `CaptureSession` with graceful fallback when adb/emulator are unavailable; auto-approval runs before spec generation and persists to `catalog.json`; job state is persisted to `job.json` and restored via `load_jobs`; webhook notifications fire on stage/completion/failure; OpenAPI export enforces the 0.40 confidence threshold.
- [x] 1.3 Added `apps/gateway/src/jobs.py` (`JobManager`) and wired `POST /jobs`, `GET /jobs`, `GET /jobs/{job_id}`, `DELETE /jobs/{job_id}` to real background pipeline execution with APK URL download, concurrency limiting, cancellation, and persistence.
- [x] 1.4 Fixed `apps/gateway/src/session.py`: credential rotation now re-encrypts every stored credential atomically; added on-disk session store (`GATEWAY_SESSION_STORE`), proper Set-Cookie parsing, recursive token extraction, and session listing/lookup.
- [x] 1.5 Hardened `apps/gateway/src/executor.py`: URL-encoded path params, normalized URL joins, JSON-type parameter validation with unknown-param rejection, exponential-backoff retries on transient errors and retryable statuses, shared `httpx.AsyncClient`, nested object bodies, correlation-ID passthrough, and multi-Set-Cookie preservation.
- [x] 1.6 Hardened `apps/gateway/src/rate_limit.py` (bucket pruning, `Retry-After`, per-tenant mode, thread safety) and `apps/gateway/src/audit.py` (correlation-ID passthrough, tenant/correlation/since filters).
- [x] 1.7 Replaced deprecated `@app.on_event("startup")` with a FastAPI `lifespan` handler; added catalog persistence on PATCH, persisted-catalog loading, `/apps/{id}/audit`, `/apps/{id}/sessions`, and `/apps/{id}/diff/{other_id}` endpoints.
- [x] 1.8 Implemented M9 Multi-APK Diffing in `packages/api_diff/` (`diff_catalogs`, breaking-change detection, Markdown/JSON reports, CLI) and added `review_cli diff`.
- [x] 1.9 Implemented M10 CI/CD Integration: `scripts/ci_analyze.py` and `.github/workflows/analyze-apk.yml`.
- [x] 1.10 Extended `review_cli.py` with non-interactive review (`--non-interactive --decisions-file`) and Postman v2.1 / curl exports (`export --format openapi|postman|curl|all`).
- [x] 1.11 Completed `packages/replay_engine`: gateway-mode replay through the `Executor`, `startedDateTime`-based timing, replayed-body capture, schema-regression detection, and 3-run numeric value-drift detection.
- [x] 1.12 Updated README, docker-compose environment, and added 7 test modules; full suite: **328 passed** (pytest 9.2, Python 3.14).

### Architectural Integration Diagram — Section 1

```mermaid
flowchart TB
  classDef existing fill:#1e293b,stroke:#64748b,color:#f8fafc,stroke-width:1px;
  classDef extended fill:#065f46,stroke:#10b981,color:#ecfdf5,stroke-width:2px;
  classDef added fill:#1e1b4b,stroke:#6366f1,color:#e0e7ff,stroke-width:2px;
  subgraph Pre_Existing_Workspace ["Pre-Existing Workspace Modules (Reused)"]
    MAIN["apps/gateway/src/main.py FastAPI App"];
    EXEC["apps/gateway/src/executor.py Executor"];
    SESS["apps/gateway/src/session.py SessionManager"];
    ORCH["apps/gateway/src/orchestrator.py Orchestrator"];
    MERGE["packages/trace_model Merger and Scorer"];
    REPLAY["packages/replay_engine Replayer and Differ"];
    CLI["apps/gateway/src/review_cli.py Review CLI"];
  end
  subgraph Extended_In_Section_1 ["Extended in Section 1"]
    LIFESPAN["Lifespan Startup and Catalog Persistence"];
    JOBS["apps/gateway/src/jobs.py JobManager"];
    EXEC_H["Executor Hardening: Validation, Retry, Encoding"];
    SESS_FIX["Session Rotation Fix and Disk Store"];
    ORCH_FIX["Orchestrator Static Fix, Dynamic Wiring, Webhooks"];
    REPLAY_EXT["Replay Gateway Mode, Schema Regression, Drift"];
    CLI_EXT["Non-Interactive Review, Postman and curl Export"];
  end
  subgraph Added_In_Section_1 ["Added in Section 1"]
    APIDIFF["packages/api_diff Multi-APK Diffing M9"];
    CI["scripts/ci_analyze.py and analyze-apk.yml M10"];
    TESTS["7 New Test Modules 328 Tests Passing"];
  end
  MAIN -->|"Uses lifespan"| LIFESPAN;
  MAIN -->|"Delegates jobs"| JOBS;
  JOBS -->|"Runs pipeline"| ORCH_FIX;
  ORCH_FIX -->|"Reuses"| ORCH;
  ORCH_FIX -->|"Reuses"| MERGE;
  MAIN -->|"Executes actions"| EXEC_H;
  EXEC_H -->|"Reuses"| EXEC;
  MAIN -->|"Manages sessions"| SESS_FIX;
  SESS_FIX -->|"Reuses"| SESS;
  MAIN -->|"Diffs catalogs"| APIDIFF;
  CLI_EXT -->|"Reuses"| CLI;
  CLI_EXT -->|"Exports via"| APIDIFF;
  CI -->|"Runs"| ORCH_FIX;
  CI -->|"Diffs via"| APIDIFF;
  REPLAY_EXT -->|"Reuses"| REPLAY;
  REPLAY_EXT -->|"Executes via"| EXEC_H;
  TESTS -->|"Verifies"| JOBS;
  TESTS -->|"Verifies"| APIDIFF;
  class MAIN,EXEC,SESS,ORCH,MERGE,REPLAY,CLI existing;
  class LIFESPAN,JOBS,EXEC_H,SESS_FIX,ORCH_FIX,REPLAY_EXT,CLI_EXT extended;
  class APIDIFF,CI,TESTS added;
```

### Section 1 Review Summary

- **Existing Code Reused (95% Rule):** Extended `main.py`, `executor.py`, `session.py`, `orchestrator.py`, `rate_limit.py`, `audit.py`, `review_cli.py`, `replayer.py`, `differ.py`, and the existing test suite; no duplicate infrastructure was created.
- **Verification:** `python -m pytest tests/ -q` → 328 passed, 1 warning (pytest 9.2.0, Python 3.14.7). `pytest-asyncio` 1.5.0 installed locally to run the async tests; `test_gateway_main.py` updated to `asyncio.run(...)` for Python 3.14 event-loop compatibility.
- **Known limitation:** Dynamic analysis (emulator + Frida) requires `adb`, the Android emulator binary, and KVM; on hosts without them the pipeline logs a warning and continues with static analysis only.
