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

---

## Section 2: apk2skill Integration Plan — AI-Chat App-to-SKILL Compiler, MCP Server & OpenAI-Compatible Runtime (Created: 2026-12-31)

- [x] 2.1 Phase 0 — Contracts & scaffolding: `packages/core_schema/models/ui_taxonomy.py` (17 `ElementRole`s, 8 `AppState`s, `UIFramework`, `SelectorType`, `SelectorCandidate`, `WaitProfile`), `ui_candidate.py`, `ui_snapshot.py`, `skill_spec.py` (`SkillSpec.to_markdown` / `from_markdown` with YAML frontmatter + `# block: selectors|states|wait_profile|workflows`), `pyproject.toml` extras (`uichat`, `vision`) + `apk2skill` console script, fixtures + round-trip tests.
- [x] 2.2 Phase 1 — Ingestion & fingerprinting: `apps/extractor/src/container.py` (`.apk/.apks/.xapk/.apkm`/split dir → base + splits), `apps/extractor/src/fingerprint.py` (launcher activity from `ComponentInfo.intent_filters`, UI framework from `lib/`/`assets/`/smali), `IngestManifest` extensions (`launcher_activity`, `ui_framework`, `container_type`, `split_apk_paths`), `EmulatorManager.install_apks` (`install-multiple`).
- [x] 2.3 Phase 2 — Static UI lexicon: `apps/extractor/src/ui_lexicon.py` (weighted regexes per role, obfuscated-ID penalty) and `apps/extractor/src/ui_static.py` (`run_ui_static_analysis(manifest) -> StaticCandidates` over `strings.xml`, `public.xml`, `res/layout/*.xml`, smali `testTag`/`contentDescription`, JS assets).
- [x] 2.4 Phase 3 — Dynamic prober, diff engine, vision fallback, compiler: `apps/analyzer/src/ui_device.py` (`UIDevice` + `Uiautomator2Device` + `AdbDevice` + `FakeDevice`), `ui_diff.py` (pure XML snapshot diff + role promotion), `ui_prober.py` (Probes 1–6, snapshots, `DynamicFindings`, auth pause), `vision_fallback.py` (Set-of-Mark + optional litellm), `apps/gateway/src/skill_compiler.py` (`compile_skill`, `write_skill`, `verify_skill`).
- [x] 2.5 Phase 4 — Runtime controller: `apps/runtime/src/skill_registry.py`, `device_pool.py` (per-device `asyncio.Lock`), `selector_resolver.py` (4 selector types + fallback logging), `state_machine.py` (8 states), `stream_watcher.py` (Signals A–E, delta generator, timeout), `extractor.py` (clipboard sentinel → DOM → scroll-stitch), `controller.py` (`send_prompt`, `new_chat`, `stop_generation`, `select_model`, `attach_file`, modal auto-dismiss).
- [x] 2.6 Phase 5 — Servers, CLI & gateway wiring: `apps/runtime/src/mcp_server.py` (FastMCP, 8 tools, stdio + streamable-http), `rest_api.py` (`/v1/models`, `/v1/chat/completions` blocking + SSE, `/v1/apps/{id}/new_chat|stop|state`), `cli.py` (`compile|verify|serve-mcp|serve-api`), `orchestrator.py` `profile` (`api|uichat|both`) + UI stages + skill compile, `jobs.py` upload/events/log/artifact, `main.py` `/skills*`, `/apps/{id}/skill.md`, `/jobs/upload|result|events|log|artifact`, `/v1` router mount.
- [x] 2.7 Phase 6 — `apk-skill-project` wiring: gateway-mode `ui/pipeline-api.js`, job-type selector + "Compile AI-Chat SKILL.md" flow in `ui/pipeline-panel-view.js`, runtime SKILL.md card in `ui/apk-tab/mods-view.js`, `buildStep4RuntimeMCP()` in `ui/skill-md/mcp-setup.js`, `MCP_SETUP_INSTRUCTIONS` section.
- [x] 2.8 Phase 7 — CI, Docker, docs, ledger: `analyze-apk.yml` `uichat-static` job, `scripts/ci_analyze.py --profile --static-only`, `docker-compose.yml` runtime service + `skills` volume, `README.md` apk2skill section, this ledger.

### Architectural Integration Diagram — Section 2

```mermaid
flowchart TB
classDef existing fill:#1e293b,stroke:#64748b,color:#f8fafc,stroke-width:1px;
classDef planned fill:#1e1b4b,stroke:#6366f1,color:#e0e7ff,stroke-width:2px;
classDef browser fill:#7c2d12,stroke:#f97316,color:#fff7ed,stroke-width:2px;
subgraph Existing_Workspace ["Pre-Existing Workspace Modules Reused"]
  ING["apps/extractor/src/ingest.py IngestManifest"];
  EMU["apps/analyzer/src/emulator.py EmulatorManager"];
  FRIDA["apps/analyzer/src/frida_runner.py and capture.py"];
  ORCH["apps/gateway/src/orchestrator.py Orchestrator"];
  JOBS["apps/gateway/src/jobs.py JobManager"];
  MAIN["apps/gateway/src/main.py FastAPI"];
  SCHEMA["packages/core_schema ActionCatalog and TraceRecord"];
end
subgraph Planned_apk2skill ["Planned apk2skill Integration"]
  TAX["packages/core_schema/models/ui_taxonomy.py and skill_spec.py"];
  CONT["apps/extractor/src/container.py and fingerprint.py"];
  UIST["apps/extractor/src/ui_static.py and ui_lexicon.py"];
  PROBE["apps/analyzer/src/ui_prober.py and ui_diff.py and ui_device.py"];
  COMP["apps/gateway/src/skill_compiler.py"];
  RUNTIME["apps/runtime/src controller device_pool selector_resolver state_machine stream_watcher extractor"];
  SERVERS["apps/runtime/src mcp_server.py and rest_api.py and cli.py"];
  SKILLS["skills/skill_id/SKILL.md"];
end
subgraph Browser_Client ["apk-skill-project Browser Client"]
  PAPI["ui/pipeline-api.js Gateway Mode"];
  PANEL["ui/pipeline-panel-view.js Compile AI-Chat SKILL.md"];
  MCPDOC["ui/skill-md/mcp-setup.js Runtime MCP Docs"];
end
ING -->|"extended by"| CONT;
CONT -->|"feeds"| UIST;
EMU -->|"wrapped by"| PROBE;
FRIDA -->|"traces reused"| SCHEMA;
UIST -->|"static candidates"| COMP;
PROBE -->|"dynamic findings"| COMP;
COMP -->|"uses"| TAX;
COMP -->|"writes"| SKILLS;
ORCH -->|"new profile uichat"| COMP;
JOBS -->|"runs"| ORCH;
MAIN -->|"exposes skills and jobs"| JOBS;
SKILLS -->|"loaded by"| RUNTIME;
RUNTIME -->|"exposed via"| SERVERS;
MAIN -->|"mounts /v1 router"| SERVERS;
PANEL -->|"submits via"| PAPI;
PAPI -->|"POST /jobs/upload"| MAIN;
MCPDOC -->|"documents"| SERVERS;
class ING,EMU,FRIDA,ORCH,JOBS,MAIN,SCHEMA existing;
class TAX,CONT,UIST,PROBE,COMP,RUNTIME,SERVERS,SKILLS planned;
class PAPI,PANEL,MCPDOC browser;
```

