<p align="center">
  <img src="https://img.shields.io/badge/Shadow--APK--Gateway-v1.0.0-blueviolet?style=for-the-badge&logo=android&logoColor=white" alt="Version"/>
  <img src="https://img.shields.io/badge/python-3.11%2B-3776AB?style=for-the-badge&logo=python&logoColor=white" alt="Python"/>
  <img src="https://img.shields.io/badge/FastAPI-009688?style=for-the-badge&logo=fastapi&logoColor=white" alt="FastAPI"/>
  <img src="https://img.shields.io/badge/Frida-FF6B35?style=for-the-badge&logo=hackthebox&logoColor=white" alt="Frida"/>
  <img src="https://img.shields.io/badge/license-MIT-green?style=for-the-badge" alt="License"/>
</p>

<h1 align="center">
  🛡️ Shadow APK Gateway
</h1>

<p align="center">
  <strong>Turn Android APKs into executable, documented APIs in minutes.</strong>
</p>

<p align="center">
  <em>
    For security researchers, QA engineers, and integration teams.<br/>
    Static analysis (Retrofit, OkHttp, WebView, JS, deep links) + optional dynamic instrumentation (Frida)<br/>
    → merged action catalog → OpenAPI 3.1 → live gateway with auth, audit, and rate limiting.<br/>
    Works 100% offline with static-only mode; dynamic mode uses Docker + emulator + KVM.
  </em>
</p>

<br/>

<p align="center">
  <a href="#-30-second-quickstart">Quick Start</a> •
  <a href="#-how-it-works">How It Works</a> •
  <a href="#-static-analysis">Static Analysis</a> •
  <a href="#-dynamic-analysis">Dynamic Analysis</a> •
  <a href="#-review-cli">Review CLI</a> •
  <a href="#-gateway-api">Gateway API</a> •
  <a href="#-web-console">Web Console</a> •
  <a href="#-configuration">Configuration</a> •
  <a href="#-faq--deep-dives">FAQ</a> •
  <a href="#-contributing">Contributing</a>
</p>

---

## 🚀 30-Second Quickstart

Get a working gateway serving a sample API catalog in under a minute — no APK required.

```bash
# Clone and install
git clone https://github.com/usemanusai/shadow-apk-gateway.git
cd shadow-apk-gateway
pip install -e ".[dev]"

# Point the gateway to the sample catalog
export GATEWAY_CATALOGS_DIR=examples/quickstart
uvicorn apps.gateway.src.main:app --host 0.0.0.0 --port 18473

# Verify
curl http://localhost:18473/health
curl http://localhost:18473/apps
curl http://localhost:18473/apps/quickstart-demo/actions

# OpenAPI spec
curl http://localhost:18473/apps/quickstart-demo/spec.json | jq .
```

### Execute an action through the gateway

```bash
curl -X POST http://localhost:18473/apps/quickstart-demo/actions/qs-action-get-users/execute \
  -H "Content-Type: application/json" \
  -d '{
    "params": {
      "user_id": 42,
      "fields": "name,email"
    }
  }'
```

