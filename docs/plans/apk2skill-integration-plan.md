# Integration Plan — `apk2skill` Blueprint × `shadow-apk-gateway` × `apk-skill-project`

> **Status:** Plan (no implementation yet). Written 2026-12-31.
> **Source blueprint:** `Universal Android AI-Chat App-to-SKILL & MCP_API Blueprint.md` (561 lines, 35.5 KB).
> **Repos in scope:** `usemanusai/shadow-apk-gateway` (Python 3.11+, FastAPI, Pydantic v2, Frida, Click) and `usemanusai/apk-skill-project` (browser ES-module app, no build step).

---

## 1. Executive Summary

The blueprint specifies **apk2skill**: a Python system that takes an Android AI-chat app package (`.apk`, `.apks`, `.xapk`, `.apkm`, or split directory), discovers its chat UI (static lexicon + live UIAutomator probing), compiles a machine-readable `SKILL.md` (YAML frontmatter + `# block: selectors|states|wait_profile|workflows`), and serves that app as both an **MCP server** (8 tools) and an **OpenAI-compatible REST API** (`/v1/models`, `/v1/chat/completions` with SSE streaming).

The two existing repos already own most of the substrate the blueprint needs:

| Blueprint need | Already in the repos | Gap |
| :--- | :--- | :--- |
| APK unpack + manifest + components | `apps/extractor/src/ingest.py` (`ingest_apk`, `_parse_manifest`, `ComponentInfo.intent_filters`) | Split containers (`.apks/.xapk/.apkm`), launcher activity, UI-framework fingerprint |
| Static analysis parser registry | `apps/extractor/src/parsers/` (`register_parser`, `run_all_parsers`) | UI-chat lexicon parser (17 `ElementRole`s) |
| Emulator lifecycle | `apps/analyzer/src/emulator.py` (`EmulatorManager`) | `install-multiple`, screenshot/UI-dump helpers |
| Device UI interaction | `apps/analyzer/src/explorer.py` (`UIExplorer._dump_ui_hierarchy`, `_parse_clickable_elements`) | Active state prober (Probes 1–6), XML diff engine |
| Frida + capture + traces | `apps/analyzer/src/frida_runner.py`, `capture.py`, `trace_store.py`, `har_export.py` | Reuse as-is (and feed chat-app traffic into the API catalog) |
| Job queue + persistence + webhooks | `apps/gateway/src/jobs.py`, `orchestrator.py`, `main.py` (`/jobs`) | `profile` field, UI stages, skill artifacts, upload/events/log/artifact endpoints |
| Gateway REST + auth + audit + rate limit | `apps/gateway/src/main.py`, `auth.py`, `audit.py`, `rate_limit.py`, `executor.py` | Skill routes, `/v1/*` runtime router |
| Browser SKILL.md generator + pipeline client | `apk-skill-project/ui/skill-md/*`, `ui/pipeline-api.js`, `ui/pipeline-panel-view.js` | Gateway-compatible pipeline mode, "Compile AI-Chat SKILL.md" flow, runtime MCP docs |

**Recommendation:** implement `apk2skill` **inside `shadow-apk-gateway`** as a new `apps/runtime/` package plus extensions to `packages/core_schema`, `apps/extractor`, `apps/analyzer`, and `apps/gateway`, and wire `apk-skill-project` to it as a browser client. No new repository is needed; the blueprint's `src/apk2skill/...` tree maps 1:1 onto the gateway's existing `apps/` + `packages/` layout, and a thin `apk2skill` console script is registered in `pyproject.toml`.

---

## 2. Current State of the Repos (grounded inventory)

### 2.1 `shadow-apk-gateway`

```
apps/
  extractor/src/
    ingest.py            ingest_apk(apk_path, output_dir, apktool_path, force) -> IngestManifest
                         ingest_from_decompiled(dir) -> IngestManifest
                         _parse_manifest() -> package/version/sdk/permissions/components(intent_filters)
    cli.py               click CLI: analyze --apk|--smali-dir --out
    parsers/             registry: register_parser, run_all_parsers(manifest) -> list[RawStaticFinding]
                         retrofit.py, okhttp.py, webview.py, jsasset.py, deeplink.py
  analyzer/src/
    emulator.py          EmulatorManager(EmulatorConfig): create_avd, start_avd, wait_for_boot,
                         install_apk, start_app, stop_app, take_snapshot, restore_snapshot,
                         push_file, pull_file, shell, stop_avd, is_running; _serial = emulator-<port>
    frida_runner.py      FridaRunner(FridaConfig, serial): push_server, start_server, attach,
                         spawn_and_attach, run_script, run_script_source, run_all_scripts,
                         resolve_class/method, deobfuscate_*; mapping.txt support
    capture.py           CaptureSession(app_id, session_id): on_frida_message -> TraceRecord
    explorer.py          UIExplorer(serial, ExplorerConfig, adb_path): explore(package_name) -> list[dict]
                         _dump_ui_hierarchy(), _parse_clickable_elements(), _click_element(), _scroll_*, _press_back()
    trace_store.py       TraceStore(sqlite): create_session, store_trace(s), get_traces_by_session, correlate_ui_events
    har_export.py        export_har(records), export_har_json, import_har
  gateway/src/
    main.py              FastAPI app: /health, /apps, /apps/{id}/actions..., /apps/{id}/spec.json|yaml,
                         /apps/{id}/sessions..., /apps/{id}/audit, /apps/{id}/diff/{other}, /jobs...
    jobs.py              JobManager: submit(apk_path|apk_url, skip_dynamic, skip_review, webhook_url, reference_har),
                         get, list_jobs, cancel, shutdown; MAX_APK_DOWNLOAD_BYTES=512MB
    orchestrator.py      Orchestrator.run_pipeline(apk_path, skip_dynamic, skip_review, webhook_url,
                         reference_har, job); PipelineStage: QUEUED, INGESTING, STATIC_ANALYSIS,
                         DYNAMIC_ANALYSIS, MERGING, GENERATING, REVIEWING, REPLAYING, COMPLETE, FAILED;
                         _dynamic_analysis() wires EmulatorManager + FridaRunner + CaptureSession;
                         dynamic_analysis_available(); _emit() persists job.json + webhooks
    executor.py          Executor.execute(ExecutionRequest, session) -> ExecutionResult
    session.py           SessionManager (Fernet, rotation, disk store)
    auth.py / rate_limit.py / audit.py
    review_cli.py        list-actions, inspect, review, approve, stats, export (openapi|postman|curl|all), diff
packages/
  core_schema/models/    IngestManifest, RawStaticFinding, TraceRecord, ActionObject, ActionCatalog
  trace_model/src/       merger.merge(...), scorer.compute_confidence_score(...), inference.*
  openapi_gen/src/       OpenAPIGenConfig, generate_openapi(_json/_yaml)
  replay_engine/src/     Replayer, Differ
  api_diff/src/          diff_catalogs, CatalogDiff
scripts/ci_analyze.py    argparse CI entrypoint (Orchestrator + review_cli exports + api_diff)
tests/                   328 passing tests (pytest 9.2, Python 3.14)
```

### 2.2 `apk-skill-project`

```
main.js / state.js / index.html / styles.css / content/guides.js
ui/
  apk-parser.js          extractAPK(file) -> {zip, allFiles, categories, containerType, containerDiagnostics,
                         originalBytes, sourcePackageBytes, analysisTargetPath, editablePaths};
                         analyzeManifest(zip); readKeyFiles(zip, categories, editablePaths);
                         validateModsAgainstAPK(mods, allFiles, editablePaths);
                         applyModsToZIP(zip, mods); buildPatchedZip(...); downloadAPK(...)
  apk-signer.js          signAPK(zip, options) (V1+V2+V3, WebCrypto), verifySignedApkBytes(bytes)
  apk-workflow.js        runAutonomousWorkflow(zip, allFiles, categories, manifest, keyFiles, modelId,
                         onProgress, editablePaths) -> Promise<mods[]> (recon -> specialists -> validate -> fallback)
  ai-analysis.js         analyzeAndSuggestMods(fileContent, fileType, modelId, onProgress),
                         verifyModDiff(diff, originalContent, options), AI_CATEGORIES, MOD_SIDES, MOD_DIFFICULTY
  ai-provider.js         listModels(opts), callModel(params), extractText(result), getActiveProvider()
  skill-md/
    generator.js         generateSkillMd({apk, manifest, selectedMods, options}) -> markdown (MCP style)
    mobile-tutorial.js   generateMobileTutorialSkillMd(...) -> markdown (Gemini + MT Manager style)
    mod-steps.js         buildModSteps(...)
    mcp-setup.js         buildStep1AndroidMCP(), buildStep2ApkMCP(), buildStep3ReloadAndVerify()
    skillmd-workflow.js  runSkillMdGenerationWorkflow(apk, manifest, selectedMods, modelId, mode,
                         optionsOrCallback, onProgress) -> Promise<string>
  rebuild-handoff.js     buildRebuildHandoffBundle({apk, manifest, mods}) -> {bundleBytes, fileName, validation, report}
  pipeline-api.js        fetchPipelineHealth(baseUrl) -> GET /health
                         submitPipelineJob(baseUrl, bytes, filename) -> POST /jobs (multipart job_file)
                         fetchPipelineJob(baseUrl, jobId) -> GET /jobs/{id}/result
                         fetchPipelineEvents(baseUrl, jobId) -> GET /jobs/{id}/events
                         fetchPipelineLog(baseUrl, jobId) -> GET /jobs/{id}/log
                         getPipelineArtifactUrl(baseUrl, jobId) -> GET /jobs/{id}/artifact
  pipeline-panel-view.js renderPipelinePanel(container), submitCurrentSelection(), refreshPipelineJob(), 3s polling
  apk-tab/               actions.js, mods-view.js, analysis-view.js, chat-controller.js, chat-view.js,
                         summary-view.js, upload-view.js, browser-view.js, helpers.js
  tab-editor-view.js / editor-transformers.js / settings-view.js / dom.js / project-export.js
MCP_SETUP_INSTRUCTIONS   apk-mcp (mt_apk_*) + android-mcp tool reference
```