### Section 2 Review Summary

- **Existing Code Reused (95% Rule):** `apps/extractor/src/ingest.py` + `parsers/` registry, `apps/analyzer/src/emulator.py` + `frida_runner.py` + `capture.py` + `explorer.py`, `apps/gateway/src/orchestrator.py` + `jobs.py` + `main.py`, `packages/core_schema`, `packages/trace_model`, `packages/openapi_gen`; `apk-skill-project/ui/pipeline-api.js` + `pipeline-panel-view.js` + `skill-md/*`. No duplicate emulator, job queue, auth, or gateway infrastructure.
- **New Modules:** `apps/runtime/` (controller, device pool, selector resolver, state machine, stream watcher, extractor, MCP server, REST API, CLI), `apps/gateway/src/skill_compiler.py`, `apps/extractor/src/{container,fingerprint,ui_lexicon,ui_static}.py`, `apps/analyzer/src/{ui_device,ui_diff,ui_prober,vision_fallback}.py`, `packages/core_schema/models/{ui_taxonomy,ui_candidate,ui_snapshot,skill_spec}.py`.
- **Full plan document:** `docs/plans/apk2skill-integration-plan.md` (module mapping, data contracts, API/MCP shapes, 8 phases with acceptance tests, risks, file-by-file change map).
- **Verification:** plan only — no code changed yet; existing 328 tests remain the regression baseline.

---

## Section 3: apk2skill Integration — Implemented & Verified (Completed: 2026-12-31)

- [x] 3.1 Phase 0 contracts shipped: `ui_taxonomy.py`, `ui_candidate.py`, `ui_snapshot.py`, `skill_spec.py` (`SkillSpec.to_markdown` / `from_markdown` round-trip), `pyproject.toml` extras `uichat` / `vision` + `apk2skill` console script.
- [x] 3.2 Phase 1 ingestion shipped: `container.py` (`.apk/.apks/.xapk/.apkm`/split dir), `fingerprint.py` (launcher activity + UI framework), `IngestManifest` extensions, `EmulatorManager.install_apks`.
- [x] 3.3 Phase 2 static UI lexicon shipped: `ui_lexicon.py` + `ui_static.py` over `strings.xml`, layouts, smali, JS assets with obfuscated-ID penalty.
- [x] 3.4 Phase 3 dynamic prober + compiler shipped: `ui_device.py`, `ui_diff.py`, `ui_prober.py` (Probes 1–6), `vision_fallback.py` (OpenProxy Gate 1 OpenAI-compatible endpoint + Set-of-Mark), `skill_compiler.py` (`compile_skill`, `write_skill`, `verify_skill`).
- [x] 3.5 Phase 4 runtime controller shipped: `skill_registry.py`, `device_pool.py`, `selector_resolver.py`, `state_machine.py`, `stream_watcher.py` (Signals A–E), `extractor.py` (clipboard → DOM → scroll-stitch), `controller.py`.
- [x] 3.6 Phase 5 servers + gateway wiring shipped: `mcp_server.py` (8 tools), `rest_api.py` (`/v1/models`, `/v1/chat/completions` blocking + SSE, `/v1/apps/{id}/new_chat|stop|state`), `cli.py` (`compile|verify|serve-mcp|serve-api`), `orchestrator.py` profile `api|uichat|both`, `jobs.py` upload/events/log/artifact, `main.py` `/skills*`, `/apps/{id}/skill.md`, `/jobs/upload|result|events|log|artifact`, `/v1` router mount.
- [x] 3.7 Phase 6 `apk-skill-project` wiring shipped: gateway-mode `pipeline-api.js`, job-type selector + "Compile AI-Chat SKILL.md" in `pipeline-panel-view.js`, runtime SKILL.md card in `mods-view.js`, `buildStep4RuntimeMCP()` in `mcp-setup.js`, `MCP_SETUP_INSTRUCTIONS` section, browser static-only `ui/skill-md/runtime-skill.js` fallback.
- [x] 3.8 Phase 7 CI/Docker/docs shipped: `analyze-apk.yml` `uichat-static` job, `scripts/ci_analyze.py --profile --static-only`, `docker-compose.yml` `runtime` service + `./skills` mount, `README.md` apk2skill section.

### Architectural Integration Diagram — Section 3