> **This uses a sample catalog.** To analyze a real APK, see [Static analysis](#-static-analysis) and [Dynamic analysis](#-dynamic-analysis) below.

---

## 🏗 How It Works

Most mobile apps are thin wrappers around REST APIs. Shadow APK Gateway peels back the wrapper:

1. **Extracts** every HTTP endpoint from APK bytecode (Retrofit annotations, OkHttp builders, WebView bridges, JS assets, deep links)
2. **Validates** them through live Frida instrumentation on an emulator (optional)
3. **Merges** static + dynamic evidence into a high-confidence action catalog
4. **Generates** an OpenAPI 3.1 spec and serves a live, executable gateway

The result? You go from `.apk` → **fully documented, callable API** in minutes.

### Architecture

```
                         ┌───────────────────────────────────────────┐
                         │              Shadow APK Gateway           │
                         └──────────────────┬────────────────────────┘
                                            │
          ┌─────────────────────────────────┼─────────────────────────────────┐
          │                                 │                                 │
   ┌──────▼──────┐                  ┌───────▼───────┐                ┌────────▼────────┐
   │   Layer 1   │                  │   Layer 3     │                │   Layer 5       │
   │   Ingest    │                  │   Dynamic     │                │   Gateway       │
   │             │                  │   Analysis    │                │                 │
   │  APK → dex  │                  │  Emulator +   │                │  REST API +     │
   │  → smali    │                  │  Frida hooks  │                │  OpenAPI spec   │
   └──────┬──────┘                  └───────┬───────┘                └────────▲────────┘
          │                                 │                                 │
   ┌──────▼──────┐                  ┌───────▼───────┐                ┌────────┴────────┐
   │   Layer 2   │                  │   Layer 3.5   │                │   Layer 4       │
   │   Static    │─────────────────▶    Trace       │───────────────▶   Merger +      │
   │   Parsers   │   RawFindings    │   Storage     │  TraceRecords  │   Scorer        │
   │             │                  │   (SQLite)    │                │                 │
   │  Retrofit   │                  │   + HAR       │                │  URL normalize  │
   │  OkHttp     │                  │   export      │                │  Clustering     │
   │  WebView    │                  │               │                │  Confidence     │
   │  JS assets  │                  │               │                │  scoring        │
   │  Deep links │                  │               │                │                 │
   └─────────────┘                  └───────────────┘                └─────────────────┘
```

---

## ✨ Features

<table>
<tr>
<td width="50%">

### 🔍 Static Analysis
- **5 specialized parsers**: Retrofit annotations, OkHttp builder chains, WebView bridges, JS asset scanning, deep link extraction
- Pattern matching on Dalvik bytecode (smali)
- Dynamic URL detection and obfuscation awareness

</td>
<td width="50%">

### 🎯 Dynamic Analysis
- **Full emulator lifecycle**: create, boot, install, snapshot, teardown
- **Frida instrumentation**: OkHttp3, Retrofit, WebView, URLConnection, TLS
- **Universal SSL pinning bypass** for intercepting HTTPS traffic
- Automated UI traversal (DroidBot-style exploration)

</td>
</tr>
<tr>
<td>

### 🧬 Intelligent Merging
- URL normalization (UUIDs, integers, base64, hex → template vars)
- Deterministic clustering by `host + method + path`
- Cross-source confidence scoring with 8 signal rules
- Risk tag inference: login, payment, 2FA, device binding

</td>
<td>

### 🌐 Executable Gateway
- **Live action execution** with parameter validation & auth injection
- OpenAPI 3.1 spec generation (JSON + YAML)
- Encrypted session management (Fernet)
- Rate limiting, audit logging with PII masking
- HAR replay engine with response diffing

</td>
</tr>
</table>

---

## 🔍 Static Analysis

Analyze an APK without needing an emulator or Docker:

```bash
python -m apps.extractor.src.cli analyze --apk ./my-app.apk --out ./output
```

This decompiles the APK, runs 5 bytecode parsers (Retrofit, OkHttp, WebView, JS assets, deep links), and writes:
- `./output/ingest_manifest.json` — APK metadata
- `./output/static_findings.json` — discovered HTTP endpoints

After analysis, the CLI shows a summary and next steps for loading results into the gateway.

---

## 🎯 Dynamic Analysis

For higher-confidence results, run dynamic analysis using Docker with an Android emulator:

```bash
# Requires KVM support on the host
docker-compose --profile dynamic up
```

For static-only mode (lightweight, no emulator):

```bash
docker-compose --profile static up
```

Dynamic analysis uses Frida hooks to capture live HTTP requests, then merges them with static findings for maximum coverage.

---

## 📋 Review CLI

Inspect, approve, and export discovered actions before they go live:

```bash
# List all discovered endpoints
python -m apps.gateway.src.review_cli list-actions ./output/catalog.json

# Interactive review session
python -m apps.gateway.src.review_cli review ./output/catalog.json --reviewer "analyst"

# Auto-approve high-confidence actions
python -m apps.gateway.src.review_cli approve ./output/catalog.json --confidence-min 0.75

# View catalog statistics
python -m apps.gateway.src.review_cli stats ./output/catalog.json

# Export OpenAPI 3.1 spec to disk
python -m apps.gateway.src.review_cli export ./output/catalog.json --out-dir ./specs
python -m apps.gateway.src.review_cli export ./output/catalog.json --include-unapproved

# Export Postman Collection v2.1 and curl script
python -m apps.gateway.src.review_cli export ./output/catalog.json --format postman
python -m apps.gateway.src.review_cli export ./output/catalog.json --format curl
python -m apps.gateway.src.review_cli export ./output/catalog.json --format all

# Non-interactive review (CI-friendly) using a decisions file
python -m apps.gateway.src.review_cli review ./output/catalog.json \
  --reviewer "ci-bot" --non-interactive --decisions-file decisions.json

# Diff two catalogs (multi-APK API surface diffing)
python -m apps.gateway.src.review_cli diff ./old/catalog.json ./new/catalog.json --format markdown
```

The decisions file is JSON — either a list or an object with a `decisions` list:

```json
{
  "decisions": [
    {"action_id": "a1b2c3d4-...", "decision": "approve", "note": "verified"},
    {"action_id": "e5f6a7b8-...", "decision": "reject", "note": "internal endpoint"}
  ]
}
```

### Multi-APK Diffing (M9)

Compare the API surface of two app versions:

```bash
python -m packages.api_diff.src.cli old_catalog.json new_catalog.json --format markdown --out diff.md
python -m packages.api_diff.src.cli old_catalog.json new_catalog.json --fail-on-breaking
```

The diff reports added, removed, and changed actions (parameters, auth requirements, risk tags, confidence, approval state) and flags breaking changes: removed actions, removed required parameters, parameter type changes, optional→required changes, auth changes, and base URL changes.

---

## 📡 Gateway API

### Starting the Gateway

```bash
# Start the API server locally
uvicorn apps.gateway.src.main:app --host 0.0.0.0 --port 18473
```

### Auto-load catalogs from a directory

If you have one or more `catalog.json` files in a folder (e.g. `./output`), you can auto-load them at startup:

```bash
export GATEWAY_CATALOGS_DIR=./output
uvicorn apps.gateway.src.main:app --host 0.0.0.0 --port 18473
```

Then visit `/apps` to confirm they are loaded.

### Core Endpoints

| Endpoint | Method | Description |
|:--|:--:|:--|
| `/health` | `GET` | Health check (exempt from auth) |
| `/apps` | `GET` | List all indexed applications |
| `/apps/{id}` | `GET` | Retrieve app metadata & stats |
| `/apps/{id}/actions` | `GET` | List discovered API actions |
| `/apps/{id}/actions/{aid}` | `GET` | Full action detail with evidence |
| `/apps/{id}/actions/{aid}` | `PATCH` | Approve, reject, or annotate an action |
| `/apps/{id}/actions/{aid}/execute` | `POST` | **Execute** the action with live HTTP |
| `/apps/{id}/spec.json` | `GET` | Download OpenAPI 3.1 spec (JSON) |
| `/apps/{id}/spec.yaml` | `GET` | Download OpenAPI 3.1 spec (YAML) |
| `/apps/{id}/sessions/start` | `POST` | Bootstrap an authenticated session |
| `/apps/{id}/sessions` | `GET` | List active sessions for an app |
| `/apps/{id}/sessions/{sid}` | `DELETE` | Clear a session |
| `/apps/{id}/audit` | `GET` | Inspect recent audit entries (sensitive values masked) |
| `/apps/{id}/diff/{other_id}` | `GET` | Diff two catalogs (added/removed/changed actions) |
| `/jobs` | `POST` | Submit an APK for full pipeline analysis (background) |
| `/jobs` | `GET` | List all analysis jobs |
| `/jobs/{job_id}` | `GET` | Get job status, progress, and artifact paths |
| `/jobs/{job_id}` | `DELETE` | Cancel a running job |

### Job Submission

`POST /jobs` accepts either a local `apk_path` or an HTTP(S) `apk_url` (exactly one):

```bash
curl -X POST http://localhost:18473/jobs \
  -H "Content-Type: application/json" \
  -d '{
    "apk_url": "https://example.com/app.apk",
    "skip_dynamic": true,
    "webhook_url": "https://hooks.example.com/apk-analysis"
  }'
```

The pipeline runs in the background (bounded by `GATEWAY_MAX_CONCURRENT_JOBS`, default 2). Job state is persisted to `<GATEWAY_DATA_DIR>/output/<job_id>/job.json` and restored on restart. When a job completes, its catalog is registered in the gateway automatically and a webhook notification is POSTed (if configured).

### Example: Execute a Discovered Action

```bash
curl -X POST http://localhost:18473/apps/abc123/actions/action-001/execute \
  -H "Content-Type: application/json" \
  -d '{
    "params": {
      "user_id": 42,
      "fields": "name,email"
    },
    "session_id": "sess_xxxx"
  }'
```

---

## 🔑 OpenAPI Generation

The gateway generates OpenAPI 3.1 specs on the fly:

```bash
# Via the gateway
curl http://localhost:18473/apps/{app_id}/spec.json | jq .
curl http://localhost:18473/apps/{app_id}/spec.yaml

# Via the Review CLI (to disk)
python -m apps.gateway.src.review_cli export ./output/catalog.json
```

Specs include security schemes, request body schemas, path/query parameters, and custom `x-risk-tags` / `x-confidence` extensions.

---

## ⚙️ Configuration

Key environment variables:

| Variable | Required | Default | Description |
|:--|:--:|:--|:--|
| `GATEWAY_API_KEY` | No | — | Enables API key auth middleware when set |
| `GATEWAY_FERNET_KEY` | No | Auto-generated | Persistent Fernet key for session encryption |
| `GATEWAY_CATALOGS_DIR` | No | — | Auto-load `catalog.json` files from this directory at startup |
| `GATEWAY_DATA_DIR` | No | `./data` | Directory for job output, downloads, and persisted catalogs |
| `GATEWAY_SESSION_STORE` | No | — | Path to a JSON session store so sessions survive restarts (credentials stay Fernet-encrypted) |
| `GATEWAY_WEBHOOK_URL` | No | — | Default webhook URL notified on job stage/completion/failure |
| `GATEWAY_MAX_CONCURRENT_JOBS` | No | `2` | Maximum concurrently running analysis jobs |
| `GATEWAY_DYNAMIC_CAPTURE_SECONDS` | No | `30` | Capture window for dynamic analysis |
| `SKIP_DYNAMIC` | No | — | Used by `docker-compose.static.yml` to skip dynamic features |

When `GATEWAY_CATALOGS_DIR` is not set, the gateway starts with no catalogs loaded (existing behavior). When set but the directory is missing or empty, the gateway still starts normally.

---

## 📊 Confidence Scoring

Every discovered action receives a confidence score (0.0 → 1.0) based on evidence signals:

| Signal | Weight | Description |
|:--|:--:|:--|
| Dynamic trace exists | **+0.40** | Frida captured a live request |
| Static finding exists | **+0.25** | Parser found bytecode evidence |
| URL templates agree | **+0.15** | Static and dynamic URLs match |
| HTTP 2xx response seen | **+0.10** | Endpoint returned a success status |
| Static-only with concatenation | **−0.15** | URL built dynamically, less reliable |
| Native library in call stack | **−0.20** | May be an internal/native call |
| Opaque hash in URL | **−0.10** | Non-deterministic URL segment |

| Score Range | Label | Meaning |
|:--:|:--:|:--|
| `≥ 0.75` | 🟢 **High** | Strong evidence from multiple sources |
| `0.40 – 0.74` | 🟡 **Medium** | Likely valid, may need review |
| `< 0.40` | 🔴 **Low** | Uncertain, requires manual verification |

---

## 📂 Project Structure

```
shadow-apk-gateway/
│
├── 📦 packages/                    # Shared libraries
│   ├── core_schema/                # Pydantic v2 data models
│   │   └── models/
│   │       ├── ingest_manifest.py  # Layer 1: APK metadata
│   │       ├── raw_finding.py      # Layer 2: Static findings
│   │       ├── trace_record.py     # Layer 3: Dynamic captures
│   │       ├── action_object.py    # Normalized API action
│   │       └── action_catalog.py   # Collection of actions
│   │
│   ├── trace_model/                # Merge + scoring engine
│   │   └── src/
│   │       ├── merger.py           # URL normalization & clustering
│   │       ├── scorer.py           # Confidence scoring (Table 2)
│   │       └── inference.py        # Risk, auth, pagination inference
│   │
│   ├── openapi_gen/                # OpenAPI 3.1 spec generator
│   │   └── src/generator.py
│   │
│   ├── replay_engine/              # HAR replay + response diffing
│   │   └── src/
│   │       ├── replayer.py
│   │       └── differ.py
│   │
│   └── api_diff/                   # M9: Multi-APK API surface diffing
│       └── src/
│           ├── differ.py
│           └── cli.py
│
├── 🔧 apps/                        # Application services
│   ├── extractor/                   # M1: Static extraction pipeline
│   │   ├── src/
│   │   │   ├── ingest.py           # APK unpacking (apktool)
│   │   │   ├── cli.py              # Command-line interface
│   │   │   └── parsers/            # 5 protocol-specific parsers
│   │   │       ├── retrofit.py
│   │   │       ├── okhttp.py
│   │   │       ├── webview.py
│   │   │       ├── jsasset.py
│   │   │       └── deeplink.py
│   │   └── tests/
│   │
│   ├── analyzer/                    # M2-M3: Dynamic analysis
│   │   ├── src/
│   │   │   ├── emulator.py         # AVD lifecycle management
│   │   │   ├── frida_runner.py     # Frida server + script exec
│   │   │   ├── capture.py          # Message → TraceRecord
│   │   │   ├── explorer.py         # Automated UI traversal
│   │   │   ├── trace_store.py      # SQLite persistence
│   │   │   └── har_export.py       # HAR 1.2 import/export
│   │   └── frida_scripts/           # Injection hooks
│   │       ├── okhttp3.js
│   │       ├── retrofit.js
│   │       ├── webview.js
│   │       ├── urlconnection.js
│   │       └── tls_keylog.js
│   │
│   └── gateway/                     # M5-M7: REST gateway
│       └── src/
│           ├── main.py             # FastAPI application
│           ├── executor.py         # Action → HTTP request
│           ├── session.py          # Encrypted credential store
│           ├── orchestrator.py     # Full pipeline automation
│           ├── jobs.py             # Background job queue for /jobs
│           ├── review_cli.py       # Rich terminal review tool
│           ├── audit.py            # Structured audit logging
│           ├── rate_limit.py       # Sliding-window limiter
│           ├── auth.py             # API key middleware
│           └── console/            # Console API (SQLite store, keys, DTOs)
│               ├── store.py        # reviews, scenarios, audit, keys, sessions
│               ├── router.py       # /api/* console endpoints
│               ├── keys.py         # key auth, scopes, rate limit, metering
│               ├── dto.py          # console DTO mappers
│               ├── signals.py      # signal contribution scoring
│               └── diff.py         # multi-app diff helpers
│
├── 🖥️ web/                          # Next.js 16 console (UI + BFF)
│   ├── src/app/                    # App Router pages + /v1 AI gateway
│   ├── src/components/shadow/      # 13 console views + phone/chat UI
│   ├── src/lib/                    # gateway client, AI, templates, device
│   ├── mini-services/              # Bun: device-service, damru-service, pipeline-ws
│   ├── prisma/                     # Workflow templates/runs + pilot chat
│   ├── scripts/                    # services launcher + postbuild
│   ├── Dockerfile                  # Next.js standalone image
│   └── Dockerfile.services         # Bun mini-services image
│
├── 📁 examples/                     # Sample catalogs and quickstart
│   └── quickstart/
│       ├── catalog.json            # Sample 3-action catalog
│       └── README.md               # 30-second quickstart guide
│
├── 🛠 scripts/
│   └── ci_analyze.py               # M10: CI analysis entrypoint
├── ⚙️ .github/workflows/
│   ├── ci.yml                      # Lint + test matrix
│   └── analyze-apk.yml             # M10: Automated APK analysis workflow
│
├── 🧪 tests/                       # Unit test suite
├── 🐳 Dockerfile                   # Multi-stage production build
├── 🐳 docker-compose.yml           # Service orchestration
└── 📋 pyproject.toml               # Project configuration
```

---

## 🧪 Testing

```bash
# Run full test suite
python -m pytest tests/ -v

# Run with coverage
python -m pytest tests/ --cov=packages --cov=apps -v
```

---

## ❓ FAQ & Deep Dives

<details>
<summary><strong>💡 "Why does reverse-engineering APK endpoints matter?"</strong></summary>

<br/>

Think of a mobile app like a restaurant menu — what you see on your phone is just the presentation. Behind every "Add to Cart" button, every login screen, and every feed refresh is an **API call to a backend server**. These hidden API calls are the *real* interface to the service.

**Why should you care?**

- **Security researchers** need to understand what data an app sends and receives to find vulnerabilities
- **QA engineers** want to test backend behavior without clicking through UI flows manually
- **Competitive analysts** study how apps structure their backend services
- **Developers** rebuilding or integrating with third-party services need the actual API contracts

Shadow APK Gateway automates what used to take security researchers **days of manual work**: decompiling, reading bytecode, setting up proxy interception, correlating requests — and turns it into a **single command**.

</details>

<details>
<summary><strong>🔐 "How does the SSL pinning bypass work — and why is it important?"</strong></summary>

<br/>

**The problem:** Modern apps use "certificate pinning" — they hardcode which SSL certificates they trust, so even if you set up a proxy (like mitmproxy or Burp Suite), the app refuses to talk to it. It's like an app that only accepts phone calls from specific phone numbers.

**Our solution:** The `tls_keylog.js` Frida script hooks into the Java security layer at runtime and:

1. **Overrides `TrustManager`** — the component that validates server certificates — to trust everything
2. **Patches `OkHostnameVerifier`** — so the hostname check always passes
3. **Exports TLS session keys** in NSS Key Log format for Wireshark-compatible packet decryption

This is the same approach used by professional penetration testers, but fully automated and integrated into the capture pipeline. The intercepted traffic flows directly into `TraceRecord` objects — no manual proxy setup required.

> **Note:** This only works on devices/emulators you control. It does not bypass TLS on production servers.

</details>

<details>
<summary><strong>🧬 "What's the difference between static and dynamic analysis?"</strong></summary>

<br/>

Imagine you're trying to understand how a car works:

| Approach | Analogy | In Shadow APK Gateway |
|:--|:--|:--|
| **Static analysis** | Reading the car's blueprints and manual | Decompiling the APK to smali bytecode and scanning for HTTP patterns (`@GET`, `@POST`, URL strings, OkHttp builders) |
| **Dynamic analysis** | Driving the car and watching the dashboard | Running the app on an emulator with Frida hooks that intercept every actual HTTP request in real-time |

**Neither is sufficient alone:**

- Static analysis finds endpoints that might never be called (dead code, A/B test branches, deprecated features)
- Dynamic analysis only captures what happens during a test run (might miss rarely-triggered endpoints)

Shadow APK Gateway **merges both**: when static and dynamic evidence agree on the same endpoint, confidence is high (`≥ 0.75`). When only one source finds it, the score is lower and it's flagged for manual review.

</details>

<details>
<summary><strong>⚡ "Why generate an OpenAPI spec? Can't I just use cURL?"</strong></summary>

<br/>

You absolutely *can* use cURL — and the gateway supports direct execution via `POST /execute`. But the OpenAPI spec unlocks an entirely different class of workflows:

- **Auto-generate client SDKs** in any language (Python, TypeScript, Go, Java) using tools like `openapi-generator`
- **Import into Postman, Insomnia, or Swagger UI** for visual API exploration
- **Contract testing** — compare the spec against actual responses to detect API drift
- **Documentation** — the spec *is* the documentation, always in sync with what was actually discovered

Think of it this way: the raw endpoint list is a phone book. The OpenAPI spec is a **fully interactive directory** with types, auth requirements, and example values — generated automatically from evidence, not guesswork.

</details>

<details>
<summary><strong>🔄 "What is HAR replay and response diffing?"</strong></summary>

<br/>

**HAR (HTTP Archive)** is a standard format that captures full HTTP conversations — requests, responses, headers, timing, everything. It's what Chrome DevTools exports when you click "Save as HAR."

Shadow APK Gateway captures traffic in HAR format during dynamic analysis, then offers two powerful capabilities:

1. **Replay** — Re-execute the exact same requests later to verify the API still behaves the same way. Useful for regression testing or verifying that an endpoint hasn't changed between app versions.

2. **Response diffing** — Compare the original captured response with the replayed response.  The differ checks:
   - **Status code matching** — did `200 OK` become `401 Unauthorized`?
   - **Body similarity** — Jaccard comparison of JSON keys to detect structural changes
   - **Schema regression** — fields that existed before but are now missing

This is essentially **automated API regression testing**, derived entirely from observed app behavior.

</details>

<details>
<summary><strong>🛡️ "Is this tool meant for hacking apps?"</strong></summary>

<br/>

**No.** Shadow APK Gateway is a **security research and development tool** designed for:

- **Security auditors** testing apps they have authorization to assess
- **Developers** reverse-engineering their own apps for documentation or migration
- **QA teams** building automated test suites from observed API behavior
- **Researchers** studying mobile app architectures and common patterns

All dynamic analysis runs on **local emulators you control**. The tool does not attack, exploit, or connect to servers you don't own. The SSL pinning bypass only works on the instrumented device/emulator, not on remote servers.

**Always ensure you have proper authorization before analyzing any application.**

</details>

---

## 🗺 Roadmap

| Milestone | Status | Description |
|:--|:--:|:--|
| M1 — Static Extractor | ✅ Complete | APK ingestion + 5 bytecode parsers |
| M2 — Dynamic Analyzer | ✅ Complete | Emulator lifecycle + Frida instrumentation |
| M3 — Trace Storage | ✅ Complete | SQLite persistence + HAR export |
| M4 — Merger & Scorer | ✅ Complete | URL normalization + confidence scoring |
| M5 — Gateway & OpenAPI | ✅ Complete | REST API + spec generation |
| M6 — Replay Engine | ✅ Complete | HAR replay + response diffing |
| M7 — Orchestrator | ✅ Complete | End-to-end pipeline automation |
| M8 — Web Dashboard | 🔜 Planned | Visual action catalog explorer |
| M9 — Multi-APK Diffing | ✅ Complete | Compare API surfaces across app versions (`packages/api_diff`, `review_cli diff`, `GET /apps/{id}/diff/{other}`) |
| M10 — CI/CD Integration | ✅ Complete | `scripts/ci_analyze.py` + `.github/workflows/analyze-apk.yml` |

---

## 🔁 CI/CD Integration

Run the full static pipeline in CI and publish artifacts:

```bash
python scripts/ci_analyze.py \
  --apk https://example.com/app.apk \
  --out-dir artifacts \
  --baseline baseline/catalog.json \
  --fail-on-breaking \
  --skip-dynamic
```

The script writes `artifacts/summary.md`, `artifacts/job.json`, OpenAPI JSON/YAML, a Postman collection, a curl script, and (with `--baseline`) `diff.json` / `diff.md`. It exits `1` when analysis fails or when breaking API changes are detected with `--fail-on-breaking`.

The `Analyze APK` GitHub Actions workflow (`.github/workflows/analyze-apk.yml`) runs on manual dispatch, weekly schedule, and `repository_dispatch` (`apk-analysis`) events, uploads the artifacts, and appends the summary to the workflow run page.

---

## 🖥️ Web Console

The repository ships a production Next.js 16 + React 19 + Tailwind + shadcn console with 14 views (Dashboard, Analytics, Apps & Actions, APK Diffing, Review Queue, Pipeline, Runtime Skills, Stealth Lab, Templates, Real Phone, OpenAPI & Sessions, Access & Keys, Audit Trail, Docs & FAQ). The console is a UI + BFF; the Python gateway owns the catalog, execution, audit, keys, sessions, jobs, scenarios, and Damru state.

### Architecture

- **Python gateway (<code>apps/gateway/src/console/</code>)** — SQLite console store (<code>GATEWAY_DATA_DIR/console.db</code>) plus the existing catalog/executor/job manager. All <code>/api/*</code> console endpoints live here.
- **Next.js console (<code>web/</code>)** — UI, workflow templates/runs and pilot chat (Prisma SQLite), the OpenAI/Anthropic-compatible <code>/v1/*</code> AI gateway, and device/agent routes. A runtime catch-all proxy (<code>src/app/api/[...path]/route.ts</code>) forwards every other <code>/api/*</code> call to <code>GATEWAY_URL</code>.
- **AI gateway** — OpenProxy OpenAI-compatible inference (<code>OPENPROXY_BASE_URL</code>, <code>OPENPROXY_API_KEY</code>). The model catalog is fetched live from OpenProxy <code>/models</code> (60s cache); keys are verified and metered through the Python gateway (<code>/api/keys/verify</code>, <code>/api/keys/usage</code>); compiled apk2skill skills are exposed alongside models and routed to the Python runtime.
- **Mini-services (Bun)** — <code>device-service</code> (real adb/uiautomator device plane, ports 17312/17313), <code>damru-service</code> (live-only Damru stealth farm, ports 17310/17311), and <code>pipeline-ws</code> (job progress push, port 17303). Nothing is simulated: when a device or Damru host is offline, the operations fail with real errors.

### Run locally

~~~bash
# 1. Python gateway (terminal 1)
pip install -e ".[dev]"
export GATEWAY_CATALOGS_DIR=examples/quickstart
uvicorn apps.gateway.src.main:app --host 127.0.0.1 --port 18473

# 2. Console (terminal 2)
cd web
cp .env.example .env          # set OPENPROXY_API_KEY for AI features
pnpm install
pnpm db:push                  # creates web/data/console.db
pnpm dev                      # http://localhost:17321

# 3. Mini-services (terminal 3, optional — needs Bun + Android device/emulator)
pnpm services
~~~

### Console environment

| Variable | Purpose |
| --- | --- |
| <code>DATABASE_URL</code> | Prisma SQLite URL for workflow templates/runs + pilot chat (default <code>file:../data/console.db</code>, resolved from <code>prisma/</code>). |
| <code>GATEWAY_URL</code> | Python gateway base URL (default <code>http://127.0.0.1:18473</code>). |
| <code>GATEWAY_API_KEY</code> | Optional operator key sent by server-side console helpers. |
| <code>OPENPROXY_BASE_URL</code> / <code>OPENPROXY_API_KEY</code> | OpenProxy OpenAI-compatible inference endpoint and key. |
| <code>OPENPROXY_MODEL</code> / <code>OPENPROXY_VISION_MODEL</code> | Default text/vision routes (default <code>auto</code>). |
| <code>DEVICE_SERVICE_URL</code> / <code>DAMRU_SERVICE_URL</code> | Mini-service REST endpoints (defaults <code>http://127.0.0.1:17313</code> / <code>:17311</code>). |
| <code>NEXT_PUBLIC_PIPELINE_SOCKET_URL</code> / <code>NEXT_PUBLIC_DAMRU_SOCKET_URL</code> | Browser socket.io endpoints (defaults use the Caddy <code>XTransformPort</code> proxy). |

### Admin login & mandatory Google 2FA

The console is admin-only and uses the ARTEX-RAVERSE login portal contract (username + password + JWT session + route guard) with a mandatory RFC 6238 Google Authenticator second factor:

- **Login page** — `web/src/app/login/page.tsx` is a split-screen portal (branding panel + credential form) that requires the 6-digit TOTP code on every sign-in. First-run setup shows the Google Authenticator QR code, secret, and password enrollment form.
- **Gateway auth** — `apps/gateway/src/console/auth.py` implements bcrypt password hashing (legacy SHA-256 Aether hashes are accepted and upgraded on rotation), TOTP verification with a ±1 step window and replay protection persisted in SQLite, HS256 JWT sessions with issuer/expiry/jti and credential-generation binding, per-IP login rate limiting with per-username failure tracking that never blocks valid credentials, and session revocation on logout/password change/2FA rotation. First-run setup completion is atomic and invalidates every other pending setup; 2FA rotation is bound to the initiating session and credential generation.
- **Session transport** — the gateway sets an HttpOnly, SameSite=Lax, Secure-when-HTTPS `shadow_session` cookie and also returns a Bearer token for CLI/API clients. `GET /api/auth/session` reports the active session; `POST /api/auth/logout` revokes it.
- **Route guard** — `web/src/proxy.ts` verifies cookie or Bearer sessions and `X-Api-Key` credentials against the gateway for pages and `/api/*` (except `/api/auth/*` and the BYOK `/v1/*` surface), parsing `GATEWAY_AUTH_REQUIRED` with the same `1/true/yes/on` semantics as the gateway. Unauthenticated pages redirect to `/login?next=…`; unauthenticated API calls return `401`. The gateway guards every console route (all HTTP methods except `/api/auth/*`) and enforces `GATEWAY_AUTH_REQUIRED` on legacy `/apps/*`, `/jobs/*`, `/skills/*`, and `/v1/*` routes.
- **Session menu** — the console header exposes change password, 2FA rotation, and sign out. Google Authenticator enrollment is shown only during first-run setup; the live TOTP secret is never exported after enrollment.
- **Reusing Aether credentials** — point `GATEWAY_AUTH_CONFIG` at an existing Aether `admin_totp.json` (keys `admin_password_hash` + `secret`) to use the same Google Authenticator entry; copy it to a separate file so password changes do not break the Aether portal.

Auth API endpoints:

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/auth/status` | Public auth status (initialized, auth_required, issuer, setup_required) |
| `POST` | `/api/auth/login` | Username + password + TOTP code → session cookie + Bearer token |
| `POST` | `/api/auth/logout` | Revoke the current session and clear the cookie |
| `GET` | `/api/auth/session` | Current session state |
| `POST` | `/api/auth/setup/begin` | First-run setup with the setup token → TOTP secret + QR |
| `POST` | `/api/auth/setup/complete` | Set the admin password and enable 2FA |
| `POST` | `/api/auth/change-password` | Change password (requires current password + TOTP; revokes sessions) |
| `GET` | `/api/auth/2fa/setup` | Returns `409 already_enrolled` after enrollment; use 2FA rotation to replace the secret |
| `POST` | `/api/auth/2fa/rotate` | Start 2FA rotation (requires current TOTP) |
| `POST` | `/api/auth/2fa/rotate/complete` | Confirm the new TOTP secret (revokes sessions) |

### Aether AI Phone clone & ShadowOS ROM

Dynamic UI probing runs against a real ADB device. The deployment includes a clone of the cloud Aether AI Phone:

- **Container** — `shadow-aether-phone` runs `aether-phone:shadow-clone` with the cloned data directory `/opt/shadow-aether-phone-data`, privileged binder/KVM access, and ADB published on `127.0.0.1:17356` (model `V2247`, Android 13).
- **Parity** — root (`su -c id` → `uid=0(root)`), Magisk Kitsune 31.0, the full module set, Zygisk Next, Vector (`VectorZygiskBridge`), and disabled LSPosed match the original. The existing `/data/adb/spoof_vivo_v2247.sh` is wired into boot via `/data/adb/service.d/spoof_vivo_v2247.sh`, and the mimicry profile/watchdog is synced so `ro.debuggable=0`, `ro.adb.secure=1`, the V2247 build fingerprint, `ro.hardware=mt6769`, and the Vodafone telephony props persist across reboots.
- **ROM** — `ShadowOS-ROM-v1.zip` and `shadow-os-v1-prod.json` are built from the AetherOS v4 Magisk-module overlay with rebranded `shadow-*` modules, service scripts, and documentation. Reproduce with `scripts/build-shadowos-rom.sh [source-rom.zip] [output-dir]`.
- **Gateway wiring** — `GATEWAY_RUNTIME_DEVICE=127.0.0.1:17356` and `GATEWAY_ADB_PATH=/usr/bin/adb`. `resolve_adb_path()` checks `GATEWAY_ADB_PATH`/`ADB_PATH`, `ANDROID_HOME`/`ANDROID_SDK_ROOT`, `PATH`, and common Windows/Linux SDK locations, so dynamic UI probing no longer fails with “adb not found”.
- **Live capture** — `uichat` and `both` jobs run an `aether_capture` stage against the live 11-server, 223-tool Aether APK Lab MCP daemon at `http://127.0.0.1:8793`; see [docs/aether-capture-parity.md](docs/aether-capture-parity.md) for the full stage and artifact list.

### Public deployment

`https://shadow-apk-gateway.zero-api.dev` is served by the Cloudflare tunnel → Caddy on `127.0.0.1:17381` → Next.js console on `127.0.0.1:17321` → Python gateway on `127.0.0.1:18473`. Caddy binds `127.0.0.1`, routes only the allow-listed `XTransformPort` socket.io endpoints (`17303`, `17310`, `17312`), and runs `forward_auth` against the gateway's `/api/auth/verify` before proxying them; the mini-services also validate the session cookie on socket.io connections. Caddy sets `X-Forwarded-Proto: https` so the session cookie is Secure. The deployment uses dedicated systemd units (`shadow-apk-gateway.service`, `shadow-apk-gateway-console.service`, `shadow-apk-gateway-pipeline.service`, `shadow-apk-gateway-damru.service`, `shadow-apk-gateway-device.service`, `shadow-apk-gateway-caddy.service`).

### Pipeline & Runtime Skills

The Pipeline view is wired to the real apk2skill pipeline in the Python gateway — no mock jobs or fake progress:

- **Real upload** — the selected `.apk` is posted as multipart form data to `POST /api/jobs` (field `apk`), together with `profile` (`api` | `uichat` | `both`), `skip_dynamic`, `skip_review`, optional `device_serial`, `vision_model` and `webhook_url`.
- **Live progress** — socket.io (`pipeline-ws`, port 17303) pushes snapshots/progress/log/finished frames; the expanded job also subscribes to the gateway SSE stream (`GET /api/jobs/{id}/events`), with 1.5 s polling as a fallback.
- **Aether live capture** — before dynamic probing, `aether_capture` stages the base APK plus any split APKs, installs the complete set, launches it on the live clone, and records `device_info`, `package_info`, `foreground`, `ui_dump`, `screenshot`, `screen_record`, `logcat`, `static_analysis`, `frida_messages`, optional `proxy_flows`, and `aether_capture.json` under `<job output>/aether_capture/`. Capture verifies the foreground package against the uploaded package and marks the result `attributed`/`unattributed` with a warning when they differ. Jobs sharing a device serial are serialized, and optional capture failures are recorded as warnings without aborting UI probing or skill compilation.
- **Artifacts** — completed jobs expose `skillId`, `verified`, `verifiedDynamically`, `needsHuman`, `warnings`, `elapsedSeconds`, `outputKind`, `outputName`, `aetherCapturePath`, `aetherCaptureOk`, and `aetherCapture` with `artifact_relpaths`, plus direct links to `SKILL.md`, `skill.json`, the artifact ZIP, `job.log`, the full result JSON, and every live capture artifact.
- **Runtime Skills view** — lists every compiled skill from `GET /api/skills`, runs static verification (`POST /api/skills/{id}/verify`), opens the MCP setup dialog (`GET /api/skills/{id}/mcp`) and links to the matching app catalog.
- **MCP setup** — the dialog renders the real `apk2skill serve-mcp` config and setup guide for the 8 runtime tools (`list_available_apps`, `get_app_state`, `new_chat`, `send_prompt`, `stop_generation`, `get_latest_response`, `select_model`, `attach_file`).

Console API endpoints used by the UI:

| Method | Path | Description |
| --- | --- | --- |
| `POST` | `/api/jobs` | Submit a job (multipart `apk`/`apk_file`/`file`, or JSON `apk_path`/`apk_url`) |
| `GET` | `/api/jobs` | List jobs with full pipeline/skill fields |
| `GET` | `/api/jobs/{id}` | One job DTO |
| `GET` | `/api/jobs/{id}/result` | Browser-compatible result payload |
| `GET` | `/api/jobs/{id}/events` | SSE stream (`stage`, `complete`, `failed`, `done`) |
| `GET` | `/api/jobs/{id}/log` | Captured job log |
| `GET` | `/api/jobs/{id}/artifact` | ZIP bundle of the job output |
| `GET` | `/api/jobs/{id}/artifact/{path}` | One file from the job output directory |
| `GET` | `/api/skills` | List compiled runtime skills |
| `GET` | `/api/skills/{id}` | Skill spec JSON |
| `GET` | `/api/skills/{id}/skill.md` | Raw `SKILL.md` |
| `GET` | `/api/skills/{id}/mcp` | MCP config + setup guide + tool list |
| `POST` | `/api/skills/{id}/verify` | Static or device verification |
| `GET` | `/api/apps/{id}/skill.md` | Latest compiled skill for an app |

### Ports

All defaults are custom, non-standard ports:

| Service | Port |
| --- | --- |
| Python gateway | `18473` |
| Next.js console | `17321` |
| pipeline-ws (socket.io) | `17303` |
| Damru socket / REST | `17310` / `17311` |
| Device socket / REST | `17312` / `17313` |
| Caddy (`web/Caddyfile`) | `17381` |
| apk2skill MCP HTTP | `17382` |
| apk2skill runtime API | `18474` |
| Emulator host mappings | `17354` (ADB 5555) / `17355` (console 5554) |

### Verification

~~~bash
cd web
pnpm typecheck     # Next app + Bun mini-services
pnpm lint          # ESLint (React 19 / Next 16 rules)
pnpm build         # Next standalone build + postbuild asset copy
~~~

### Docker

~~~bash
# Gateway + console + migration (static mode)
docker compose -f docker-compose.yml -f docker-compose.static.yml up --build

# Full console profile (adds the Bun mini-services; needs host ADB + Docker socket)
docker compose --profile console up --build
~~~

The <code>web</code> service builds the standalone Next.js image (<code>web/Dockerfile</code>), <code>web-migrate</code> pushes the Prisma schema into the <code>web-data</code> volume, and <code>mini-services</code> builds <code>web/Dockerfile.services</code>. The console is at http://localhost:17321 and the gateway at http://localhost:18473.

---

## 🐳 Docker

```bash
# Static mode: gateway + console + Prisma migration
docker compose -f docker-compose.yml -f docker-compose.static.yml up --build

# Full console profile: adds the Bun mini-services (needs host ADB + Docker socket)
docker compose --profile console up --build

# Gateway available at http://localhost:18473
# Console available at http://localhost:17321
# API docs at http://localhost:18473/docs
```

The gateway image includes:
- Python 3.11 slim runtime
- OpenJDK 17 (for apktool pinned to v2.9.3)
- Non-root `gateway` user for enhanced security
- All Python dependencies pre-installed
- Health check on `/health` endpoint

The console image (`web/Dockerfile`) is a multi-stage Next.js 16 standalone build running as a non-root `console` user. `web-migrate` applies the Prisma schema to the `web-data` volume before the console starts. `web/Dockerfile.services` packages the three Bun mini-services with `adb`, `python3`, and the Docker CLI for Damru workers.

### apk2skill runtime service

`docker-compose.yml` also defines a `runtime` service (profile `uichat`) that serves compiled `SKILL.md` files over the OpenAI-compatible `/v1/*` API:

```bash
# Start gateway + runtime with the uichat profile
docker compose --profile uichat up --build

# Runtime API at http://localhost:18474/v1
# Health check at http://localhost:18474/health (auth-exempt)
# Skills are shared between gateway and runtime through the `skills` named volume
```

The image includes the `adb` client and the `uichat` Python extras (`uiautomator2`, `adbutils`, `Pillow`, `mcp`), so the runtime can drive a device. Connect a device or emulator to the container with one of:

```bash
# Emulator running on the host (port 17354 published by the emulator service or a local AVD)
docker compose exec runtime adb connect host.docker.internal:17354
docker compose exec runtime adb devices

# Or pass a USB device through to the container (Linux hosts)
# add to the runtime service: devices: ["/dev/bus/usb:/dev/bus/usb"]
```

The runtime reloads the skills registry automatically when `SKILL.md` files change in the shared volume, so a skill compiled by the gateway becomes available on port 18474 without a restart. To copy compiled skills to the host:

```bash
docker compose cp gateway:/app/skills ./skills
```

---

## 🧠 apk2skill — AI-Chat App-to-SKILL Compiler

apk2skill compiles an Android AI-chat app (ChatGPT, Claude, Gemini, …) into a portable `SKILL.md` that describes how to drive the app's UI, then serves that skill through an MCP server and an OpenAI-compatible REST API. It lives inside this gateway and reuses the existing ingestion, emulator, job queue, and FastAPI infrastructure.

### Pipeline

1. **Ingest** — `apps/extractor/src/container.py` unpacks `.apk`, `.apks`, `.xapk`, `.apkm`, or a split directory into a base APK + splits; `fingerprint.py` finds the launcher activity and detects the UI framework (Compose, Flutter, React Native, WebView, Views).
2. **Static UI analysis** — `ui_lexicon.py` + `ui_static.py` scan `strings.xml`, layouts, smali, and JS assets for role candidates (prompt input, send button, new chat, attach, model picker, …) with an obfuscated-ID penalty.
3. **Dynamic probing** (optional) — `ui_prober.py` drives an emulator/device through Probes 1–6, diffs UI snapshots (`ui_diff.py`), and promotes roles from observed state transitions. `vision_fallback.py` can resolve ambiguous nodes via an OpenAI-compatible vision endpoint (Set-of-Mark rendering).
4. **Compile** — `apps/gateway/src/skill_compiler.py` merges static candidates and dynamic findings into a `SkillSpec` and writes `skills/<skill_id>/SKILL.md` with YAML frontmatter (`skill_kind: ui_runtime`) plus `selectors`, `states`, `wait_profile`, and `workflows` blocks.
5. **Runtime** — `apps/runtime/` loads the skill, resolves selectors against a device, drives the state machine, watches the response stream (Signals A–E), and extracts the final text (clipboard sentinel → DOM → scroll-stitch).

### CLI

```bash
# Install runtime extras
pip install -e ".[uichat,vision]"

# Compile a SKILL.md from a decompiled APK directory (static-only, no device)
apk2skill compile ./decompiled --from-decompiled --static-only --out ./skills

# Compile from an APK/APKS/XAPK/APKM (dynamic probing when a device is attached)
apk2skill compile ./app.apk --out ./skills --device emulator-5554

# Verify a compiled skill
apk2skill verify ./skills/chat-android/SKILL.md --static-only

# Serve the skill over MCP (stdio or streamable HTTP)
apk2skill serve-mcp --skills-dir ./skills

# Serve the OpenAI-compatible REST API
apk2skill serve-api --skills-dir ./skills --host 0.0.0.0 --port 18474
```

### Gateway API

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/jobs/upload` | Upload an APK/container; supports `profile=api\|uichat\|both`, `device_serial`, `vision_model` |
| `GET` | `/jobs/{id}` | Job status, stage, and result summary |
| `GET` | `/jobs/{id}/result` | Full job result including `skill_id` / `skill_path` |
| `GET` | `/jobs/{id}/events` | SSE stream of job events |
| `GET` | `/jobs/{id}/log` | Job log lines |
| `GET` | `/jobs/{id}/artifact` | Artifact zip (includes `skills/<id>/SKILL.md`) |
| `GET` | `/jobs/{id}/artifact/{file_path}` | One file from the job output directory (for example `aether_capture/screenshot.png`); served as an attachment with `nosniff` and a sandbox CSP |
| `GET` | `/skills` | List compiled runtime skills |
| `GET` | `/skills/{skill_id}` | Skill metadata and spec |
| `GET` | `/skills/{skill_id}/skill.md` | Raw `SKILL.md` |
| `GET` | `/apps/{app_id}/skill.md` | Latest compiled skill for an app |
| `POST` | `/skills/{skill_id}/verify` | Verify a compiled skill (static or live device) |
| `GET` | `/v1/models` | OpenAI-compatible model list (one entry per compiled skill) |
| `POST` | `/v1/chat/completions` | Blocking or SSE (`stream: true`) chat completion backed by the app UI |
| `POST` | `/v1/apps/{skill_id}/new_chat` | Start a fresh chat in the app |
| `POST` | `/v1/apps/{skill_id}/stop` | Stop the current generation |
| `GET` | `/v1/apps/{skill_id}/state` | Current UI state of the app |

All `/v1/*` routes are also mounted on the gateway itself, so a single process can serve both the APK gateway and the OpenAI-compatible runtime. Set `GATEWAY_API_KEY` to require `X-API-Key` or `Authorization: Bearer` on `/v1/*`. The standalone runtime also exposes an auth-exempt `GET /health` endpoint for container health checks.

### MCP server

`apk2skill serve-mcp` exposes 8 tools: `list_available_apps`, `get_app_state`, `new_chat`, `send_prompt`, `stop_generation`, `get_latest_response`, `select_model`, and `attach_file`. Transport is stdio by default; pass `--transport http --port 17382` for streamable HTTP.

### Vision fallback (OpenProxy Gate 1)

When static and dynamic signals cannot disambiguate a node, `vision_fallback.py` sends a Set-of-Mark annotated screenshot to an OpenAI-compatible vision endpoint. Configure it with:

```bash
OPENPROXY_BASE_URL=https://free.zero-api.dev/v1
OPENPROXY_API_KEY=sk-op-...        # Gate 1 client key, stored in gitignored .env
OPENPROXY_VISION_MODEL=auto
```

The fallback is optional. Without `OPENPROXY_API_KEY` only vision resolution is disabled: dynamic probing still runs when a device or emulator is available. Pass `--static-only` to `apk2skill compile` (or `skip_dynamic=true` / `--static-only` to the gateway/CI job) when you do not want the pipeline to operate a device at all.

### Browser-side static compilation

`apk-skill-project` can compile a static-only `SKILL.md` entirely in the browser (`ui/skill-md/runtime-skill.js`) when the gateway is unreachable, and submits gateway jobs (`POST /jobs/upload`, `profile=uichat`) when it is. Both paths produce the same `SkillSpec` format. The gateway root routes (`/jobs/upload`, `/jobs/{id}/result`, `/jobs/{id}/artifact`, `/skills`) and the console API (`/api/jobs`, `/api/skills`) share the same `JobManager` and `SkillRegistry`, so the standalone editor and the web console consume identical pipeline results.

### CI

`.github/workflows/analyze-apk.yml` includes a `uichat-static` job that compiles the fixture decompiled app with `--static-only`, verifies the resulting `SKILL.md`, and uploads it as an artifact. `scripts/ci_analyze.py` accepts `--profile api|uichat|both` and `--static-only` for local/CI runs.

---

## 🤝 Contributing

Contributions are welcome! Here's how to get started:

```bash
# Fork and clone
git clone https://github.com/YOUR_USERNAME/shadow-apk-gateway.git
cd shadow-apk-gateway

# Install dev dependencies
pip install -e ".[dev]"

# Run tests
python -m pytest tests/ -v

# Run linter
ruff check .

# Run type checker
mypy packages/ apps/
```

### Contribution Areas

- 🔌 **New parsers** — Volley, Apollo GraphQL, gRPC/protobuf
- 🧪 **Test coverage** — integration tests, property-based testing
- 📱 **Dynamic analysis** — iOS support, real device support
- 🎨 **Web dashboard** — React/Next.js frontend for the gateway API
- 📖 **Documentation** — tutorials, video walkthroughs, example analyses

---

## 📄 License

This project is licensed under the MIT License — see the [LICENSE](LICENSE) file for details.

---

<p align="center">
  <strong>Built with 🔬 for the security research community</strong>
  <br/>
  <sub>
    If Shadow APK Gateway helps your research, consider giving it a ⭐
  </sub>
</p>