**Key seam:** `ui/pipeline-api.js` already speaks a backend contract (`/health`, `POST /jobs` multipart, `/jobs/{id}/result|events|log|artifact`) that **does not exist yet** in `shadow-apk-gateway` (whose `/jobs` is JSON `apk_path|apk_url` and has no result/events/log/artifact routes). That contract is the natural bridge between the two repos.

---

## 3. Target Architecture

```mermaid
flowchart TB
classDef existing fill:#1e293b,stroke:#64748b,color:#f8fafc,stroke-width:1px;
classDef extended fill:#065f46,stroke:#10b981,color:#ecfdf5,stroke-width:2px;
classDef added fill:#1e1b4b,stroke:#6366f1,color:#e0e7ff,stroke-width:2px;
classDef browser fill:#7c2d12,stroke:#f97316,color:#fff7ed,stroke-width:2px;
subgraph Browser ["apk-skill-project Browser App"]
  BUI["APK Tab and Pipeline Panel"];
  BAPI["ui/pipeline-api.js Gateway Mode"];
  BSKILL["Modding SKILL.md Generator"];
end
subgraph Gateway ["shadow-apk-gateway FastAPI"]
  MAIN["apps/gateway/src/main.py"];
  JOBS["apps/gateway/src/jobs.py JobManager"];
  ORCH["apps/gateway/src/orchestrator.py Orchestrator"];
  SKILLC["apps/gateway/src/skill_compiler.py NEW"];
  REG["apps/runtime/src/skill_registry.py NEW"];
end
subgraph Extract ["apps/extractor"]
  ING["ingest.py + container.py + fingerprint.py"];
  PARSERS["parsers/ HTTP parsers existing"];
  UISTATIC["ui_static.py + ui_lexicon.py NEW"];
end
subgraph Analyze ["apps/analyzer"]
  EMU["emulator.py EmulatorManager"];
  FRIDA["frida_runner.py + capture.py"];
  UIDEV["ui_device.py NEW adapter"];
  PROBER["ui_prober.py + ui_diff.py NEW"];
  VISION["vision_fallback.py NEW optional"];
end
subgraph Runtime ["apps/runtime NEW"]
  CTRL["controller.py + device_pool.py"];
  SEL["selector_resolver.py + state_machine.py"];
  WATCH["stream_watcher.py + extractor.py"];
  MCP["mcp_server.py FastMCP 8 tools"];
  REST["rest_api.py OpenAI-compatible /v1"];
end
subgraph Core ["packages/core_schema"]
  TAX["ui_taxonomy.py + skill_spec.py NEW"];
  OLD["ActionCatalog + TraceRecord existing"];
end
BUI -->|"POST /jobs/upload profile=uichat"| BAPI;
BAPI -->|"HTTP JSON and SSE"| MAIN;
BSKILL -->|"local download"| BUI;
MAIN -->|"delegates"| JOBS;
JOBS -->|"runs"| ORCH;
ORCH -->|"ingest"| ING;
ORCH -->|"HTTP parsers"| PARSERS;
ORCH -->|"UI lexicon"| UISTATIC;
ORCH -->|"dynamic"| EMU;
EMU --> UIDEV;
FRIDA -->|"traces"| OLD;
UIDEV --> PROBER;
PROBER --> VISION;
ORCH -->|"compile"| SKILLC;
SKILLC --> TAX;
SKILLC -->|"writes skills/id/SKILL.md"| REG;
REG --> CTRL;
CTRL --> SEL;
CTRL --> WATCH;
CTRL --> UIDEV;
MAIN -->|"mounts router"| REST;
REST --> CTRL;
MCP --> CTRL;
class BUI,BAPI,BSKILL browser;
class MAIN,JOBS,ORCH,ING,EMU,FRIDA,PARSERS,OLD existing;
class SKILLC,REG,UISTATIC,UIDEV,PROBER,VISION,CTRL,SEL,WATCH,MCP,REST,TAX extended;
```

**Three integration surfaces:**

1. **Compiler pipeline (Python, inside `shadow-apk-gateway`)** — extends ingestion, adds UI static lexicon + dynamic prober + diff engine + compiler; produces `skills/<skill_id>/SKILL.md`; exposed via `POST /jobs` (`profile=uichat|both`), `GET /skills*`, and `apk2skill compile|verify`.
2. **Runtime controller + servers (Python, `apps/runtime/`)** — loads `skills/*/SKILL.md`, drives a device via the shared `UIDevice` adapter, exposes MCP (8 tools) and OpenAI-compatible REST (`/v1/*`), mounted in the gateway and also runnable standalone (`apk2skill serve-mcp|serve-api`).
3. **Browser client (`apk-skill-project`)** — talks to the gateway over the pipeline contract (`/jobs/upload`, `/jobs/{id}`, `/jobs/{id}/result|events|log|artifact`, `/skills/{id}/skill.md`), adds a "Compile AI-Chat SKILL.md" flow, and documents the new runtime MCP server alongside `android-mcp`/`apk-mcp`.

---

## 4. Module-by-Module Mapping (blueprint → repo)

| Blueprint component (§) | Repo target | Action | Reuses |
| :--- | :--- | :--- | :--- |
| `models/taxonomy.py` (§2, §4.3, §5) | `packages/core_schema/models/ui_taxonomy.py` | **new** | Pydantic v2 conventions from `action_object.py` |
| `models/skill_schema.py` (§6) | `packages/core_schema/models/skill_spec.py` | **new** | `PyYAML` (already a dep), `SkillSpec.to_markdown/from_markdown` |
| `ingestion/unpacker.py` (§3) | `apps/extractor/src/container.py` + extend `apps/extractor/src/ingest.py` | **new + extend** | `ingest_apk`, `_build_manifest_from_dir`, `IngestManifest.compute_sha256` |
| `ingestion/fingerprint.py` (§3.2.4) | `apps/extractor/src/fingerprint.py` | **new** | `ComponentInfo.intent_filters` (launcher), `lib_dirs`, `smali_dirs`, `asset_dirs` |
| `analyzer/static_analyzer.py` (§4.1) | `apps/extractor/src/ui_static.py` + `ui_lexicon.py` | **new** | `IngestManifest` (res/smali/asset dirs), `parsers/jsasset.py` scanning style |
| `analyzer/diff_engine.py` (§4.2) | `apps/analyzer/src/ui_diff.py` | **new** | `UIExplorer._dump_ui_hierarchy` / `_parse_clickable_elements` patterns |
| `analyzer/dynamic_prober.py` (§4.2) | `apps/analyzer/src/ui_prober.py` + `ui_device.py` | **new** | `EmulatorManager` lifecycle, `FridaRunner` (optional), `CaptureSession` |
| `analyzer/vision_fallback.py` (§4.2.5) | `apps/analyzer/src/vision_fallback.py` | **new (optional)** | `Pillow` + `litellm` behind extras |
| `analyzer/compiler.py` (§4, §6) | `apps/gateway/src/skill_compiler.py` | **new** | `Orchestrator` output layout, `core_schema` models |
| `runtime/device_pool.py` (§7) | `apps/runtime/src/device_pool.py` | **new** | `EmulatorManager`, `adb devices` |
| `runtime/selector_resolver.py` (§4.3) | `apps/runtime/src/selector_resolver.py` | **new** | `xml.etree.ElementTree` (as in `ingest.py`) |
| `runtime/state_machine.py` (§2.2) | `apps/runtime/src/state_machine.py` | **new** | `SkillSpec.states` |
| `runtime/stream_watcher.py` (§5) | `apps/runtime/src/stream_watcher.py` | **new** | `SkillSpec.wait_profile` |
| `runtime/extractor.py` (§5.3) | `apps/runtime/src/extractor.py` | **new** | clipboard via `UIDevice` |
| `runtime/controller.py` (§7) | `apps/runtime/src/controller.py` + `skill_registry.py` | **new** | `device_pool`, `selector_resolver`, `state_machine`, `stream_watcher`, `extractor` |
| `servers/mcp_server.py` (§7.2) | `apps/runtime/src/mcp_server.py` | **new** | `FastMCP` (`mcp>=1.2`), `SkillRegistry`, `SkillController` |
| `servers/rest_api.py` (§7.3) | `apps/runtime/src/rest_api.py` | **new** | `FastAPI` `APIRouter`, `StreamingResponse` SSE; mounted in `main.py` |
| `cli.py` (§9 Phase 5) | `apps/runtime/src/cli.py` + `[project.scripts] apk2skill` | **new** | `click` (repo convention, not `typer`) |
| `skills/<skill_id>/SKILL.md` (§6) | `skills/<skill_id>/SKILL.md` (repo root / `GATEWAY_SKILLS_DIR`) | **new dir** | served by `SkillRegistry` |
| `tests/*` (§9) | `tests/test_ui_*.py`, `tests/test_skill_*.py`, `tests/test_runtime_*.py`, `tests/fixtures/ui/` | **new** | existing pytest + `pytest-asyncio` (`asyncio_mode=auto`) |

**Existing modules to extend (minimal blast radius):**