```mermaid
flowchart TB
classDef existing fill:#1e293b,stroke:#64748b,color:#f8fafc,stroke-width:1px;
classDef added fill:#065f46,stroke:#10b981,color:#ecfdf5,stroke-width:2px;
classDef browser fill:#7c2d12,stroke:#f97316,color:#fff7ed,stroke-width:2px;
classDef external fill:#1e1b4b,stroke:#6366f1,color:#e0e7ff,stroke-width:2px;
subgraph Existing_Workspace ["Pre-Existing Workspace Modules Reused"]
  ING["apps/extractor/src/ingest.py IngestManifest"];
  EMU["apps/analyzer/src/emulator.py EmulatorManager"];
  ORCH["apps/gateway/src/orchestrator.py Orchestrator"];
  JOBS["apps/gateway/src/jobs.py JobManager"];
  MAIN["apps/gateway/src/main.py FastAPI"];
  SCHEMA["packages/core_schema ActionCatalog and TraceRecord"];
end
subgraph Shipped_apk2skill ["Shipped apk2skill Integration"]
  TAX["packages/core_schema/models ui_taxonomy and skill_spec"];
  CONT["apps/extractor/src container and fingerprint"];
  UIST["apps/extractor/src ui_static and ui_lexicon"];
  PROBE["apps/analyzer/src ui_prober and ui_diff and ui_device"];
  VISION["apps/analyzer/src vision_fallback.py OpenProxy Gate 1"];
  COMP["apps/gateway/src skill_compiler.py"];
  RUNTIME["apps/runtime/src controller device_pool selector_resolver state_machine stream_watcher extractor"];
  SERVERS["apps/runtime/src mcp_server.py and rest_api.py and cli.py"];
  SKILLS["skills/skill_id/SKILL.md"];
end
subgraph Browser_Client ["apk-skill-project Browser Client"]
  PAPI["ui/pipeline-api.js Gateway Mode"];
  PANEL["ui/pipeline-panel-view.js Compile AI-Chat SKILL.md"];
  RUNTIMEJS["ui/skill-md/runtime-skill.js Static Fallback"];
  MCPDOC["ui/skill-md/mcp-setup.js Runtime MCP Docs"];
end
ING -->|"extended by"| CONT;
CONT -->|"feeds"| UIST;
EMU -->|"wrapped by"| PROBE;
UIST -->|"static candidates"| COMP;
PROBE -->|"dynamic findings"| COMP;
VISION -->|"optional role resolution"| PROBE;
COMP -->|"uses"| TAX;
COMP -->|"writes"| SKILLS;
ORCH -->|"profile uichat"| COMP;
JOBS -->|"runs"| ORCH;
MAIN -->|"exposes skills and jobs"| JOBS;
SKILLS -->|"loaded by"| RUNTIME;
RUNTIME -->|"exposed via"| SERVERS;
MAIN -->|"mounts /v1 router"| SERVERS;
PANEL -->|"submits via"| PAPI;
PAPI -->|"POST /jobs/upload"| MAIN;
RUNTIMEJS -->|"browser-only SKILL.md"| SKILLS;
MCPDOC -->|"documents"| SERVERS;
class ING,EMU,ORCH,JOBS,MAIN,SCHEMA existing;
class TAX,CONT,UIST,PROBE,COMP,RUNTIME,SERVERS,SKILLS added;
class PAPI,PANEL,RUNTIMEJS,MCPDOC browser;
class VISION external;
```

### Section 3 Review Summary

- **Existing Code Reused (95% Rule):** `apps/extractor/src/ingest.py` + `parsers/` registry, `apps/analyzer/src/emulator.py` + `frida_runner.py` + `capture.py`, `apps/gateway/src/orchestrator.py` + `jobs.py` + `main.py`, `packages/core_schema`, `packages/openapi_gen`; `apk-skill-project/ui/pipeline-api.js` + `pipeline-panel-view.js` + `mods-view.js` + `skill-md/*`. No duplicate emulator, job queue, auth, or gateway infrastructure.
- **New Modules:** `apps/runtime/` (controller, device pool, selector resolver, state machine, stream watcher, extractor, MCP server, REST API, CLI), `apps/gateway/src/skill_compiler.py`, `apps/extractor/src/{container,fingerprint,ui_lexicon,ui_static}.py`, `apps/analyzer/src/{ui_device,ui_diff,ui_prober,vision_fallback}.py`, `packages/core_schema/models/{ui_taxonomy,ui_candidate,ui_snapshot,skill_spec}.py`, `apk-skill-project/ui/skill-md/runtime-skill.js`.
- **Verification:** `python -m ruff check .` → All checks passed; `python -m pytest tests/ -q` → 424 passed (328 existing + 96 new); `docker-compose.yml` YAML validated (`gateway`, `emulator`, `runtime`; `runtime` profile `uichat`); JS syntax checks + Node harness `ALL JS HARNESS CHECKS PASSED`; browser static SKILL.md parsed by Python `SkillSpec.from_markdown` (`chat-android`).
- **Vision fallback:** OpenProxy Gate 1 client key (`tier_level: gate1_unlimited`, label `shadow-apk-gateway:apk2skill-vision`) stored in gitignored `.env` as `OPENPROXY_API_KEY`; verified HTTP 200 via `https://free.zero-api.dev/v1` with `OPENPROXY_VISION_MODEL=auto`.
- **Open items:** `apk-skill-project` changes remain uncommitted pending approval; `capy/apk2skill-integration` branch PR pending.

---

## Section 4: CodeRabbit Review Fixes — Runtime Correctness, Compiler, Deployment (Completed: 2026-12-31)

- [x] 4.1 Major fixes: latest-response selector resolves the last matching message (`selector_resolver.py` role-aware `resolve`); SSE emits final extracted text when no deltas were sent (`rest_api.py`); Dockerfile installs `adb` + `uichat` extras and compose shares a `skills` named volume owned by the `gateway` user (`Dockerfile`, `docker-compose.yml`).
- [x] 4.2 Runtime fixes: foreground package read from device activity; auth/modal rechecked after app launch; clipboard write failures raise `DeviceError`, sentinel confirmed before Copy tap, stale clipboard rejected, controller falls back to `input_text`; XPath first step resolves against root nodes; registry skips invalid UTF-8 and auto-refreshes on file changes; REST `/health` auth-exempt; prompt usage from prompt; timeout/error mapped to 504/502 and SSE error events.
- [x] 4.3 Compiler/prober fixes: `verified_dynamically` requires dynamic selector chains for required roles; live verification compares all required roles against `roles_resolved`; state rules use role evidence or text fallback; `IDLE_ACTIVE_CHAT` requires a response node; prober checks prompt injection, auth after Send, stop-button visibility before completion, keeps timeout separate, writes XML for polling snapshots, and verifies clipboard sentinel.
- [x] 4.4 Schema/ingestion fixes: `normalized_bounds` validated as two finite 0..1 coordinates; `schema_version` required and validated on load; unknown blocks skipped before parsing; fence regex matches standalone lines; non-UTF-8 container metadata skipped; `ContainerError` translated to `IngestError`; `android:id/` namespace preserved; repeated resource IDs paired one-to-one in snapshot diff; `Override size` preferred; `uiautomator2` errors wrapped in `DeviceError`.
- [x] 4.5 Job/artifact fixes: `verified` and `verifiedDynamically` come from the compiled skill's verification result; each job stores an immutable `skills/<id>/SKILL.md` snapshot packaged into its artifact zip; cancel and crash publish terminal `failed` events; event stream rechecks terminal state after keep-alive timeout; verify route maps `DeviceError` to 503.

### Architectural Integration Diagram — Section 4

```mermaid
flowchart TB
classDef existing fill:#1e293b,stroke:#64748b,color:#f8fafc,stroke-width:1px;
classDef fixed fill:#065f46,stroke:#10b981,color:#ecfdf5,stroke-width:2px;
classDef deploy fill:#7c2d12,stroke:#f97316,color:#fff7ed,stroke-width:2px;
subgraph Existing_apk2skill ["Existing apk2skill Modules Extended"]
  RES["selector_resolver.py role-aware resolve"];
  EXT["extractor.py clipboard sentinel"];
  CTRL["controller.py readiness and foreground"];
  REST["rest_api.py SSE and usage"];
  COMP["skill_compiler.py states and verification"];
  PROBE["ui_prober.py probes 1 to 6"];
  JOBS["jobs.py and orchestrator.py snapshots"];
  SCHEMA["skill_spec.py and ui_taxonomy.py validation"];
end
subgraph Fixed_Behavior ["Review Fixes"]
  LAST["Latest response last match"];
  SSE["Final text emitted before DONE"];
  CLIP["Clipboard failure fallback"];
  AUTH["Auth recheck after launch"];
  VERIFY["Dynamic verification flags"];
  SNAP["Immutable job skill snapshot"];
  EVENTS["Terminal job events"];
  REG["Registry auto refresh"];
end
subgraph Deployment ["Deployment"]
  DOCKER["Dockerfile adb and uichat extras"];
  VOL["Compose skills named volume"];
  HEALTH["Runtime health endpoint"];
end
RES -->|"fixes"| LAST;
EXT -->|"fixes"| CLIP;
CTRL -->|"fixes"| AUTH;
REST -->|"fixes"| SSE;
COMP -->|"fixes"| VERIFY;
PROBE -->|"feeds"| COMP;
JOBS -->|"fixes"| SNAP;
JOBS -->|"fixes"| EVENTS;
SCHEMA -->|"validates"| COMP;
DOCKER -->|"enables"| VOL;
VOL -->|"serves"| HEALTH;
class RES,EXT,CTRL,REST,COMP,PROBE,JOBS,SCHEMA existing;
class LAST,SSE,CLIP,AUTH,VERIFY,SNAP,EVENTS,REG fixed;
class DOCKER,VOL,HEALTH deploy;
```

### Section 4 Review Summary

- **Existing Code Reused (95% Rule):** all fixes extend the modules introduced in Section 3; no new runtime or compiler modules were added.
- **Verification:** `python -m ruff check .` → All checks passed; `python -m pytest tests/ -q` in a clean Python 3.11 venv → 473 passed (49 new tests covering every finding); `docker-compose.yml` YAML validated (`gateway`, `emulator`, `runtime`; volumes `data`, `output`, `skills`).
- **Open items:** `apk-skill-project` changes remain uncommitted pending approval; follow-up PR on `capy/apk2skill-review-fixes` pending.

---

### Section 5: Web Console Merge, Console API, AI Gateway, Real Device Plane, and Docker (Completed: 2026-12-31 07:55)

- [x] 5.1 Console API: added `apps/gateway/src/console/` (`store.py`, `signals.py`, `diff.py`, `dto.py`, `keys.py`, `router.py`) backed by SQLite at `GATEWAY_DATA_DIR/console.db`; wired into `main.py` and exempted `/api/` from the gateway auth middleware so the console enforces its own scope model. Added `tests/test_console_api.py` (9 tests).
- [x] 5.2 Next.js 16 console merged into `web/`: 13 views, Prisma schema trimmed to workflow templates/runs + pilot chat, proxied API route directories removed, runtime catch-all proxy `src/app/api/[...path]/route.ts` forwards `/api/*` to `GATEWAY_URL`, and `next.config.ts` reduced to standalone output.
- [x] 5.3 AI gateway: OpenProxy OpenAI-compatible upstream (`src/lib/ai/upstream.ts`), live `/models` catalog with 60s cache and `auto` router fallback (`src/lib/ai/models.ts`), key verification and usage metering through the Python gateway (`src/lib/ai/auth.ts`), compiled apk2skill skills exposed on `/v1/models` and routed to the Python runtime (`src/lib/ai/skills.ts`), and OpenProxy multimodal vision for the AI pilot (`src/lib/ai/vision.ts`).
- [x] 5.4 Real device plane: `src/lib/templates/device.ts` now drives the real Android device through `PhoneRuntime` and `deviceBridge` (launch, foreground wait, taps, keystrokes, file push, send, screenshot, login, guarded shell, UI-dump probes); no simulated world state. `device-service` gained `/push` and env-parameterized paths/ports; `damru-service` is live-only and refuses sessions when offline; `pipeline-ws` endpoint/port are env-configurable.
- [x] 5.5 Build and verification: `pnpm install` (pnpm 12 with `allowBuilds`), `pnpm typecheck` (Next app + Bun mini-services), `pnpm lint` (0 errors), `pnpm build` (Next 16.5.3 standalone + postbuild), Python `pytest` 482 passed, `ruff check` clean. Live smoke tests against the running gateway + standalone console verified key creation, live `/v1/models`, non-streaming and streaming chat completions, usage metering, and console endpoints (`/api/stats`, `/api/apps`, `/api/actions`, `/api/review`, `/api/audit`, `/api/analytics`, `/api/diff/matrix`, `/api/jobs`, `/api/damru/*`, `/api/templates`, `/api/runs`, `/api/agent/chat`, `/api/device`).
- [x] 5.6 Docker and docs: added `web/Dockerfile`, `web/Dockerfile.services`, `web/.dockerignore`, root `.dockerignore`, compose services `web`, `web-migrate`, `mini-services`, and static override profiles; updated `README.md` with the Web Console architecture, environment table, run instructions, verification commands, and Docker usage.

#### Architectural Integration Diagram — Section 5