- `packages/core_schema/models/ingest_manifest.py` — add `launcher_activity`, `ui_framework`, `container_type`, `split_apk_paths` (all optional/defaulted → backward compatible).
- `apps/extractor/src/ingest.py` — accept container inputs, call `container.unpack_container`, populate new manifest fields, call `fingerprint`.
- `apps/analyzer/src/emulator.py` — add `install_apks(paths)` (`adb install-multiple -r -g`), `screenshot(path)`, `dump_ui()`; keep `install_apk` delegating to `install_apks([path])`.
- `apps/analyzer/src/explorer.py` — optionally refactor `_dump_ui_hierarchy`/`_parse_clickable_elements` onto `UIDevice` (no behavior change).
- `apps/gateway/src/orchestrator.py` — `profile` parameter, UI stages, skill compile, new job fields, webhook payload fields.
- `apps/gateway/src/jobs.py` — `profile`/`device_serial`/`vision_model` pass-through, `submit_upload`, per-job event queues + log capture, `artifact_zip`.
- `apps/gateway/src/main.py` — `/skills*`, `/apps/{id}/skill.md`, `/jobs/upload`, `/jobs/{id}/result|events|log|artifact`, include runtime router, load skills in `lifespan`.
- `scripts/ci_analyze.py` + `.github/workflows/analyze-apk.yml` — `--profile`, `--static-only`, skill artifact.
- `pyproject.toml` — extras `[uichat]`, `[vision]`, `[mcp]`; `[project.scripts] apk2skill = "apps.runtime.src.cli:cli"`.
- `docker-compose.yml` — `runtime` service (profile `uichat`), `skills` volume.
- `README.md`, `tasks/todo.md` — docs + append-only ledger.
- `apk-skill-project`: `ui/pipeline-api.js`, `ui/pipeline-panel-view.js`, `ui/apk-tab/mods-view.js` (or `analysis-view.js`), `ui/skill-md/mcp-setup.js`, `MCP_SETUP_INSTRUCTIONS`, `state.js`.

---

## 5. Data Contracts

### 5.1 New taxonomy models — `packages/core_schema/models/ui_taxonomy.py`

```python
class ElementRole(StrEnum):
    INPUT_PROMPT = "INPUT_PROMPT"
    ACTION_SEND = "ACTION_SEND"
    ACTION_STOP_GENERATION = "ACTION_STOP_GENERATION"
    ACTION_NEW_CHAT = "ACTION_NEW_CHAT"
    CONTAINER_MESSAGE_LIST = "CONTAINER_MESSAGE_LIST"
    CONTAINER_LATEST_RESPONSE = "CONTAINER_LATEST_RESPONSE"
    ACTION_COPY_RESPONSE = "ACTION_COPY_RESPONSE"
    ACTION_REGENERATE = "ACTION_REGENERATE"
    ACTION_OPEN_SIDEBAR = "ACTION_OPEN_SIDEBAR"
    CONTAINER_HISTORY_LIST = "CONTAINER_HISTORY_LIST"
    ACTION_MODEL_SELECTOR = "ACTION_MODEL_SELECTOR"
    ACTION_ATTACH_MEDIA = "ACTION_ATTACH_MEDIA"
    ACTION_VOICE_MODE = "ACTION_VOICE_MODE"
    INDICATOR_STREAMING = "INDICATOR_STREAMING"
    BANNER_ERROR_OR_LIMIT = "BANNER_ERROR_OR_LIMIT"
    GATE_AUTH_REQUIRED = "GATE_AUTH_REQUIRED"
    ACTION_DISMISS_MODAL = "ACTION_DISMISS_MODAL"

class AppState(StrEnum):
    UNINITIALIZED = "UNINITIALIZED"
    AUTH_REQUIRED = "AUTH_REQUIRED"
    MODAL_BLOCKED = "MODAL_BLOCKED"
    IDLE_EMPTY = "IDLE_EMPTY"
    IDLE_ACTIVE_CHAT = "IDLE_ACTIVE_CHAT"
    COMPOSING = "COMPOSING"
    STREAMING = "STREAMING"
    ERROR_RATE_LIMITED = "ERROR_RATE_LIMITED"

class UIFramework(StrEnum):
    NATIVE_VIEW = "NATIVE_VIEW"
    JETPACK_COMPOSE = "JETPACK_COMPOSE"
    FLUTTER = "FLUTTER"
    REACT_NATIVE = "REACT_NATIVE"

class SelectorType(StrEnum):
    RESOURCE_ID = "resource_id"
    CONTENT_DESC_REGEX = "content_desc_regex"
    TEXT_REGEX = "text_regex"
    STRUCTURAL_XPATH = "structural_xpath"
    NORMALIZED_BOUNDS = "normalized_bounds"

class SelectorCandidate(BaseModel):
    type: SelectorType
    value: str | list[float]          # regex / xpath / id, or [x_center, y_center] in 0..1
    confidence: float | None = None

class ResponseExtractionConfig(BaseModel):
    prefer_clipboard_copy: bool = True
    fallback_scroll_stitch: bool = True

class WaitProfile(BaseModel):
    poll_interval_ms: int = 300
    ttft_timeout_ms: int = 45000
    max_generation_timeout_ms: int = 180000
    text_stability_window_ms: int = 2500
    post_stop_settle_ms: int = 1000
    completion_signals: list[str] = ["stop_button_lifecycle", "post_action_bar_appeared", "text_stability_debounce"]
    response_extraction: ResponseExtractionConfig = ResponseExtractionConfig()
```

### 5.2 Static candidates — `packages/core_schema/models/ui_candidate.py`

```python
class StaticCandidate(BaseModel):
    role: ElementRole
    source: Literal["resource_id", "string", "content_desc", "layout_node", "dex_string", "test_tag"]
    value: str
    resource_name: str | None = None
    file_path: str | None = None
    line_number: int | None = None
    score: float = Field(ge=0.0, le=1.0)
    matched_pattern: str | None = None

class StaticCandidates(BaseModel):
    package_name: str
    ui_framework: UIFramework
    candidates: list[StaticCandidate] = []
    role_scores: dict[str, float] = {}   # role -> best score
    generated_at: str
```

### 5.3 Snapshots & probe results — `packages/core_schema/models/ui_snapshot.py`

```python
class UINode(BaseModel):
    index: int
    parent_index: int | None = None
    depth: int = 0
    resource_id: str | None = None
    content_desc: str | None = None
    text: str | None = None
    class_name: str | None = None
    clickable: bool = False
    enabled: bool = True
    scrollable: bool = False
    bounds: tuple[int, int, int, int] | None = None          # x1, y1, x2, y2 px
    normalized_bounds: tuple[float, float, float, float] | None = None  # 0..1

class UISnapshot(BaseModel):
    snapshot_id: str
    timestamp_ms: int
    activity: str | None = None
    screen_width: int = 0
    screen_height: int = 0
    nodes: list[UINode] = []
    raw_xml_path: str | None = None
    screenshot_path: str | None = None

class DynamicFindings(BaseModel):
    package_name: str
    probes_run: list[str] = []
    role_selectors: dict[str, list[SelectorCandidate]] = {}
    role_confidence: dict[str, float] = {}
    observed_states: list[str] = []
    ttft_ms: int | None = None
    generation_ms: int | None = None
    stability_window_ms: int | None = None
    vision_used: bool = False
    unresolved_roles: list[str] = []
```

### 5.4 `SkillSpec` — `packages/core_schema/models/skill_spec.py`

```python
class SkillFrontmatter(BaseModel):
    schema_version: str = "1.0.0"
    skill_kind: Literal["ui_runtime"] = "ui_runtime"   # discriminates from apk-skill-project modding SKILL.md
    skill_id: str
    display_name: str
    package_name: str
    launcher_activity: str | None = None
    app_version: str | None = None
    ui_framework: UIFramework = UIFramework.NATIVE_VIEW
    verified_dynamically: bool = False
    generated_at: str
    capabilities: list[str] = []

class RoleSelectors(BaseModel):
    confidence: float = Field(ge=0.0, le=1.0)
    extraction_strategy: str | None = None
    selectors: list[SelectorCandidate] = []

class StateRule(BaseModel):
    any_text_regex: list[str] = []
    all_text_regex: list[str] = []
    any_role_present: list[ElementRole] = []
    all_roles_present: list[ElementRole] = []
    absent_roles: list[ElementRole] = []

class WorkflowStep(BaseModel):
    action: Literal["tap", "tap_if_present", "input_text", "wait_for_element",
                    "wait_for_state", "wait_for_stream_completion", "extract_response"]
    target: ElementRole | AppState | None = None
    timeout_ms: int | None = None
    profile: str | None = None
    method: str | None = None
    value: str | None = None

class Workflow(BaseModel):
    preconditions: list[AppState] = []
    steps: list[WorkflowStep] = []

class SkillSpec(BaseModel):
    frontmatter: SkillFrontmatter
    selectors: dict[ElementRole, RoleSelectors] = {}
    states: dict[AppState, StateRule] = {}
    wait_profile: WaitProfile = WaitProfile()
    workflows: dict[str, Workflow] = {}

    def to_markdown(self) -> str: ...
    @classmethod
    def from_markdown(cls, text: str) -> "SkillSpec": ...
    def to_json(self) -> str: ...
    @classmethod
    def from_json(cls, text: str) -> "SkillSpec": ...
```

**Serialization format** (exactly the blueprint §6.1 template, plus `skill_kind`):