```mermaid
flowchart TB
classDef existing fill:#1e293b,stroke:#64748b,color:#f8fafc,stroke-width:1px;
classDef added fill:#065f46,stroke:#10b981,color:#ecfdf5,stroke-width:2px;
classDef verified fill:#7c2d12,stroke:#f97316,color:#fff7ed,stroke-width:2px;
classDef deploy fill:#1e1b4b,stroke:#6366f1,color:#e0e7ff,stroke-width:2px;
subgraph Existing_Gateway ["Existing Python Gateway Modules Reused"]
  MAIN["apps/gateway/src/main.py FastAPI app"];
  EXEC["executor.py and session.py"];
  JOBS["jobs.py job manager"];
  AUTH["auth.py API key middleware"];
  CAT["catalog loader and examples/quickstart"];
end
subgraph Added_Console_API ["Added Console API in apps/gateway/src/console"]
  STORE["store.py SQLite console store"];
  ROUTER["router.py /api/* endpoints"];
  KEYS["keys.py scopes rate limit metering"];
  DTO["dto.py and signals.py and diff.py"];
end
subgraph Added_Web_Console ["Added Next.js Console in web/"]
  UI["13 views and phone chat UI"];
  PROXY["api catch-all runtime proxy"];
  PRISMA["Prisma templates runs and pilot chat"];
  AIGW["/v1 AI gateway with OpenProxy and skills"];
  DEVICE["real device plane and device-service"];
  DAMRU["live-only damru-service and pipeline-ws"];
end
subgraph Deployment ["Docker and Docs"]
  WEBDOCKER["web/Dockerfile standalone"];
  SERVICES["web/Dockerfile.services Bun"];
  COMPOSE["docker-compose web and web-migrate and mini-services"];
  README["README Web Console section"];
end
MAIN -->|"mounts"| ROUTER;
ROUTER -->|"persists"| STORE;
ROUTER -->|"authorizes"| KEYS;
ROUTER -->|"maps"| DTO;
ROUTER -->|"reuses"| EXEC;
ROUTER -->|"reuses"| JOBS;
AUTH -->|"exempts /api/"| ROUTER;
UI -->|"calls"| PROXY;
PROXY -->|"forwards /api/*"| ROUTER;
UI -->|"reads and writes"| PRISMA;
UI -->|"calls"| AIGW;
AIGW -->|"verifies and meters"| KEYS;
AIGW -->|"uses live catalog"| OPENPROXY["OpenProxy /models and chat completions"];
DEVICE -->|"adb and uiautomator"| ANDROID["Real Android device or emulator"];
DAMRU -->|"live preflight"| DAMRUHOST["Damru host and Redroid workers"];
WEBDOCKER -->|"serves"| UI;
SERVICES -->|"runs"| DEVICE;
SERVICES -->|"runs"| DAMRU;
COMPOSE -->|"orchestrates"| WEBDOCKER;
COMPOSE -->|"orchestrates"| SERVICES;
README -->|"documents"| UI;
class MAIN,EXEC,JOBS,AUTH,CAT existing;
class STORE,ROUTER,KEYS,DTO,UI,PROXY,PRISMA,AIGW,DEVICE,DAMRU added;
class OPENPROXY,ANDROID,DAMRUHOST verified;
class WEBDOCKER,SERVICES,COMPOSE,README deploy;
```

#### Section 5 Review Summary

- **Existing Code Reused (95% Rule):** the console API extends the existing FastAPI app, catalog loader, executor, session store, job manager, and auth middleware; the Next.js console reuses the existing 13-view UI, workflow engine, Prisma client, and device bridge rather than creating parallel services.
- **Live AI Model Discovery Proof:** OpenProxy `/models` was queried live on 2026-12-31 and returned the current catalog (including `auto`, `fast`, `smart`, `best`, `code`, `squad-fast`, `squad-smart`, `miniapps-*`, `reap-*`, `rea-hybrid`, `harvest`); the gateway resolves every model request against that live catalog and falls back only to OpenProxy's dynamic `auto` router, never to a static or oldest model id.
- **Verification:** `pytest tests/ -q` → 482 passed; `ruff check .` → All checks passed; `pnpm typecheck` → clean (Next app + Bun mini-services); `pnpm lint` → 0 errors; `pnpm build` → Next.js 16.5.3 standalone build succeeded; live smoke tests verified key creation, `/v1/models`, non-streaming and streaming chat completions, usage metering, and all console API groups through the Next.js runtime proxy.
- **Open items:** `apk-skill-project` changes remain uncommitted pending approval; the web console work is ready to commit and open as a PR on `shadow-apk-gateway`.


---

### Section 6: Web Console Pipeline Parity, Runtime Skills, MCP Setup, and Custom Ports (Completed: 2026-12-31 12:00)

- [x] 6.1 Gateway pipeline parity: extended `PipelineJob`/`JobManager` with `skip_dynamic`, added `to_job_dto` skill/profile/verification fields, shared `job_event_stream` SSE helper, and console routes `GET /api/jobs/{id}/result`, `/events`, `/log`, `/artifact`, `GET /api/skills`, `/api/skills/{id}`, `/skill.md`, `/mcp`, `POST /api/skills/{id}/verify`, `GET /api/apps/{id}/skill.md`; `POST /api/jobs` accepts multipart `apk`/`apk_file`/`file` plus `profile`, `skip_dynamic`, `skip_review`, `device_serial`, `vision_model`, `webhook_url`.
- [x] 6.2 Web console pipeline: rewrote `PipelineView.tsx` to upload the real APK via `submitPipelineJob`, expose profile (`api`/`uichat`/`both`) and skip/device/vision/webhook controls, render skill/verification/warning/needsHuman fields, and link SKILL.md, skill.json, artifact ZIP, job.log, result JSON, verify and MCP setup; added SSE per-job stream and compiled-skills panel.
- [x] 6.3 Runtime Skills view: added `SkillsView.tsx` and shared `SkillMcpDialog.tsx`, wired into `page.tsx` nav/shortcuts and `CommandPalette.tsx`; updated `PipelineToaster.tsx` and `pipeline-ws` to carry `skillId`, `profile`, `verified`, `needsHuman`, `warnings`, and failed-job events.
- [x] 6.4 Custom ports: replaced every default port across Python, Next.js, Bun mini-services, Caddy, Dockerfiles, compose, env examples, README, docs and examples with gateway 18473, console 17321, pipeline-ws 17303, Damru 17310/17311, device 17312/17313, Caddy 17381, MCP HTTP 17382, runtime API 18474, emulator host mappings 17354/17355.
- [x] 6.5 Docs and verification: updated README (14 views, Pipeline & Runtime Skills, console API table, ports table), DocsView (L6 UI Skill, profiles section, MCP setup, FAQ, M11), and `docs/plans/apk2skill-integration-plan.md`; `pytest tests/test_console_api.py` 12 passed, `ruff check` clean, `pnpm typecheck`/`pnpm lint`/`pnpm build` clean.

#### Architectural Integration Diagram — Section 6

```mermaid
flowchart TB
classDef existing fill:#1e293b,stroke:#64748b,color:#f8fafc,stroke-width:1px;
classDef added fill:#065f46,stroke:#10b981,color:#ecfdf5,stroke-width:2px;
classDef verified fill:#7c2d12,stroke:#f97316,color:#fff7ed,stroke-width:2px;
subgraph Existing_Gateway ["Existing Gateway Modules Reused"]
  ORCH["orchestrator.py PipelineJob and stages"];
  JOBS["jobs.py JobManager"];
  MAIN["main.py FastAPI app"];
  SKILLREG["SkillRegistry and skill_compiler.py"];
  RUNTIME["apps/runtime MCP server and API"];
end
subgraph Added_Console_Pipeline ["Added Console Pipeline and Skills API"]
  DTO["console/dto.py job and skill DTO fields"];
  SKILLS["console/skills.py MCP payload and verification DTO"];
  STREAM["console/job_stream.py shared SSE stream"];
  ROUTER["console/router.py jobs and skills routes"];
end
subgraph Added_Web_UI ["Added Web Console Pipeline and Runtime Skills UI"]
  PIPE["PipelineView.tsx real upload and artifacts"];
  SKILLVIEW["SkillsView.tsx compiled skills list"];
  MCPDIALOG["SkillMcpDialog.tsx MCP setup"];
  PCLIENT["lib/pipeline/client.ts multipart and SSE"];
  SCLIENT["lib/skills/client.ts skills and verify"];
  TOASTER["PipelineToaster.tsx and pipeline-ws skill events"];
end
subgraph Ports_Docs ["Custom Ports and Documentation"]
  PORTS["Custom ports across Python web compose Caddy"];
  README["README and DocsView and tasks ledger"];
end
ORCH -->|"skip_dynamic and profile"| JOBS;
JOBS -->|"job dict"| DTO;
SKILLREG -->|"SkillSpec"| SKILLS;
SKILLS -->|"MCP config and verification"| ROUTER;
DTO -->|"job DTO"| ROUTER;
STREAM -->|"SSE frames"| ROUTER;
MAIN -->|"mounts"| ROUTER;
PIPE -->|"multipart upload"| PCLIENT;
PCLIENT -->|"POST /api/jobs"| ROUTER;
PIPE -->|"SSE and result and artifact"| ROUTER;
SKILLVIEW -->|"GET /api/skills"| SCLIENT;
SCLIENT -->|"skills and verify"| ROUTER;
MCPDIALOG -->|"GET /api/skills id mcp"| SCLIENT;
TOASTER -->|"skillId and profile events"| PIPE;
ROUTER -->|"reuses"| JOBS;
ROUTER -->|"reuses"| SKILLREG;
ROUTER -->|"reuses"| RUNTIME;
PORTS -->|"configures"| MAIN;
PORTS -->|"configures"| PIPE;
README -->|"documents"| PIPE;
README -->|"documents"| SKILLVIEW;
class ORCH,JOBS,MAIN,SKILLREG,RUNTIME existing;
class DTO,SKILLS,STREAM,ROUTER,PIPE,SKILLVIEW,MCPDIALOG,PCLIENT,SCLIENT,TOASTER added;
class PORTS,README verified;
```

#### Section 6 Review Summary

- **Existing Code Reused (95% Rule):** the console pipeline extends the existing `PipelineJob`, `JobManager`, `SkillRegistry`, `skill_compiler`, and `apps/runtime` MCP server; the web console reuses the existing Pipeline view, socket.io stream, toaster, and command palette rather than adding parallel services.
- **Verification:** `pytest tests/test_console_api.py -q` → 12 passed; `ruff check` on changed Python files → clean; `pnpm typecheck` → clean; `pnpm lint` → 0 errors; `pnpm build` → Next.js 16.5.3 standalone build succeeded.
- **Open items:** live end-to-end APK smoke test on custom ports pending; `apk-skill-project` changes remain uncommitted pending approval.


---

### Section 7: Admin Login with Mandatory Google 2FA, Aether AI Phone Clone, ShadowOS ROM, and Public Deployment (Completed: 2026-12-31 12:45)

- [x] 7.1 Gateway auth: added `apps/gateway/src/console/auth.py` (bcrypt + legacy SHA-256 verification, pyotp TOTP with ±1 step window and SQLite replay protection, HS256 JWT sessions with issuer/expiry/jti, per-IP/per-username login rate limiting, setup token bootstrap, password change, 2FA enrollment/rotation, session revocation) and `auth_sessions`/`auth_state` tables in `console/store.py`.
- [x] 7.2 Console auth routes and enforcement: added `/api/auth/status`, `/login`, `/logout`, `/session`, `/setup/begin`, `/setup/complete`, `/change-password`, `/2fa/setup`, `/2fa/rotate`, `/2fa/rotate/complete` to `console/router.py`; `_authorize` now requires an admin session or valid `X-Api-Key` when `GATEWAY_AUTH_REQUIRED=true`; `main.py` instantiates `AuthManager`; added `pyotp`, `qrcode[pil]`, `PyJWT`, `bcrypt` to `pyproject.toml`.
- [x] 7.3 Web login portal: added ARTEX-RAVERSE-style split-screen `web/src/app/login/page.tsx` with mandatory 6-digit Google Authenticator field, first-run QR enrollment, rate-limit countdown, and `web/src/lib/auth/client.ts`; added `web/src/proxy.ts` route guard that verifies the session with the gateway for pages and `/api/*` (except `/api/auth/*` and BYOK `/v1/*`); added `SessionMenu.tsx` with change password, 2FA enrollment, 2FA rotation and sign out; hardened `api/[...path]/route.ts` so the operator key is not injected for browser requests when auth is required.
- [x] 7.4 adb resolution fix: `resolve_adb_path()` now checks `GATEWAY_ADB_PATH`/`ADB_PATH`, `ANDROID_HOME`/`ANDROID_SDK_ROOT`, `PATH`, and common Windows/Linux SDK locations; `emulator.py`, `frida_runner.py` and `orchestrator.py` reuse it; `AdbDevice` reports an actionable error; dynamic UI probing no longer fails with “adb not found”.
- [x] 7.5 Aether clone and ROM: cloned `/opt/vcloud-phone-data` to `/opt/shadow-aether-phone-data`, started `shadow-aether-phone` from `aether-phone:golden` on ADB `127.0.0.1:17356` (vivo V2247, Android 13), built `ShadowOS-ROM-v1.zip` + `shadow-os-v1-prod.json` from the AetherOS v4 Magisk-module overlay with rebranded `shadow-*` modules, and wired `GATEWAY_RUNTIME_DEVICE=127.0.0.1:17356`.
- [x] 7.6 Server deployment: cloned the repo to `/opt/shadow-apk-gateway/repo`, installed the Python venv and web dependencies, built the Next.js standalone console, copied the Aether admin TOTP config to `/opt/shadow-apk-gateway/data/auth.json`, and started dedicated systemd units for gateway, console, pipeline-ws, Damru, device-service and Caddy on custom ports 18473/17321/17303/17310/17311/17312/17313/17381.
- [x] 7.7 Public exposure: added Cloudflare tunnel ingress `shadow-apk-gateway.zero-api.dev` to `http://127.0.0.1:17381` and a proxied CNAME to the tunnel; verified public `/login` 200, `/api/auth/status` 200, unauthenticated `/api/stats` 401, unauthenticated page 307 to `/login`, and wrong login 401.
- [x] 7.8 Verification: `pytest tests/ -q` → 495 passed (including 10 new auth tests); `ruff check` clean; server `pnpm build` succeeded; end-to-end auth script on the server verified setup, login, session cookie, logout and re-login; a real `uichat` pipeline job on `127.0.0.1:17356` completed with no warnings and produced `ui_dynamic_findings.json` + `ui_snapshots/01_idle.xml`/`01_idle.png`.