- YAML frontmatter between `---` lines (parsed with `yaml.safe_load`).
- Markdown body with sections `## 1. UI Element Selectors`, `## 2. State Detection Rules`, `## 3. Dynamic Wait & Streaming Profile`, `## 4. Action Workflows`.
- Each section contains one fenced block whose first line is `# block: selectors` / `# block: states` / `# block: wait_profile` / `# block: workflows`; the rest is `yaml.safe_load`-able.
- `from_markdown` scans for ```` ```yaml ```` fences, checks the first line for `# block: <name>`, strips it, and loads YAML. Unknown blocks are ignored (forward compatible). Missing required blocks raise `SkillSchemaError`.
- Round-trip guarantee: `SkillSpec.from_markdown(spec.to_markdown()) == spec` (tested with the blueprint's ChatGPT example as fixture).

### 5.5 `IngestManifest` extensions (backward compatible)

```python
launcher_activity: str | None = None      # from MAIN + LAUNCHER intent filter
ui_framework: str = "NATIVE_VIEW"         # UIFramework value
container_type: str = "apk"               # apk | xapk | apks | apkm | split_dir | aab
split_apk_paths: list[str] = []           # additional APKs for adb install-multiple
```

### 5.6 `PipelineJob` / `PipelineStage` extensions

```python
class PipelineStage(StrEnum):
    ...  # existing
    UI_STATIC_ANALYSIS = "ui_static_analysis"
    UI_DYNAMIC_PROBING = "ui_dynamic_probing"
    SKILL_COMPILING = "skill_compiling"

@dataclass
class PipelineJob:
    ...  # existing
    profile: str = "api"                  # api | uichat | both
    skill_id: str | None = None
    skill_path: str | None = None
    ui_framework: str | None = None
    launcher_activity: str | None = None
    device_serial: str | None = None
```

`to_dict()` / `from_dict()` include the new fields (defaults keep old `job.json` files loadable).

### 5.7 Gateway API additions

| Route | Method | Purpose |
| :--- | :---: | :--- |
| `/skills` | GET | List loaded runtime skills (`skill_id`, `display_name`, `package_name`, `ui_framework`, `verified_dynamically`, `capabilities`, `path`) |
| `/skills/{skill_id}` | GET | `SkillSpec` JSON (frontmatter + selectors + states + wait_profile + workflows) |
| `/skills/{skill_id}/skill.md` | GET | Raw `SKILL.md` (`text/markdown`) |
| `/apps/{app_id}/skill.md` | GET | Resolve `app_id` → `package_name` → skill → raw `SKILL.md` (404 if none) |
| `/skills/{skill_id}/verify` | POST | Run verification against a device (or static-only) → report |
| `/jobs/upload` | POST | Multipart `apk_file` + form `profile`, `skip_dynamic`, `skip_review`, `webhook_url` → `{job_id, status}` |
| `/jobs/{job_id}/result` | GET | Job dict + artifact summary (`catalog_path`, `openapi_path`, `skill_path`, `actions_discovered`) |
| `/jobs/{job_id}/events` | GET | SSE stream of stage transitions (`data: {...}\n\n`, ends with `event: done`) |
| `/jobs/{job_id}/log` | GET | `text/plain` job log |
| `/jobs/{job_id}/artifact` | GET | ZIP of `<output_dir>` (catalog, OpenAPI, SKILL.md, manifest, findings, HAR) |
| `/v1/models` | GET | OpenAI model list: one entry per loaded skill (`id = skill_id`) |
| `/v1/chat/completions` | POST | OpenAI chat completion; `stream: true` → SSE deltas + `data: [DONE]` |
| `/v1/apps/{skill_id}/new_chat` | POST | Start fresh chat |
| `/v1/apps/{skill_id}/stop` | POST | Interrupt generation |
| `/v1/apps/{skill_id}/state` | GET | Live `AppState` + diagnostics |

`POST /jobs` (existing JSON) gains optional `profile`, `device_serial`, `vision_model`, `static_only`; default `profile="api"` preserves all existing behavior and tests.

### 5.8 OpenAI-compatible payloads (`apps/runtime/src/rest_api.py`)

Request:
```json
{
  "model": "chatgpt-android",
  "messages": [{"role": "user", "content": "Hello"}],
  "stream": true,
  "new_session": false
}
```
`model` accepts `<skill_id>` or `<skill_id>:<sub_model>` (sub-model triggers `select_model` before sending).

Non-stream response: standard `chat.completion` object with `id`, `object`, `created`, `model`, `choices[{index, message:{role:"assistant", content}, finish_reason}]`, `usage` (estimated token counts), plus `x_apk2skill: {duration_ms, extraction_method, skill_id}`.

Stream response: `data: {"id":..., "object":"chat.completion.chunk", "created":..., "model":..., "choices":[{"index":0,"delta":{"content":"..."},"finish_reason":null}]}\n\n` per delta, final chunk with `finish_reason`, then `data: [DONE]\n\n`.

### 5.9 MCP tools (`apps/runtime/src/mcp_server.py`, FastMCP)

| Tool | Parameters | Returns |
| :--- | :--- | :--- |
| `list_available_apps` | none | `[{skill_id, display_name, package_name, capabilities, device_serial}]` |
| `get_app_state` | `skill_id` | `{state, foreground_package, active_model}` |
| `new_chat` | `skill_id` | `{status, state}` |
| `send_prompt` | `skill_id, prompt, new_session=False, model=None, timeout_sec=180` | `{response, finish_reason, duration_ms, extraction_method}` |
| `stop_generation` | `skill_id` | `{status, partial_response}` |
| `get_latest_response` | `skill_id` | `{response, extraction_method}` |
| `select_model` | `skill_id, model_query` | `{status, selected_model}` |
| `attach_file` | `skill_id, local_file_path` | `{status, remote_path}` |

Transports: `stdio` (default) and `streamable-http` (`--transport http --port 17382`).

---

## 6. Integration Surface A — Compiler Pipeline in `shadow-apk-gateway`

### 6.1 Ingestion & fingerprinting

- `apps/extractor/src/container.py`:
  - `unpack_container(input_path, workspace_dir) -> ContainerInfo` where `ContainerInfo = {container_type, base_apk, split_apks, manifest_json, obb_files}`.
  - `.apk` → passthrough; `.apks/.xapk/.apkm` → `zipfile` extract to `.workspace/<sha256_prefix>/`, locate base APK (contains `AndroidManifest.xml` with MAIN/LAUNCHER, typically `base.apk` or `<package>.apk`), collect `split_config.*.apk`; directory → find `base.apk` + splits.
  - Reuse `IngestManifest.compute_sha256` for workspace naming.
- `apps/extractor/src/ingest.py`:
  - `ingest_apk()` accepts any container path; calls `unpack_container`; runs apktool on the base APK; sets `container_type`, `split_apk_paths`; calls `fingerprint.find_launcher_activity()` and `fingerprint.detect_ui_framework()`.
  - `_parse_manifest()` already returns `components` with `intent_filters`; launcher detection scans activities for `android.intent.action.MAIN` + `android.intent.category.LAUNCHER`.
- `apps/extractor/src/fingerprint.py`:
  - `detect_ui_framework(manifest) -> UIFramework`: `libflutter.so` + `libapp.so` → `FLUTTER`; `libreactnativejni.so` or `assets/index.android.bundle` → `REACT_NATIVE`; smali dirs containing `androidx/compose/ui` (or `androidx.compose.ui` in class paths) → `JETPACK_COMPOSE`; else `NATIVE_VIEW`.
  - `find_launcher_activity(manifest) -> str | None` (handles `.MainActivity` relative names → `package.MainActivity`).

### 6.2 Static UI lexicon analyzer

- `apps/extractor/src/ui_lexicon.py`: per-role weighted regex lexicon (blueprint §4.1 + expanded), e.g.:
  - `ACTION_NEW_CHAT`: `(?i)(new[_\s-]?chat|new[_\s-]?conv|start[_\s-]?chat|compose[_\s-]?chat|create[_\s-]?chat)`
  - `ACTION_SEND`: `(?i)^(send|submit|send message|ask)$`
  - `ACTION_STOP_GENERATION`: `(?i)^(stop|cancel|interrupt|stop generating|stop response)$`
  - `ACTION_COPY_RESPONSE`: `(?i)^(copy|copy response|copy text)$`
  - `ACTION_REGENERATE`: `(?i)^(regenerate|retry|try again)$`
  - `ACTION_MODEL_SELECTOR`: `(?i)(model|gpt-|claude|gemini|pro|flash|reasoning)`
  - `ACTION_ATTACH_MEDIA`: `(?i)(attach|upload|add file|paperclip|camera|image)`
  - `ACTION_VOICE_MODE`: `(?i)(voice|microphone|dictate|speak)`
  - `INPUT_PROMPT`: hint/text matching `(?i)(message|ask|prompt|type|chat|send a message)`
  - `ACTION_OPEN_SIDEBAR`: `(?i)(menu|navigation|history|sidebar|drawer)`
  - `INDICATOR_STREAMING`: `(?i)(thinking|searching|generating|typing)`
  - `BANNER_ERROR_OR_LIMIT`: `(?i)(limit|quota|try again|something went wrong|network error|upgrade)`
  - `GATE_AUTH_REQUIRED`: `(?i)(sign in|log in|login|continue with google|create account)`
  - `ACTION_DISMISS_MODAL`: `(?i)^(close|not now|dismiss|skip|maybe later|x)$`
  - `CONTAINER_MESSAGE_LIST` / `CONTAINER_LATEST_RESPONSE`: structural (scrollable container, last text cluster) — mostly dynamic.
- `apps/extractor/src/ui_static.py`: `run_ui_static_analysis(manifest) -> StaticCandidates`:
  1. Parse `res/values/strings.xml` (name → value) and `res/values/public.xml` (type/name → id).
  2. Parse `res/layout/*.xml`: `EditText`/`AppCompatEditText`/`TextInputEditText` → `INPUT_PROMPT` candidates; sibling `Button`/`ImageButton`/`ImageView` with content-desc or id matching send/attach/voice → `ACTION_SEND`/`ACTION_ATTACH_MEDIA`/`ACTION_VOICE_MODE`; `RecyclerView`/`ListView`/`ScrollView` → `CONTAINER_MESSAGE_LIST`.
  3. Scan smali for `testTag`, `contentDescription`, `setContentDescription`, `accessibilityLabel`, `testID` string constants (Compose/RN).
  4. Scan `assets/**/*.js` for `aria-label`, `accessibilityLabel`, `testID`, `placeholder` (reuse `jsasset.py` traversal style).
  5. Score: exact string match 0.9, regex match 0.7, layout structural 0.6, dex string 0.5; penalize obfuscated resource IDs (`^[a-z]{1,2}\d*$` or random hex) by −0.3 and exclude them from `resource_id` selectors (blueprint §10.2).
  6. Emit `StaticCandidates` with `role_scores` = best score per role.

### 6.3 Dynamic prober + diff engine + vision fallback

- `apps/analyzer/src/ui_device.py`: `UIDevice` protocol:
  - `dump_hierarchy() -> str` (XML), `screenshot(path) -> str`, `tap(x, y)`, `swipe(x1, y1, x2, y2, duration_ms)`, `input_text(text)`, `set_clipboard(text)`, `get_clipboard() -> str`, `press(key)`, `start_app(package, activity)`, `current_activity() -> str | None`, `screen_size() -> (w, h)`.
  - `Uiautomator2Device` (uses `uiautomator2` + `adbutils` when installed) and `AdbDevice` (raw `adb shell uiautomator dump`, `input tap/swipe/text/keyevent`, `cmd clipboard`), both built on `EmulatorManager`/`adb` path resolution. Tests use a `FakeDevice` scripted with snapshot sequences.
- `apps/analyzer/src/ui_diff.py` (pure functions, no I/O):
  - `parse_hierarchy(xml, screen_w, screen_h) -> list[UINode]` (ElementTree; attributes `resource-id`, `content-desc`, `text`, `class`, `clickable`, `enabled`, `scrollable`, `bounds` → normalized).
  - `diff_snapshots(before, after) -> SnapshotDiff` with `appeared_clickable`, `enabled_transitions`, `disappeared`, `text_mutations` (node index → old/new text), `replaced_in_region(bounds)`.
  - `promote_roles(diff, before, after) -> dict[ElementRole, float]` implementing blueprint §4.2 rules: composer-zone appeared/enabled clickable → `ACTION_SEND`; node replacing `ACTION_SEND` (overlapping bounds) or Stop/Cancel cue during growth → `ACTION_STOP_GENERATION`; growing text node inside largest scrollable → `CONTAINER_LATEST_RESPONSE` + ancestor → `CONTAINER_MESSAGE_LIST`; newly appeared icons below latest response → `ACTION_COPY_RESPONSE`/`ACTION_REGENERATE`.
- `apps/analyzer/src/ui_prober.py`: `UIProber(device, config)`; `run(manifest, static_candidates, output_dir) -> DynamicFindings`:
  - Install (`install_apks` for splits), launch (`am start -W -n pkg/activity`), wait for idle (hierarchy stable for `T_idle=2000ms`).
  - Probe 1 (Idle): snapshot; detect `GATE_AUTH_REQUIRED` / `MODAL_BLOCKED`; locate `INPUT_PROMPT` (editable node in bottom 40%), `ACTION_NEW_CHAT`, `ACTION_OPEN_SIDEBAR`, `ACTION_MODEL_SELECTOR`, `ACTION_ATTACH_MEDIA`, `ACTION_VOICE_MODE`.
  - Probe 2 (Composing): tap `INPUT_PROMPT`, inject `"Reply with a numbered list from 1 to 15 and nothing else."` (clipboard paste), snapshot; diff → `ACTION_SEND`.
  - Probe 3 (Streaming & Stop): tap `ACTION_SEND`, poll every 250ms up to 15s; diff → `ACTION_STOP_GENERATION`, `CONTAINER_LATEST_RESPONSE`, `CONTAINER_MESSAGE_LIST`; record TTFT.
  - Probe 4 (Completion & post-response): wait for completion (using `stream_watcher` logic or local signals), snapshot; locate `ACTION_COPY_RESPONSE`/`ACTION_REGENERATE`; verify copy via clipboard sentinel.
  - Probe 5 (Stop verification): long prompt, wait 1500ms, tap stop, verify halt within 2000ms.
  - Probe 6 (New chat verification): tap `ACTION_NEW_CHAT`, verify message list resets (`IDLE_EMPTY`).
  - Save snapshots (`ui_snapshots/<probe>.xml` + `.png`) and `ui_dynamic_findings.json` in job output dir.
  - Auth handling: if `AUTH_REQUIRED` during compile, pause cleanly and emit a `needs_human` event (webhook + job field) rather than automating login (blueprint §10.3).
- `apps/analyzer/src/vision_fallback.py`: `resolve_with_vision(snapshot, candidates, model) -> dict[ElementRole, SelectorCandidate]`; renders Set-of-Mark numbered boxes with Pillow; calls `litellm.completion` only when `vision_model` is configured and a required role confidence < 0.75; disabled by default.

### 6.4 Compiler

- `apps/gateway/src/skill_compiler.py`:
  - `compile_skill(manifest, static_candidates, dynamic_findings, output_dir, *, vision_model=None) -> SkillSpec`.
  - Merge rules: dynamic evidence overrides static for the same role; confidence = max(static, dynamic) with dynamic bonus; selector chain order: `resource_id` (if non-obfuscated) → `content_desc_regex` → `text_regex` → `structural_xpath` → `normalized_bounds` (max 4, blueprint §4.3).
  - States: emit rules for `AUTH_REQUIRED`, `MODAL_BLOCKED`, `STREAMING`, `ERROR_RATE_LIMITED`, `IDLE_EMPTY`, `IDLE_ACTIVE_CHAT`, `COMPOSING` derived from observed roles/text.
  - `wait_profile`: calibrated from probe timings (TTFT, stability window, post-stop settle) with blueprint defaults.
  - `workflows`: `send_message`, `new_chat`, `stop_generation`, `select_model`, `attach_file` templates referencing roles.
  - `capabilities`: derived from roles present (`send_message`, `stream_text_deltas`, `stop_generation`, `new_chat`, `copy_markdown_response`, `select_model`, `attach_media`).
  - `skill_id`: slug from `display_name`/package (e.g., `chatgpt-android`); `write_skill(spec, skills_dir) -> Path` writes `skills/<skill_id>/SKILL.md` + `skill.json` + `artifacts/`.
  - `verify_skill(spec, device=None) -> VerificationReport`: static check (all required roles have ≥1 selector, states reference known roles, workflows reference known roles) + optional live check (resolve each role on device, smoke `send_prompt`).

### 6.5 Orchestrator wiring

`Orchestrator.run_pipeline(..., profile="api", device_serial=None, vision_model=None)`:

```mermaid
flowchart LR
  classDef existing fill:#1e293b,stroke:#64748b,color:#f8fafc,stroke-width:1px;
  classDef added fill:#1e1b4b,stroke:#6366f1,color:#e0e7ff,stroke-width:2px;
  ING["1 Ingest + Container + Fingerprint"] --> ST["2 Static API Parsers"];
  ST --> UIS["3 UI Static Lexicon"];
  UIS --> UID["4 UI Dynamic Prober"];
  UID -->|"traces"| DYN["5 API Dynamic Capture"];
  DYN --> MERGE["6 Merge Catalog"];
  MERGE --> REV["7 Auto-Approve"];
  REV --> GEN["8 OpenAPI"];
  UIS --> COMP["9 Skill Compiler"];
  UID --> COMP;
  COMP --> SK["10 skills/id/SKILL.md"];
  GEN --> DONE["Complete"];
  SK --> DONE;
  class ING,ST,DYN,MERGE,REV,GEN existing;
  class UIS,UID,COMP,SK added;
```

- `profile="api"`: unchanged existing stages.
- `profile="uichat"`: ingest → UI static → UI dynamic (if not `skip_dynamic` and device available) → skill compile → complete. (Static API parsers may still run; cheap, and gives a bonus catalog.)
- `profile="both"`: ingest → UI static → UI dynamic (captures network traces) → API static parsers → merge (with UI-probe traces) → auto-approve → OpenAPI → skill compile → complete.
- New job fields set: `skill_id`, `skill_path`, `ui_framework`, `launcher_activity`, `device_serial`.
- `_emit` webhook payload adds `profile`, `skill_id`, `skill_path`.
- `dynamic_analysis_available()` reused for UI probing; if unavailable and `profile="uichat"`, compile static-only skill with `verified_dynamically: false` and a warning.

### 6.6 Jobs & gateway wiring

- `JobManager.submit(..., profile="api", device_serial=None, vision_model=None)`; `submit_upload(file_bytes, filename, ...)` writes to `downloads_dir` and calls `submit`.
- Per-job event bus: `self._events: dict[str, list[asyncio.Queue]]`; `Orchestrator.add_job_callback` pushes `{stage, progress, error, timestamp}` to queues; `GET /jobs/{id}/events` streams SSE from a queue (heartbeat every 15s, ends with `event: done`).
- Per-job log: a `logging.Handler` attached to `shadow_apk_gateway` logger while the job runs, buffering lines into `job.log_lines` (persisted in `job.json` or a `job.log` file); `GET /jobs/{id}/log` returns it.
- `artifact_zip(job_id)`: zips `job.output_dir` (catalog.json, openapi_spec.json, skills/<skill_id>/SKILL.md, manifest.json, static_findings.json, ui_static_candidates.json, ui_dynamic_findings.json, capture.har, replay report).
- `main.py`:
  - `SkillRegistry` loaded in `lifespan` from `GATEWAY_SKILLS_DIR` (default `<GATEWAY_DATA_DIR>/skills` or `./skills`); also refreshed when a job completes (`on_skill_ready` callback).
  - Routes from §5.7.
  - Include `apps.runtime.src.rest_api.router` under `/v1` when runtime deps import cleanly; otherwise register a `/v1/*` fallback returning 503 with an actionable message.
  - `_build_job_manager()` passes `on_skill_ready` callback.

---

## 7. Integration Surface B — Runtime Controller, MCP & OpenAI API

### 7.1 Runtime modules (`apps/runtime/src/`)

- `skill_registry.py`: `SkillRegistry(skills_dir)`; `load_all()` parses `skills/*/SKILL.md` via `SkillSpec.from_markdown`; `get(skill_id)`, `list()`, `reload()`; maps `skill_id → device_serial` (config `GATEWAY_RUNTIME_DEVICE` or first device from `DevicePool.list_devices()`).
- `device_pool.py`: `DevicePool`; `list_devices()` (adb devices), `get_device(serial) -> UIDevice`, `lock(serial) -> asyncio.Lock` (exclusive per-device lock, blueprint §7); reuses `EmulatorManager` for AVD start/stop when no device is attached.
- `selector_resolver.py`: `SelectorResolver.resolve(snapshot, role_selectors) -> ResolvedNode | None`; tries selectors in order; `resource_id` exact; `content_desc_regex`/`text_regex` via `re.search`; `structural_xpath` via a small XPath subset over `UINode` tree (`//class`, `[n]`, `[last()]`, `[@attr='v']`, `following-sibling::*[@clickable='true'][1]`); `normalized_bounds` nearest node within tolerance (only when state precondition matches); returns `(node, selector_type_used)` and logs fallback.
- `state_machine.py`: `StateMachine.detect(snapshot, skill) -> AppState`; priority: `AUTH_REQUIRED` → `MODAL_BLOCKED` → `STREAMING` → `ERROR_RATE_LIMITED` → `COMPOSING` → `IDLE_ACTIVE_CHAT` → `IDLE_EMPTY` → `UNINITIALIZED`; evaluates `any_text_regex`, `all_text_regex`, `any_role_present`, `all_roles_present`, `absent_roles`.
- `stream_watcher.py`: `StreamWatcher(device, skill)`; `watch(prompt_sent_at) -> AsyncGenerator[StreamEvent]`; Signals A–E (blueprint §5.1), completion rule §5.2, timeout → `finish_reason: "timeout"` with partial text; yields `delta` events (`new_text[len(prev):]`) and a final `complete` event.
- `extractor.py`: `ResponseExtractor.extract(device, skill, snapshot) -> (text, method)`; clipboard sentinel `__APK2SKILL_SENTINEL_<uuid>__` → tap `ACTION_COPY_RESPONSE` → poll clipboard up to 1500ms → fallback DOM text of `CONTAINER_LATEST_RESPONSE` → fallback scroll-stitch (swipe + longest-common-suffix/prefix dedupe).
- `controller.py`: `SkillController(skill, device_pool)`; `get_state()`, `new_chat()`, `send_prompt(prompt, new_session=False, model=None, timeout_sec=180)`, `stop_generation()`, `get_latest_response()`, `select_model(model_query)`, `attach_file(local_file_path)`; text injection: `uiautomator2.set_text` or clipboard paste (`set_clipboard` + `KEYCODE_PASTE`), fallback AdbKeyboard broadcast; modal auto-dismiss (up to 2 retries, blueprint §10.5); `AUTH_REQUIRED` → structured `AuthRequiredError` (no login automation).
- `mcp_server.py`: `FastMCP("apk2skill")`; 8 tools from §5.9; `--transport stdio|http`, `--port 17382`; uses `SkillRegistry` + `SkillController`.
- `rest_api.py`: `router = APIRouter()` + `create_app(skills_dir)`; `/v1/models`, `/v1/chat/completions` (blocking + SSE via `StreamingResponse`), `/v1/apps/{skill_id}/new_chat|stop|state`; optional `GATEWAY_API_KEY` check when standalone.
- `cli.py`: click group `apk2skill`:
  - `compile <path> [--device SERIAL] [--static-only] [--vision-model MODEL] [--out skills/]`
  - `verify <SKILL.md> [--device SERIAL] [--static-only]`
  - `serve-mcp --skills-dir skills/ [--transport stdio|http] [--port 17382]`
  - `serve-api --skills-dir skills/ [--host 127.0.0.1] [--port 18474]`

### 7.2 Concurrency & device safety

- One `asyncio.Lock` per device serial in `DevicePool`; both the prober (compile time) and the runtime controller acquire it, so a compile job and a live `/v1/chat/completions` call cannot collide on the same emulator.
- `JobManager` semaphore (`GATEWAY_MAX_CONCURRENT_JOBS`) still bounds pipeline jobs; UI probing jobs should default to 1 concurrent device job (`GATEWAY_MAX_CONCURRENT_DEVICE_JOBS=1`).
- Runtime requests are serialized per skill/device; different devices can serve different skills in parallel.

---

## 8. Integration Surface C — `apk-skill-project` Wiring

### 8.1 Gateway-compatible pipeline client (`ui/pipeline-api.js`)

Add gateway-mode functions while keeping the legacy ones:

```js
export function submitGatewayJob(baseUrl, file, opts) {
  // POST /jobs/upload  (multipart: apk_file, profile, skip_dynamic, skip_review, webhook_url)
  // -> { job_id, status }
}
export function fetchGatewayJob(baseUrl, jobId) { /* GET /jobs/{id} */ }
export function fetchGatewayJobResult(baseUrl, jobId) { /* GET /jobs/{id}/result */ }
export function fetchGatewayJobLog(baseUrl, jobId) { /* GET /jobs/{id}/log */ }
export function getGatewayArtifactUrl(baseUrl, jobId) { /* GET /jobs/{id}/artifact */ }
export function getGatewaySkillUrl(baseUrl, skillId) { /* GET /skills/{id}/skill.md */ }
export function subscribeGatewayEvents(baseUrl, jobId, onEvent) { /* GET /jobs/{id}/events SSE */ }
```

- `normalizePipelineBaseUrl` unchanged (already handles protocol + trailing slash).
- `buildHttpError` already reads the body once and surfaces `detail` (fixed in the audit).

### 8.2 Pipeline panel (`ui/pipeline-panel-view.js`)

- Add a **Job type** selector: `API catalog` (`profile=api`), `AI-Chat SKILL.md` (`profile=uichat`), `Both` (`profile=both`).
- Add a **"Compile AI-Chat SKILL.md"** button that submits the original APK bytes (`apk.sourcePackageBytes || apk.originalBytes`) via `submitGatewayJob` and polls `fetchGatewayJob` (reuse `schedulePolling`); on `complete`, show a download link to `/skills/{skill_id}/skill.md` (or `/jobs/{id}/artifact`).
- Map gateway job fields (`stage`, `progress`, `error`, `skill_id`, `skill_path`) onto the existing status box; keep legacy field mapping for the old backend.

### 8.3 APK tab entry point (`ui/apk-tab/mods-view.js` or `analysis-view.js`)

- Add a compact "Runtime SKILL.md (gateway)" card next to the existing SKILL.md buttons: explains it compiles an AI-chat runtime skill via the gateway, shows the current `pipelineBaseUrl`, and triggers the flow above. Disabled when no APK or no base URL.
- Keep the existing modding SKILL.md generation (`exportSkillMd('mcp'|'mobile')`) untouched — different `skill_kind`.

### 8.4 MCP documentation (`ui/skill-md/mcp-setup.js`, `MCP_SETUP_INSTRUCTIONS`)

- Add `buildStep4RuntimeMCP()` documenting the new `apk2skill` MCP server:
  - `command: "apk2skill"`, `args: ["serve-mcp", "--skills-dir", "skills/"]` (stdio) or `--transport http --port 17382`.
  - Tool table: `list_available_apps`, `get_app_state`, `new_chat`, `send_prompt`, `stop_generation`, `get_latest_response`, `select_model`, `attach_file`.
- Include it in `generateSkillMd` behind option `includeRuntimeMcp` (default `false` so existing output is unchanged) and append a section to `MCP_SETUP_INSTRUCTIONS`.
- `ui/skill-md/skillmd-workflow.js` `ANDROID_MCP_TOOLS` / `APK_MCP_TOOLS` stay as-is; the runtime MCP tool names are a separate list.

### 8.5 Optional Phase 6b — browser-side static-only SkillSpec

If offline compilation is wanted, add `ui/skill-md/runtime-skill.js` implementing a JS subset of `ui_lexicon` over `keyFiles` (strings/layouts/smali) that emits the same YAML frontmatter + `# block:` format with `verified_dynamically: false`. This is a convenience fallback; the Python compiler remains authoritative. Defer until the gateway path is live.

---

## 9. Cross-Cutting Concerns

### 9.1 Dependencies & extras (`pyproject.toml`)

```toml
[project.optional-dependencies]
uichat = [
  "uiautomator2>=3.0",
  "adbutils>=2.0",
  "Pillow>=10.0",
  "mcp>=1.2,<2",
]
vision = ["litellm>=1.40"]
# sse-starlette is NOT required: SSE uses FastAPI StreamingResponse.

[project.scripts]
apk2skill = "apps.runtime.src.cli:cli"
```

- Core gateway install stays unchanged; `apps/runtime/*` imports `mcp`/`uiautomator2`/`Pillow`/`litellm` lazily and degrades with clear errors when missing.
- `androguard` is **not** added for MVP: apktool already decodes `res/values/strings.xml`, `public.xml`, `res/layout/*.xml`, and smali; DEX string scanning uses smali/asset scanning (reuse `jsasset.py` traversal). Add `androguard` later only if ARSC binary parsing is needed.

### 9.2 Configuration (env vars)

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `GATEWAY_SKILLS_DIR` | `<GATEWAY_DATA_DIR>/skills` or `./skills` | Directory of compiled `skills/<skill_id>/SKILL.md` |
| `GATEWAY_RUNTIME_DEVICE` | first adb device | Default device serial for runtime controller |
| `GATEWAY_MAX_CONCURRENT_DEVICE_JOBS` | `1` | Device-bound compile/probe concurrency |
| `GATEWAY_UI_PROBE_TIMEOUT_SECONDS` | `180` | Max dynamic probe duration |
| `GATEWAY_VISION_MODEL` | unset | Enables Set-of-Mark vision fallback when set |
| `GATEWAY_RUNTIME_HOST` / `GATEWAY_RUNTIME_PORT` | `127.0.0.1` / `18474` | Standalone `apk2skill serve-api` bind |
| `GATEWAY_MCP_PORT` | `17382` | Streamable-HTTP MCP port |

### 9.3 Security & ethics

- Runtime endpoints can drive a real device: when `GATEWAY_API_KEY` is set, `AuthMiddleware` protects `/v1/*` and `/skills/*` (already applied globally in `main.py`); standalone `serve-api` binds `127.0.0.1` by default and honors `GATEWAY_API_KEY`.
- No OAuth/CAPTCHA automation: `AUTH_REQUIRED` pauses compilation with a `needs_human` event and fails runtime calls with a structured error (blueprint §10.3).
- Document in README that automating third-party AI chat apps may violate their terms of service; the feature is intended for apps you own or are authorized to test.
- Audit: runtime calls log to `AuditLogger` (action = `skill:<skill_id>:send_prompt`) when mounted in the gateway.

### 9.4 Resilience (blueprint §10)

- Keyboard occlusion: prefer `resource_id`/`content_desc`/`structural_xpath`; hide keyboard before `normalized_bounds` fallback.
- Obfuscated IDs: penalize/exclude `^[a-z]{1,2}\d*$` and random-hex resource IDs in the compiler.
- Clipboard contamination: sentinel string + 1500ms poll + DOM fallback.
- Transient popups: `MODAL_BLOCKED` → `ACTION_DISMISS_MODAL` up to 2 retries before failing.
- Timeouts: `ttft_timeout_ms` (45s), `max_generation_timeout_ms` (180s), partial text + `finish_reason: "timeout"`.

### 9.5 Observability

- Job events (`stage`, `progress`, `error`) via SSE + webhook; per-job log file; `ui_static_candidates.json` / `ui_dynamic_findings.json` / snapshots in the job output dir; `skill.json` next to `SKILL.md` with compilation report (role confidences, unresolved roles, vision used).

---

## 10. Phased Implementation Plan

> Each phase ends with green tests; do not start the next phase until the previous acceptance tests pass. Existing 328 tests must stay green throughout.

### Phase 0 — Contracts & scaffolding (0.5–1 day)
- [ ] Add `packages/core_schema/models/ui_taxonomy.py`, `ui_candidate.py`, `ui_snapshot.py`, `skill_spec.py`.
- [ ] Add `SkillSchemaError`; implement `SkillSpec.to_markdown/from_markdown/to_json/from_json`.
- [ ] Add `tests/fixtures/ui/chatgpt_skill.md` (blueprint §6.1 example + `skill_kind`).
- [ ] Add `pyproject.toml` extras (`uichat`, `vision`) and `[project.scripts] apk2skill`.
- [ ] Tests: `tests/test_ui_taxonomy.py`, `tests/test_skill_schema.py` (round-trip equality, malformed block errors, unknown block ignored).
- **Exit:** round-trip fixture passes; `ruff check .` clean; existing suite green.

### Phase 1 — Ingestion, containers & fingerprinting (1–2 days)
- [ ] `apps/extractor/src/container.py`: `unpack_container` for `.apk/.apks/.xapk/.apkm/split_dir`; base/split detection; `manifest.json`/`obb/` handling.
- [ ] Extend `IngestManifest` (`launcher_activity`, `ui_framework`, `container_type`, `split_apk_paths`).
- [ ] `apps/extractor/src/fingerprint.py`: `detect_ui_framework`, `find_launcher_activity`.
- [ ] Extend `ingest_apk` to accept containers; `EmulatorManager.install_apks(paths)` (`install-multiple`).
- [ ] Tests: `tests/test_container.py` (synthetic `.apk`, `.xapk`, `.apks`, split dir), `tests/test_fingerprint.py` (launcher + Flutter/RN/Compose/Native fixtures).
- **Exit:** existing `ingest_apk` tests unchanged; new container tests pass.

### Phase 2 — Static UI lexicon analyzer (2–3 days)
- [ ] `apps/extractor/src/ui_lexicon.py` (17 roles, weighted regexes, obfuscation penalty).
- [ ] `apps/extractor/src/ui_static.py`: `run_ui_static_analysis(manifest) -> StaticCandidates` (strings.xml, public.xml, layouts, smali testTags/contentDescription, JS assets).
- [ ] Tests: `tests/test_ui_static.py` with fixture decompiled dir (strings/layout/smali/js) → expected roles + scores; obfuscated ID excluded.
- **Exit:** `StaticCandidates` produced for fixture; no network/device needed.

### Phase 3 — Dynamic prober, diff engine, vision fallback, compiler (3–5 days)
- [ ] `apps/analyzer/src/ui_device.py` (`UIDevice`, `Uiautomator2Device`, `AdbDevice`, `FakeDevice` for tests).
- [ ] `apps/analyzer/src/ui_diff.py` (`parse_hierarchy`, `diff_snapshots`, `promote_roles`).
- [ ] `apps/analyzer/src/ui_prober.py` (Probes 1–6, snapshots, `DynamicFindings`, auth pause).
- [ ] `apps/analyzer/src/vision_fallback.py` (SoM render + optional litellm).
- [ ] `apps/gateway/src/skill_compiler.py` (`compile_skill`, `write_skill`, `verify_skill`).
- [ ] Tests: `tests/test_ui_diff.py` (idle/composing/streaming/completed XML fixtures), `tests/test_ui_prober.py` (scripted `FakeDevice`), `tests/test_skill_compiler.py` (static+dynamic merge, selector order, confidence, workflows).
- **Exit:** `compile_skill` produces a valid `SkillSpec` from fixtures; round-trip passes; no real device required for tests.

### Phase 4 — Runtime controller (3–5 days)
- [ ] `apps/runtime/src/skill_registry.py`, `device_pool.py`, `selector_resolver.py`, `state_machine.py`, `stream_watcher.py`, `extractor.py`, `controller.py`.
- [ ] Tests: `tests/test_selector_resolver.py` (all 4 selector types + fallback order), `tests/test_state_machine.py` (all 8 states), `tests/test_stream_watcher.py` (Signals A–E, timeout, error intercept), `tests/test_extractor.py` (clipboard sentinel success/failure → DOM → scroll-stitch), `tests/test_runtime_controller.py` (send_prompt/new_chat/stop/select_model/attach_file, modal auto-dismiss, AUTH_REQUIRED fail-fast).
- **Exit:** mocked-device streaming test yields deltas and completes; stop/timeout paths pass.

### Phase 5 — Servers, CLI & gateway wiring (2–3 days)
- [ ] `apps/runtime/src/mcp_server.py` (FastMCP, 8 tools, stdio + streamable-http).
- [ ] `apps/runtime/src/rest_api.py` (`/v1/models`, `/v1/chat/completions` blocking + SSE, `/v1/apps/{id}/new_chat|stop|state`).
- [ ] `apps/runtime/src/cli.py` (`compile`, `verify`, `serve-mcp`, `serve-api`).
- [ ] `orchestrator.py`: `profile`, UI stages, skill compile, new job fields, webhook fields.
- [ ] `jobs.py`: profile/device/vision pass-through, `submit_upload`, event queues, log capture, `artifact_zip`.
- [ ] `main.py`: `/skills*`, `/apps/{id}/skill.md`, `/jobs/upload`, `/jobs/{id}/result|events|log|artifact`, include runtime router, `SkillRegistry` in lifespan.
- [ ] Tests: `tests/test_rest_api.py` (OpenAI schema + SSE framing), `tests/test_mcp_server.py` (tool list + invocation with mocked controller), `tests/test_gateway_skills.py` (routes + job profile=uichat with mocked dynamic runner + upload/events/log/artifact), `tests/test_cli.py`.
- **Exit:** `pytest` green; `POST /jobs` default profile unchanged; `apk2skill compile --static-only` works on fixture.

### Phase 6 — `apk-skill-project` wiring (1–2 days)
- [ ] `ui/pipeline-api.js`: gateway-mode functions (`submitGatewayJob`, `fetchGatewayJob`, `fetchGatewayJobResult`, `fetchGatewayJobLog`, `getGatewayArtifactUrl`, `getGatewaySkillUrl`, `subscribeGatewayEvents`).
- [ ] `ui/pipeline-panel-view.js`: job-type selector + "Compile AI-Chat SKILL.md" flow + skill download link.
- [ ] `ui/apk-tab/mods-view.js` (or `analysis-view.js`): runtime SKILL.md card/button.
- [ ] `ui/skill-md/mcp-setup.js`: `buildStep4RuntimeMCP()`; `generator.js` option `includeRuntimeMcp` (default false).
- [ ] `MCP_SETUP_INSTRUCTIONS`: append `apk2skill` MCP server section.
- [ ] Tests: Node harness for `pipeline-api.js` gateway mode (URL building, error parsing, SSE parsing); `node --check` all files.
- **Exit:** browser flow works against a local gateway (`uvicorn apps.gateway.src.main:app`), SKILL.md downloads.

### Phase 7 — CI, Docker, docs, ledger (1 day)
- [ ] `.github/workflows/analyze-apk.yml`: add `uichat-static` job (`apk2skill compile --static-only` + `verify --static-only`, upload `SKILL.md` artifact).
- [ ] `scripts/ci_analyze.py`: `--profile`, `--static-only`, skill path in summary.
- [ ] `docker-compose.yml`: `runtime` service (profile `uichat`) + `skills` volume; document emulator profile.
- [ ] `README.md`: new "AI-Chat SKILL Compiler & Runtime (apk2skill)" section (quickstart, CLI, MCP, OpenAI API, env vars, security note).
- [ ] `tasks/todo.md`: append Section 2 ledger + Mermaid diagram.
- **Exit:** CI green; docs match behavior.

---

## 11. Test Strategy & Fixtures

- **Unit (pure):** `ui_diff`, `ui_lexicon`/`ui_static`, `skill_spec` round-trip, `selector_resolver`, `state_machine`, `skill_compiler` — no device, no network.
- **Mocked device:** `FakeDevice` implements `UIDevice` with scripted snapshot sequences (idle → composing → streaming chunks → completed → stopped → new chat); used by `ui_prober`, `stream_watcher`, `extractor`, `controller`, `rest_api`, `mcp_server`.
- **Gateway integration:** FastAPI `TestClient` for `/skills*`, `/jobs/upload`, `/jobs/{id}/events|log|artifact`, `/v1/*`; `Orchestrator` with injected `dynamic_runner` for `profile=uichat` (existing pattern in `tests/test_orchestrator.py`).
- **Fixtures (`tests/fixtures/ui/`):** `chatgpt_skill.md`, `idle.xml`, `composing.xml`, `streaming_1.xml`, `streaming_2.xml`, `completed.xml`, `stopped.xml`, `strings.xml`, `public.xml`, `layout_chat.xml`, `chat.smali`, `sample.xapk` (zip with `base.apk` + `split_config.arm64_v8a.apk` + `manifest.json`).
- **CI:** static-only job runs without emulator/KVM; device tests are mocked; optional nightly job on a KVM runner for live probing.

---

## 12. Risks, Decisions & Open Questions

### Decisions (recommended defaults)
1. **Home:** implement inside `shadow-apk-gateway` (`apps/runtime/` + extensions), not a new repo; `apk2skill` is a console script.
2. **Backward compatibility:** `POST /jobs` defaults to `profile="api"`; `IngestManifest`/`PipelineJob` new fields are optional with defaults.
3. **Device layer:** `UIDevice` adapter over `EmulatorManager`/adb; `uiautomator2` optional with adb fallback; tests use `FakeDevice`.
4. **Dependencies:** `[uichat]` extra (`uiautomator2`, `adbutils`, `Pillow`, `mcp`), `[vision]` extra (`litellm`); no `androguard`/`typer`/`sse-starlette` in MVP.
5. **SKILL.md discriminator:** `skill_kind: "ui_runtime"` in frontmatter; modding SKILL.md from `apk-skill-project` stays `apk_modding` (implicit).
6. **Browser integration:** gateway-backed compilation (Phase 6); JS static-only fallback deferred (Phase 6b).
7. **Runtime mounting:** `/v1/*` router mounted in the gateway **and** standalone `apk2skill serve-api`; MCP server standalone (`serve-mcp`).

### Risks & mitigations
- **Emulator/KVM unavailable in CI** → static-only CI + mocked device tests; live probing is opt-in.
- **Compose/Flutter semantics** → ranked fallback chain + optional vision fallback; mark `verified_dynamically: false` when unresolved.
- **`mcp` SDK API drift** → pin `mcp>=1.2,<2`; isolate import; test tool registration with mocked controller.
- **Dual SKILL.md formats** → `skill_kind` discriminator + separate directories; parser ignores unknown blocks.
- **Device contention** → per-device `asyncio.Lock` + `GATEWAY_MAX_CONCURRENT_DEVICE_JOBS=1`.
- **Security/ToS** → auth on runtime routes, localhost default, no login automation, README warning.

### Open questions for you
1. Should `apk2skill` live inside `shadow-apk-gateway` (recommended) or as its own repo?
2. Do you want the browser app to compile AI-chat SKILL.md **via the gateway** (recommended) or also add a JS-only static fallback?
3. Which vision provider/model should the optional Set-of-Mark fallback use (litellm model string), or keep it disabled by default?
4. Should `/v1/*` be mounted inside the gateway on port 18473 (recommended, behind `GATEWAY_API_KEY`) or only as a separate service on port 18474?

---

## 13. Definition of Done

- [ ] `apk2skill compile --static-only tests/fixtures/apk/synthetic_apk` (or a fixture APK) writes `skills/<skill_id>/SKILL.md` that round-trips through `SkillSpec.from_markdown`.
- [ ] `POST /jobs` with `profile=uichat` (mocked dynamic runner) completes and registers the skill; `GET /skills`, `GET /skills/{id}`, `GET /skills/{id}/skill.md`, `GET /apps/{id}/skill.md` return it.
- [ ] `GET /v1/models` lists the skill; `POST /v1/chat/completions` (non-stream + SSE) works against a mocked device; `/v1/apps/{id}/new_chat|stop|state` work.
- [ ] `apk2skill serve-mcp` exposes all 8 tools and `send_prompt` returns `{response, finish_reason, duration_ms, extraction_method}` against a mocked device.
- [ ] `apk-skill-project` pipeline panel can submit an APK to the gateway with `profile=uichat`, poll, and download `SKILL.md`; `MCP_SETUP_INSTRUCTIONS` documents the runtime MCP server.
- [ ] Existing 328 gateway tests still pass; new tests pass; `ruff check .` clean; CI green; README + `tasks/todo.md` updated.

---

## 14. Appendix — File-by-File Change Map

### `shadow-apk-gateway` — new files
```
packages/core_schema/models/ui_taxonomy.py
packages/core_schema/models/ui_candidate.py
packages/core_schema/models/ui_snapshot.py
packages/core_schema/models/skill_spec.py
apps/extractor/src/container.py
apps/extractor/src/fingerprint.py
apps/extractor/src/ui_lexicon.py
apps/extractor/src/ui_static.py
apps/analyzer/src/ui_device.py
apps/analyzer/src/ui_diff.py
apps/analyzer/src/ui_prober.py
apps/analyzer/src/vision_fallback.py
apps/gateway/src/skill_compiler.py
apps/runtime/__init__.py
apps/runtime/src/__init__.py
apps/runtime/src/skill_registry.py
apps/runtime/src/device_pool.py
apps/runtime/src/selector_resolver.py
apps/runtime/src/state_machine.py
apps/runtime/src/stream_watcher.py
apps/runtime/src/extractor.py
apps/runtime/src/controller.py
apps/runtime/src/mcp_server.py
apps/runtime/src/rest_api.py
apps/runtime/src/cli.py
skills/.gitkeep
tests/fixtures/ui/*  (skill md, xml snapshots, strings/layout/smali, sample.xapk)
tests/test_ui_taxonomy.py
tests/test_skill_schema.py
tests/test_container.py
tests/test_fingerprint.py
tests/test_ui_static.py
tests/test_ui_diff.py
tests/test_ui_prober.py
tests/test_skill_compiler.py
tests/test_selector_resolver.py
tests/test_state_machine.py
tests/test_stream_watcher.py
tests/test_extractor.py
tests/test_runtime_controller.py
tests/test_rest_api.py
tests/test_mcp_server.py
tests/test_gateway_skills.py
tests/test_cli.py
docs/plans/apk2skill-integration-plan.md   (this file)
```

### `shadow-apk-gateway` — modified files
```
packages/core_schema/models/ingest_manifest.py   (+ launcher_activity, ui_framework, container_type, split_apk_paths)
apps/extractor/src/ingest.py                     (container support, fingerprint, launcher)
apps/analyzer/src/emulator.py                    (install_apks, screenshot, dump_ui)
apps/analyzer/src/explorer.py                    (optional UIDevice refactor)
apps/gateway/src/orchestrator.py                 (profile, UI stages, skill compile, job fields, webhook)
apps/gateway/src/jobs.py                         (profile/device/vision, submit_upload, events, log, artifact)
apps/gateway/src/main.py                         (/skills*, /apps/{id}/skill.md, /jobs/upload|result|events|log|artifact, /v1 router, lifespan)
scripts/ci_analyze.py                            (--profile, --static-only, skill artifact)
.github/workflows/analyze-apk.yml                (uichat-static job)
pyproject.toml                                   (extras, [project.scripts])
docker-compose.yml                               (runtime service, skills volume)
README.md                                        (apk2skill section)
tasks/todo.md                                    (Section 2 ledger + Mermaid)
```

### `apk-skill-project` — modified files
```
ui/pipeline-api.js            (gateway-mode functions)
ui/pipeline-panel-view.js     (job-type selector, compile SKILL.md flow, skill download)
ui/apk-tab/mods-view.js       (runtime SKILL.md card/button)  [or analysis-view.js]
ui/skill-md/mcp-setup.js      (buildStep4RuntimeMCP)
ui/skill-md/generator.js      (includeRuntimeMcp option)
MCP_SETUP_INSTRUCTIONS        (apk2skill MCP server section)
```