#### Architectural Integration Diagram — Section 7

```mermaid
flowchart TB
classDef existing fill:#1e293b,stroke:#64748b,color:#f8fafc,stroke-width:1px;
classDef added fill:#065f46,stroke:#10b981,color:#ecfdf5,stroke-width:2px;
classDef verified fill:#7c2d12,stroke:#f97316,color:#fff7ed,stroke-width:2px;
subgraph Existing_Gateway ["Existing Gateway Modules Reused"]
  ROUTER["console/router.py API and auth enforcement"];
  STORE["console/store.py SQLite console store"];
  MAIN["main.py FastAPI app and ConsoleDeps"];
  ORCH["orchestrator.py dynamic UI probing"];
  DEVICE["ui_device.py adb device abstraction"];
end
subgraph Added_Auth ["Added Admin Auth and 2FA"]
  AUTH["console/auth.py AuthManager and TOTP"];
  ROUTES["api/auth routes status login setup 2fa"];
  LOGIN["web login page ARTEX style portal"];
  GUARD["web proxy.ts session route guard"];
  MENU["SessionMenu.tsx password and 2FA controls"];
end
subgraph Added_Phone ["Added Aether Clone and ShadowOS ROM"]
  CLONE["shadow-aether-phone container on 17356"];
  ROM["ShadowOS-ROM-v1.zip and manifest"];
  ADBFIX["resolve_adb_path env SDK PATH fallback"];
end
subgraph Added_Deploy ["Added Public Deployment"]
  CADDY["Caddy 17381 reverse proxy and XTransformPort"];
  TUNNEL["Cloudflare tunnel ingress and CNAME"];
  UNITS["systemd units gateway console services"];
end
ROUTER -->|"delegates sessions and TOTP"| AUTH;
AUTH -->|"persists sessions and replay state"| STORE;
MAIN -->|"instantiates AuthManager"| AUTH;
ROUTES -->|"calls AuthManager"| AUTH;
LOGIN -->|"POST api/auth/login"| ROUTES;
GUARD -->|"verifies shadow_session"| ROUTES;
MENU -->|"change password and 2FA"| ROUTES;
ORCH -->|"uses resolved adb path"| DEVICE;
ADBFIX -->|"resolves adb binary"| DEVICE;
CLONE -->|"ADB serial 127.0.0.1:17356"| DEVICE;
ROM -->|"overlay for"| CLONE;
CADDY -->|"proxies to console 17321"| LOGIN;
TUNNEL -->|"routes hostname to"| CADDY;
UNITS -->|"run"| MAIN;
UNITS -->|"run"| LOGIN;
class ROUTER,STORE,MAIN,ORCH,DEVICE existing;
class AUTH,ROUTES,LOGIN,GUARD,MENU,CLONE,ROM,ADBFIX added;
class CADDY,TUNNEL,UNITS verified;
```

#### Section 7 Review Summary

- **Existing Code Reused (95% Rule):** extended the existing FastAPI console router/store, `ConsoleDeps` wiring, `ui_device` abstraction, orchestrator dynamic probing, Next.js console layout, API proxy, and UI component library; no parallel auth service or duplicate device layer was created.
- **Verification:** `pytest tests/ -q` → 495 passed; `ruff check` clean; server `pnpm build` succeeded; public `https://shadow-apk-gateway.zero-api.dev` verified (login page 200, auth status 200, unauthenticated API 401, unauthenticated page redirect, wrong login 401); server E2E auth script verified setup/login/session/logout/re-login; real `uichat` job on `127.0.0.1:17356` completed with no warnings and produced dynamic UI findings and snapshots.
- **Open items:** the production admin password/TOTP entry is the existing Aether `admin_totp.json` copied to `/opt/shadow-apk-gateway/data/auth.json`; the operator should sign in with the existing Aether credentials and rotate the password/2FA from the session menu if desired. The new branch `capy/admin-auth-aether-rom` is pushed and PR #5 is open.
- [x] 7.9 Reproducible ROM build: added `scripts/build-shadowos-rom.sh` (parameterized source ROM + output dir), verified it rebuilds `ShadowOS-ROM-v1.zip` and `shadow-os-v1-prod.json` on the server, and documented the command in README.


---

### Section 8: Aether AI Phone Parity and Live Capture Pipeline Integration (Completed: 2026-12-31 13:20)

- [x] 8.1 Clone parity audit: compared Magisk modules, boot scripts, system properties, and SELinux xattrs between `vcloud-phone` (127.0.0.1:5556) and `shadow-aether-phone` (127.0.0.1:17356); restored the clone's Magisk init files/xattrs so `magiskd` starts at boot and `su -c id` returns `uid=0(root)`.
- [x] 8.2 Persistent identity parity: wired the existing `/data/adb/spoof_vivo_v2247.sh` into boot via `/data/adb/service.d/spoof_vivo_v2247.sh`, synced the mimicry `active.json` profile from the original, and added the mimicry module `service.sh` so the existing clock/injector watchdog starts at boot. Reboot verification matched `ro.debuggable=0`, `ro.adb.secure=1`, V2247 build fingerprint/description, `ro.hardware=mt6769`, and Vodafone telephony props.
- [x] 8.3 Zygisk/Vector/LSPosed verification: confirmed Zygisk Next and Vector (`VectorZygiskBridge`) are active after reboot and LSPosed remains disabled on both phones.
- [x] 8.4 Live capture module: added `apps/analyzer/src/aether_capture.py` using the existing live Aether APK Lab MCP daemon at `http://127.0.0.1:8793` (11 servers, 223 tools) for staging, install, launch, screen recording, package info, UI dump with compressed fallback, screenshot, logcat, static analysis, Frida spawn/scripts/messages/detach, and optional proxy flow capture.
- [x] 8.5 Gateway pipeline wiring: added `PipelineStage.AETHER_CAPTURE`, job fields `aether_capture_path`/`aether_capture_ok`/`aether_capture`, default device serial resolution, and `GET /jobs/{job_id}/artifact/{file_path}`; `uichat` and `both` profiles now run live capture before dynamic probing.
- [x] 8.6 Console wiring: exposed capture fields in the job DTO, added `GET /api/jobs/{job_id}/artifact/{file_path}`, updated the Pipeline view with live capture status and artifact links, fixed `PhoneFrame` object-contain pointer mapping, and added clipboard paste/copy actions and PhoneView buttons.
- [x] 8.7 Verification: `pytest -q` in the service venv → 509 passed; `ruff check` clean; `npm run typecheck` and `npm run build` clean; live `both` job on `dev.zeroapi.openproxyai` produced `aether_capture/` artifacts (`device_info`, `package_info`, `foreground`, `ui_dump`, `screenshot`, `screen_record`, `logcat`, `static_analysis`, `frida_messages`, `aether_capture.json`) with `aether_capture_ok=true`; artifact downloads returned HTTP 200; live Settings tap/text test confirmed pointer mapping and text input.
- [x] 8.8 Documentation: added `docs/aether-capture-parity.md` and updated `README.md` with clone parity, live capture, artifact endpoints, and console input parity.

#### Architectural Integration Diagram — Section 8

```mermaid
flowchart TB
classDef existing fill:#1e293b,stroke:#64748b,color:#f8fafc,stroke-width:1px;
classDef added fill:#065f46,stroke:#10b981,color:#ecfdf5,stroke-width:2px;
classDef verified fill:#7c2d12,stroke:#f97316,color:#fff7ed,stroke-width:2px;
subgraph Existing_Live_Stack ["Existing Live Aether Stack Reused"]
  MCP["Aether APK Lab MCP daemon 8793 with 11 servers and 223 tools"];
  SPOOF["/data/adb/spoof_vivo_v2247.sh identity script"];
  MIMIC["mimicry_module clock_interval and injector"];
  MAGISK["Magisk Kitsune 31.0 with Zygisk Next and Vector"];
end
subgraph Added_Gateway ["Added Gateway Capture Integration"]
  CAP["apps/analyzer/src/aether_capture.py"];
  ORCH["orchestrator.py AETHER_CAPTURE stage"];
  ART["main.py artifact file endpoint"];
  DTO["console/dto.py capture fields"];
  CONSOLE["console/router.py artifact file route"];
end
subgraph Added_Console ["Added Console Input and Capture UI"]
  FRAME["PhoneFrame.tsx object-contain pointer mapping"];
  ACTIONS["device action route clipboard_paste and clipboard_copy"];
  PHONE["PhoneView.tsx clipboard buttons"];
  PIPE["PipelineView.tsx live capture badge and artifact links"];
end
subgraph Added_Parity ["Added Clone Boot Parity"]
  BOOTSPOOF["/data/adb/service.d/spoof_vivo_v2247.sh"];
  MODSVC["mimicry_module/service.sh"];
  XATTR["Magisk init files and SELinux xattrs"];
end
MCP -->|"called by"| CAP;
CAP -->|"runs inside"| ORCH;
ORCH -->|"persists artifacts for"| ART;
ART -->|"served through"| CONSOLE;
ORCH -->|"reported by"| DTO;
DTO -->|"rendered by"| PIPE;
FRAME -->|"sends taps to"| ACTIONS;
ACTIONS -->|"drives device service"| PHONE;
SPOOF -->|"invoked at boot by"| BOOTSPOOF;
MIMIC -->|"started at boot by"| MODSVC;
XATTR -->|"enables"| MAGISK;
MAGISK -->|"runs"| SPOOF;
class MCP,SPOOF,MIMIC,MAGISK existing;
class CAP,ORCH,ART,DTO,CONSOLE,FRAME,ACTIONS,PHONE,PIPE,BOOTSPOOF,MODSVC,XATTR added;
class ORCH,ART,DTO,CONSOLE,PIPE verified;
```

#### Section 8 Review Summary

- **Existing Code Reused (95% Rule):** reused the live Aether APK Lab MCP daemon, the existing `spoof_vivo_v2247.sh` identity script, the existing mimicry module scripts/profile, the existing `PipelineJob`/`JobManager`/`orchestrator` pipeline, the existing console DTO/router, and the existing PhoneFrame/PhoneView/device-action components.
- **Verification:** `pytest -q` → 509 passed; `ruff check` clean; `npm run typecheck` and `npm run build` clean; live `both` job completed with `aether_capture_ok=true` and all capture artifacts; artifact endpoints returned HTTP 200; clone reboot verified root, Magisk, Zygisk/Vector, and persistent identity/telephony props.
- **Open items:** the test APK `dev.zeroapi.openproxyai` launches a Firefox custom tab, so the UI prober pauses at the browser surface and `verified_dynamically` remains false for that wrapper; a native AI-chat APK will exercise Probes 1–6. Proxy capture is enabled on port 18891 but recorded zero flows for the browser wrapper.
