"use client";

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { CodeBlock } from "@/components/shadow/bits";
import { BookOpen, Bug, GitBranch, Layers, ShieldCheck, Sparkles, Workflow } from "lucide-react";

const QUICKSTART = `# Clone and install
git clone https://github.com/usemanusai/shadow-apk-gateway.git
cd shadow-apk-gateway
pip install -e ".[dev]"

# Point the gateway to the sample catalog
export GATEWAY_CATALOGS_DIR=examples/quickstart
uvicorn apps.gateway.src.main:app --host 0.0.0.0 --port 18473

# Verify
curl http://localhost:18473/health
curl http://localhost:18473/apps
curl http://localhost:18473/apps/quickstart-demo/actions`;

const PIPELINE_CURL = `# Submit a real APK to the gateway pipeline (multipart)
curl -X POST http://localhost:18473/api/jobs \\
  -F "apk=@./app.apk" \\
  -F "profile=uichat" \\
  -F "skip_dynamic=true" \\
  -F "skip_review=false"

# 202 → { "id": "...", "profile": "uichat", "status": "queued" }
# GET /api/jobs/{id}/result | /events | /log | /artifact
# GET /api/skills | /api/skills/{id}/skill.md | /mcp | POST /verify`;

const MCP_SETUP = `{
  "mcpServers": {
    "apk2skill": {
      "command": "apk2skill",
      "args": ["serve-mcp", "--skills-dir", "./skills"]
    }
  }
}

// Streamable HTTP transport:
// apk2skill serve-mcp --skills-dir ./skills --transport http --port 17382`;

const AUTH_CURL = `# Public auth status (no session required)
curl https://shadow-apk-gateway.zero-api.dev/api/auth/status

# Sign in with password + Google Authenticator code
curl -c cookies.txt -X POST https://shadow-apk-gateway.zero-api.dev/api/auth/login \
  -H "content-type: application/json" \
  -d '{"username":"admin","password":"…","totp_code":"123456"}'

# Authenticated console API call (cookie or Bearer token)
curl -b cookies.txt https://shadow-apk-gateway.zero-api.dev/api/stats
curl -H "Authorization: Bearer <token>" https://shadow-apk-gateway.zero-api.dev/api/stats

# Sign out (revokes the session server-side)
curl -b cookies.txt -X POST https://shadow-apk-gateway.zero-api.dev/api/auth/logout`;

const STATIC_CLI = `# Static-only analysis (no emulator required)
python -m apps.extractor.src.cli analyze --apk ./my-app.apk --out ./output

# → output/ingest_manifest.json   (APK metadata)
# → output/static_findings.json   (discovered HTTP endpoints)`;

const SIGNALS: [string, string, string][] = [
  ["Dynamic trace exists", "+0.40", "Frida captured a live request"],
  ["Static finding exists", "+0.25", "Parser found bytecode evidence"],
  ["URL templates agree", "+0.15", "Static and dynamic URLs match"],
  ["HTTP 2xx response seen", "+0.10", "Endpoint returned a success status"],
  ["Static-only w/ concatenation", "−0.15", "URL built dynamically, less reliable"],
  ["Native library in call stack", "−0.20", "May be an internal/native call"],
  ["Opaque hash in URL", "−0.10", "Non-deterministic URL segment"],
];

const MILESTONES: [string, boolean, string][] = [
  ["M1 — Static Extractor", true, "APK ingestion + 5 bytecode parsers"],
  ["M2 — Dynamic Analyzer", true, "Emulator lifecycle + Frida instrumentation"],
  ["M3 — Trace Storage", true, "SQLite persistence + HAR export"],
  ["M4 — Merger & Scorer", true, "URL normalization + confidence scoring"],
  ["M5 — Gateway & OpenAPI", true, "REST API + spec generation"],
  ["M6 — Replay Engine", true, "HAR replay + response diffing"],
  ["M7 — Orchestrator", true, "End-to-end pipeline automation"],
  ["M8 — Web Dashboard", true, "Visual action catalog explorer (this console)"],
  ["M9 — Multi-APK Diffing", true, "Similarity matrix + endpoint drift — shipped in this console"],
  ["M10 — CI/CD Integration", true, "GitHub Actions for automated analysis"],
  ["M11 — apk2skill Runtime Skills", true, "Pipeline profiles, SKILL.md compiler, verification & MCP setup"],
];

export function DocsView() {
  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-xl font-bold tracking-tight md:text-2xl">Docs & Architecture</h1>
        <p className="mt-1 text-sm text-muted-foreground">How the gateway peels back the mobile app wrapper — from .apk to callable API in minutes.</p>
      </header>

      {/* Architecture diagram */}
      <section className="rounded-xl border bg-card/60 p-5">
        <h2 className="mb-4 flex items-center gap-2 text-sm font-semibold"><Workflow className="h-4 w-4 text-emerald-400" /> Layered Architecture</h2>
        <div className="grid gap-2 md:grid-cols-3">
          <LayerCard n="L1" title="Ingest" body="APK → dex → smali via apktool 2.9.3. Manifest parsing, package + version metadata." />
          <LayerCard n="L2" title="Static Parsers" body="Retrofit annotations, OkHttp builder chains, WebView bridges, bundled JS assets, deep links." highlight />
          <LayerCard n="L3" title="Dynamic Analysis" body="AVD lifecycle, Frida hooks (OkHttp3/Retrofit/WebView/TLS), universal SSL-pinning bypass, DroidBot-style UI traversal." />
          <LayerCard n="L3.5" title="Stealth Replay Plane" body="Damru device farm: Android-native stealth browser automation (Redroid + Playwright + CDP). Stealth replays hit catalog endpoints with real device fingerprints, producing live traces, HAR entries and benchmark proofs." />
          <LayerCard n="L4" title="Merger + Scorer" body="URL normalization (UUID/int/base64 → template vars), deterministic clustering, 8-signal confidence scoring, risk-tag inference." highlight />
          <LayerCard n="L5" title="Gateway" body="REST executor with param validation, auth injection, OpenAPI 3.1 generation, rate limiting, PII-masked audit logging." />
          <LayerCard n="L6" title="UI Skill" body="UI hierarchy analysis → SkillSpec → SKILL.md + skill.json, static/dynamic verification, and the apk2skill MCP server." highlight />
        </div>
      </section>

      {/* Pipeline profiles & runtime skills */}
      <section className="rounded-xl border bg-card/60 p-5">
        <h2 className="mb-4 flex items-center gap-2 text-sm font-semibold"><Sparkles className="h-4 w-4 text-emerald-400" /> Pipeline profiles & Runtime Skills</h2>
        <div className="grid gap-2 md:grid-cols-3">
          <LayerCard n="api" title="API Catalog" body="Static + dynamic API extraction → OpenAPI 3.1, review queue and REST executor." highlight />
          <LayerCard n="uichat" title="AI-Chat SKILL.md" body="UI hierarchy analysis → SkillSpec → SKILL.md + skill.json + MCP setup for AI-chat apps." highlight />
          <LayerCard n="both" title="Both" body="Runs the API catalog and runtime-skill pipelines in one job and emits both artifacts." />
        </div>
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <div>
            <h3 className="mb-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Submit a job (multipart)</h3>
            <CodeBlock code={PIPELINE_CURL} maxHeight="16rem" label="bash" />
          </div>
          <div>
            <h3 className="mb-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">MCP setup</h3>
            <CodeBlock code={MCP_SETUP} maxHeight="16rem" label="json" />
          </div>
        </div>
        <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
          The Pipeline view uploads the real APK to <code className="font-mono text-emerald-300">POST /api/jobs</code> and exposes every artifact:
          SKILL.md, skill.json, artifact ZIP, job.log, result JSON, static verification and the MCP setup dialog. The Runtime Skills view lists every
          compiled skill from <code className="font-mono text-emerald-300">GET /api/skills</code> with the same actions. No mock data is used.
        </p>
      </section>

      {/* Admin auth + 2FA */}
      <section className="rounded-xl border bg-card/60 p-5">
        <h2 className="mb-4 flex items-center gap-2 text-sm font-semibold"><ShieldCheck className="h-4 w-4 text-emerald-400" /> Admin login &amp; mandatory Google 2FA</h2>
        <div className="grid gap-2 md:grid-cols-3">
          <LayerCard n="Login" title="ARTEX-style portal" body="Split-screen /login page with username, password and a mandatory 6-digit Google Authenticator code on every sign-in." highlight />
          <LayerCard n="Session" title="HttpOnly JWT cookie" body="HS256 JWT with issuer, expiry and jti backed by SQLite; HttpOnly SameSite=Lax Secure cookie plus Bearer token for CLI clients." highlight />
          <LayerCard n="Guard" title="Route + API protection" body="Next.js proxy verifies the session with the gateway for pages and /api/*; unauthenticated pages redirect to /login, API calls return 401." />
        </div>
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <div>
            <h3 className="mb-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Auth API flow</h3>
            <CodeBlock code={AUTH_CURL} maxHeight="18rem" label="bash" />
          </div>
          <div className="space-y-3 text-xs leading-relaxed text-muted-foreground">
            <p>
              The gateway enforces the login when <code className="font-mono text-emerald-300">GATEWAY_AUTH_REQUIRED</code> is truthy
              (<code className="font-mono text-emerald-300">1/true/yes/on</code>). Passwords use bcrypt; legacy SHA-256 Aether hashes are accepted and
              upgraded on rotation. TOTP verification allows a ±1 step clock window and rejects replayed codes. Login attempts are rate-limited per IP
              and tracked per username without blocking valid credentials. Every console route except <code className="font-mono text-emerald-300">/api/auth/*</code>
              requires a session or API key, and legacy <code className="font-mono text-emerald-300">/apps/*</code>, <code className="font-mono text-emerald-300">/jobs/*</code>,
              <code className="font-mono text-emerald-300">/skills/*</code> and <code className="font-mono text-emerald-300">/v1/*</code> routes enforce the same login.
            </p>
            <p>
              First-run setup uses <code className="font-mono text-emerald-300">GATEWAY_SETUP_TOKEN</code> (or <code className="font-mono text-emerald-300">data/setup_token.txt</code>)
              to enroll Google Authenticator and set the admin password. The header session menu exposes change password, 2FA rotation and sign out.
              The live TOTP secret is never exported after enrollment; rotation is bound to the initiating session and credential generation.
            </p>
            <p>
              To reuse the Aether AI Phone admin entry, point <code className="font-mono text-emerald-300">GATEWAY_AUTH_CONFIG</code> at a copy of its
              <code className="font-mono text-emerald-300">admin_totp.json</code>; the same Google Authenticator code works on both portals.
            </p>
          </div>
        </div>
      </section>

      {/* Quickstart + static CLI */}
      <section className="grid gap-4 lg:grid-cols-2">
        <div>
          <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold"><Layers className="h-4 w-4 text-emerald-400" /> 30-second quickstart</h2>
          <CodeBlock code={QUICKSTART} maxHeight="22rem" label="bash" />
        </div>
        <div>
          <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold"><Bug className="h-4 w-4 text-emerald-400" /> Static-only analysis</h2>
          <CodeBlock code={STATIC_CLI} maxHeight="22rem" label="bash" />
          <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
            Works 100% offline — no Docker, KVM or emulator required. Dynamic mode (<code className="font-mono text-emerald-300">docker-compose --profile dynamic up</code>) adds Frida instrumentation for higher-confidence evidence.
          </p>
        </div>
      </section>

      {/* Confidence scoring */}
      <section className="rounded-xl border bg-card/60 p-5">
        <h2 className="mb-4 flex items-center gap-2 text-sm font-semibold"><ShieldCheck className="h-4 w-4 text-emerald-400" /> Confidence scoring model</h2>
        <div className="overflow-hidden rounded-lg border">
          <table className="w-full text-left text-sm">
            <thead className="bg-zinc-900/80">
              <tr className="font-mono text-[10px] uppercase tracking-widest text-zinc-500">
                <th className="px-4 py-2 font-medium">Signal</th>
                <th className="px-3 py-2 font-medium">Weight</th>
                <th className="hidden px-3 py-2 font-medium sm:table-cell">Description</th>
              </tr>
            </thead>
            <tbody>
              {SIGNALS.map(([sig, w, desc]) => (
                <tr key={sig} className="border-t border-zinc-800/60">
                  <td className="px-4 py-2 text-xs">{sig}</td>
                  <td className={`px-3 py-2 font-mono text-xs font-bold ${w.startsWith("+") ? "text-emerald-400" : "text-red-400"}`}>{w}</td>
                  <td className="hidden px-3 py-2 text-xs text-muted-foreground sm:table-cell">{desc}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-3 grid gap-2 sm:grid-cols-3">
          <BandCard emoji="🟢" label="High ≥ 0.75" desc="Strong evidence from multiple sources" cls="border-emerald-500/40 text-emerald-400" />
          <BandCard emoji="🟡" label="Medium 0.40–0.74" desc="Likely valid, may need review" cls="border-amber-500/40 text-amber-400" />
          <BandCard emoji="🔴" label="Low < 0.40" desc="Uncertain, requires manual verification" cls="border-red-500/40 text-red-400" />
        </div>
      </section>

      {/* FAQ */}
      <section className="rounded-xl border bg-card/60 p-5">
        <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold"><BookOpen className="h-4 w-4 text-emerald-400" /> FAQ & deep dives</h2>
        <Accordion type="single" collapsible className="w-full">
          <Faq q="Why does reverse-engineering APK endpoints matter?">
            Behind every &ldquo;Add to Cart&rdquo; button, login screen and feed refresh is an API call to a backend server — the real interface of the
            service. Security researchers need to see what data an app sends and receives; QA teams want to test backend behavior without clicking
            through UI flows; developers rebuilding or integrating with services need the actual API contracts. The gateway automates what used to take
            days of manual decompiling, proxy setup and correlation.
          </Faq>
          <Faq q="How does the SSL pinning bypass work?">
            The <code className="font-mono text-emerald-300">tls_keylog.js</code> Frida script hooks the Java security layer at runtime: it overrides
            TrustManager to trust everything, patches OkHostnameVerifier so hostname checks always pass, and exports TLS session keys in NSS Key Log
            format for Wireshark-compatible decryption. It only works on devices/emulators you control — it does not bypass TLS on production servers.
          </Faq>
          <Faq q="Static vs dynamic analysis — why both?">
            Static analysis reads the blueprints: it finds endpoints that might never be called (dead code, A/B branches, deprecated features). Dynamic
            analysis drives the car: it only captures what happens during a test run (possibly missing rarely-triggered endpoints). When both sources
            agree on the same endpoint, confidence is high (≥ 0.75). Single-source findings score lower and get flagged for manual review.
          </Faq>
          <Faq q="Why generate an OpenAPI spec — can't I just use cURL?">
            You can — the gateway supports direct execution via POST /execute. But the spec unlocks SDK generation in any language, import into
            Postman/Insomnia/Swagger UI, contract testing against API drift, and documentation that is always in sync with what was actually discovered.
          </Faq>
          <Faq q="What is HAR replay and response diffing?">
            During dynamic analysis, traffic is captured as HAR 1.2. Replay re-executes the exact same requests later to verify the API still behaves
            identically; the differ compares status codes, Jaccard-similarity of JSON keys, and flags schema regressions — automated API regression
            testing derived from observed app behavior.
          </Faq>
          <Faq q="How is the console protected?">
            The console is admin-only. The gateway enforces an ARTEX-style login portal with a mandatory Google Authenticator TOTP second factor,
            bcrypt password hashing, replay-protected TOTP, HS256 JWT sessions stored in SQLite, per-IP/per-username login rate limiting, and session
            revocation on logout, password change and 2FA rotation. The Next.js route guard verifies the session with the gateway for pages and
            <code className="font-mono text-emerald-300">/api/*</code>; unauthenticated pages redirect to <code className="font-mono text-emerald-300">/login</code>
            and unauthenticated API calls return <code className="font-mono text-red-300">401</code>. The BYOK <code className="font-mono text-emerald-300">/v1/*</code>
            surface keeps its own issued-key authentication.
          </Faq>
          <Faq q="How does dynamic UI probing find adb and the Aether clone?">
            <code className="font-mono text-emerald-300">resolve_adb_path()</code> checks <code className="font-mono text-emerald-300">GATEWAY_ADB_PATH</code>/
            <code className="font-mono text-emerald-300">ADB_PATH</code>, <code className="font-mono text-emerald-300">ANDROID_HOME</code>/
            <code className="font-mono text-emerald-300">ANDROID_SDK_ROOT</code>, <code className="font-mono text-emerald-300">PATH</code>, and common Windows/Linux SDK
            locations. The deployment runs a cloned Aether AI Phone container (<code className="font-mono text-emerald-300">shadow-aether-phone</code>) on ADB
            <code className="font-mono text-emerald-300">127.0.0.1:17356</code> with the rebranded ShadowOS v1 ROM overlay; the gateway uses it through
            <code className="font-mono text-emerald-300">GATEWAY_RUNTIME_DEVICE=127.0.0.1:17356</code>.
          </Faq>
          <Faq q="How are API keys scoped and enforced?">
            Issued keys carry four scopes — <code className="font-mono text-emerald-300">read</code>,{" "}
            <code className="font-mono text-emerald-300">review</code>, <code className="font-mono text-emerald-300">execute</code> and{" "}
            <code className="font-mono text-emerald-300">admin</code> — enforced <span className="text-zinc-300">server-side on every route class</span>.
            A presented key without the required scope gets <code className="font-mono text-red-300">403 scope_denied</code>, the denial lands in the audit
            trail, and a narrow key never widens access. Without any key the gateway runs open (console mode); setting{" "}
            <code className="font-mono text-emerald-300">GATEWAY_API_KEY</code> locks everything down.
          </Faq>
          <Faq q="Is pipeline progress real-time?">
            Yes — the console subscribes to a WebSocket stream (socket.io) that pushes per-job progress frames, layer log lines and completion events as
            they happen, with an in-viewer presence counter. The stream is console-wide: even outside the Pipeline view you get toast notifications when a
            job starts and when it finishes (with a jump-to-catalog action), plus a live &ldquo;N jobs running&rdquo; chip in the header. Missed a toast? The
            bell icon in the header opens the Activity Center — every start/finish event is kept there (with unread badges) and persists locally across
            reloads. If the socket cannot be reached, the view silently degrades to 1.5 s polling — the status chip in the Pipeline header always tells you
            which transport is live.
          </Faq>
          <Faq q="Can I copy a request or generate client code from the Try-It console?">
            Yes — every expanded operation has a <code className="font-mono text-emerald-300">cURL</code> button that copies the exact request (resolved
            path/query parameters, JSON body, API-key header) as a ready-to-run shell command. The{" "}
            <code className="font-mono text-emerald-300">code</code> button toggles generated snippets in three flavors — cURL, Python (requests) and
            JavaScript (fetch) — each with its own copy button. If the browser blocks clipboard access (permissions policy), the snippet is surfaced in the
            code panel for manual selection instead.
          </Faq>
          <Faq q="Does the Try-It console keep a history of my executions?">
            Yes — the last five runs per operation are kept in memory for the session. A status-pill strip above the response lets you pin any previous run
            (its status is colour-coded emerald/amber/red) and compare it with the newest one; the “latest” chip returns you to the live view. A fresh
            execution always becomes the pinned-forward default.
          </Faq>
          <Faq q="How is the confidence score broken down?">
            Open any action and check the Overview tab: the confidence waterfall stacks every scoring rule onto a running total until it reaches the stored
            score. Bonuses are emerald (dynamic trace +0.40, static finding +0.25, URL agreement +0.15, HTTP 2xx +0.10), penalties are red (static-only
            concat −0.15, native call stack −0.20, opaque hash −0.10), and dashed threshold lines mark the medium (0.40) and high (0.75) review bands.
            Hovering a column explains the rule; missed rules appear as hollow dots. The badge tells you whether the score was reproduced exactly from the
            stored signals or derived from evidence.
          </Faq>
          <Faq q="Can I save catalog filter combinations?">
            Yes — set any combination of search, method, status, confidence band, source and risk filters in an app catalog, then press the{" "}
            <code className="font-mono text-emerald-300">save</code> button in the filter bar and give the preset a name. Presets appear as chips under the
            filter row, stay highlighted while the active filters match, and are shared across every app catalog (stored locally in your browser). Click a
            chip to re-apply it, use the small × to delete it. The <code className="font-mono text-emerald-300">⋯</code> menu next to save also exports your
            presets to a portable <code className="font-mono text-emerald-300">shadow-filter-presets.json</code> file and imports them back on another
            browser or machine — invalid entries are skipped, duplicates merged.
          </Faq>
          <Faq q="Can I compare two time windows in Analytics?">
            Yes — flip on the <code className="font-mono text-cyan-300">Δ compare</code> toggle next to the window selector. Every KPI gains a delta chip
            and a dedicated comparison strip appears, putting the current window side-by-side with the previous window of the same length (executions,
            error rate in percentage points, average and p90 latency, unique paths). Colours follow health, not direction: latency going up is red even
            though the arrow points up. The preference is remembered per browser; “all time” has no previous period, so the toggle idles there.
          </Faq>
          <Faq q="What is the Stealth Lab?">
            The Stealth Lab runs the console's integration with{" "}
            <a href="https://github.com/akwin1234/damru" target="_blank" rel="noreferrer" className="font-mono text-violet-300 underline decoration-violet-500/40 hover:text-violet-200">Damru</a>
            {' '}— the open-source Android-native stealth browser automation framework (Redroid + Playwright + CDP, zero JS injection). Each worker is a
            containerized Android 14 device with an 8-layer fingerprint spoofing stack (system props, GPU binary patching, syscall interception, CDP
            overrides, worker interception, TLS/JA3 rotation, kernel-level network evasions, display spoofing). Boot a worker, then launch stealth
            replays of catalog actions, anti-bot benchmark proofs (CreepJS, Sannysoft, BrowserScan, Turnstile), or plain stealth browsing. The driver
            behind the lab is pluggable: when a real Redroid host is present (<code className="font-mono text-violet-300">DAMRU_MODE=live</code>) it
            drives the public <code className="font-mono text-violet-300">python -m damru</code> CLI; otherwise it runs a deterministic fleet
            simulation with the identical wire protocol.
          </Faq>
          <Faq q="How does a stealth replay change an action's confidence?">
            A successful stealth replay closes the trust loop: it stores a real Trace row (status, latency, HAR entry id) plus a dynamic Evidence row
            attributed to the device identity that ran it, then recomputes the action's confidence through the official 8-signal table — dynamic trace
            +0.40, URL agreement +0.15 and HTTP 2xx +0.10 can fire on top of existing static findings, while any stored penalties are preserved.
            Recomputation is monotonic: replays can only confirm signals that were genuinely observed, never erase them. Open any replayed action's
            Overview tab to see the waterfall light up.
          </Faq>
          <Faq q="What does the Analytics view show me?">
            It aggregates every masked <code className="font-mono text-emerald-300">execute</code> event from the audit trail into execution volume
            timelines (hourly / 6-hourly / daily buckets), p50/p90/max latency percentiles per endpoint, a 7-day hour-of-day traffic heatmap, per-app
            traffic share, pipeline success rates, API-key usage, and auto-generated insight callouts (traffic trend vs the previous window, error-rate
            warnings, slowest endpoints). Switch the window selector to re-slice everything between 24 h, 7 days or all time.
          </Faq>
          <Faq q="Are there keyboard shortcuts?">
            Yes — press <kbd className="rounded border border-zinc-700 bg-black/50 px-1 font-mono text-[11px] text-emerald-300">?</kbd> anywhere for the
            full overlay. Highlights: number keys <kbd className="rounded border border-zinc-700 bg-black/50 px-1 font-mono text-[11px]">1–0</kbd> jump
            straight to a view, <kbd className="rounded border border-zinc-700 bg-black/50 px-1 font-mono text-[11px]">g</kbd> then a letter (e.g.
            g→r for Review) uses GitHub-style goto chords,{" "}
            <kbd className="rounded border border-zinc-700 bg-black/50 px-1 font-mono text-[11px]">/</kbd> opens the command palette with global action
            search, and <kbd className="rounded border border-zinc-700 bg-black/50 px-1 font-mono text-[11px]">Esc</kbd> closes overlays.
          </Faq>
          <Faq q="What are the Workflow Templates?">
            Ten production-blueprints for real device automation, one run each time you need it: AI Chat → API Extractor (the user's original example —
            send a message, genuinely await the model's full answer, extract and emit it), Priority Email Watchdog (sender monitoring → 1-minute labelled
            alarm), Termux Command Pilot (run commands, let the model analyse output and self-steer follow-ups), Market Price Sentinel, Humanized Social
            Publisher, Long-Form Autopilot, Restock Watcher & Checkout, Daily Health Coach Loop, News Digest Distiller and Travel Deal Hunter. Every
            template embeds the full capability stack — adaptive waits, robustness, fallbacks, efficiency, human-like actions, human-logic
            self-correction and an autonomous self-healing loop — each individually toggleable.
          </Faq>
          <Faq q="How do I customize a template?">
            Two surfaces, same engine: the <b className="text-zinc-200">AI Chat tab</b> inside a template (describe changes in plain language — the model
            returns a validated DSL patch, shows what it changed, and refuses unsafe edits) and the <b className="text-zinc-200">visual editor</b>
            (reorder/enable/disable steps, edit params, JSON mode for power users, capability toggles). Customizations persist as a new template version
            and take effect on the next run.
          </Faq>
          <Faq q="Why do template runs take minutes instead of seconds?">
            Because they are real. The engine never fakes completion: AI steps genuinely call the inference engine and stream tokens as they arrive —
            a run cannot finish faster than the model does (big requests legitimately take minutes to hours; per-step timeouts adapt up to 24h and a
            stall watchdog warns instead of aborting). Monitor loops run their actual budget with adaptive pacing (backing off when quiet, accelerating
            as signals rise), and typing executes keystroke-by-keystroke at human cadence (~150ms/char with Gaussian jitter, φ-distributed pauses and
            realistic typo→backspace→retype cycles). You can watch all of it live in the run console, and STOP always reaches a clean terminal state.
          </Faq>
          <Faq q="What does the device plane do when no real device is connected?">
            The same thing the Stealth Lab does: it runs the documented deterministic device simulation (mode badge <code className="font-mono text-sky-300">plane:simulated</code> in
            every log line) — seeded price random-walks, φ-distributed mail arrivals, daily-health curves — so templates are fully exercisable in the
            sandbox. Connect a real Damru host (<code className="font-mono text-sky-300">DAMRU_MODE=live</code>) and the identical engine drives actual
            app surfaces; AI steps are real either way.
          </Faq>
          <Faq q="What is the Real Phone?">
            A fully controllable Android device surface living in the console (nav: <b className="text-zinc-200">Real Phone</b>, chord{" "}
            <code className="font-mono text-emerald-300">g v</code>). You can drive it by hand — tap launcher icons, type with the keyboard panel,
            hit hardware keys (Home/Back/Recents/Power/Volume), chat with the real model inside Nexus AI, run real guarded shell commands in Termux,
            and install catalog APKs onto the launcher. Every app the workflow templates target (Nexus AI, ShadowMail, MarketPulse, Pulse, FormFlow,
            ShopFast, VitaTrack, DailyByte, SkyScout, Termux) renders live on it.
          </Faq>
          <Faq q="How do autonomous runs appear on the Real Phone?">
            The workflow engine's device plane drives the same runtime your manual controls use: when a run opens an app you see the launcher ripple,
            logins visibly tap the credential fields, typing fills the composer keystroke-by-keystroke (typos included), send lifts it into a message
            bubble, model replies stream into the chat as they arrive, mail lands in the inbox with a heads-up notification, alarms ring the phone, and
            API emissions post a notification. Manual and agent actions share one event feed (colour-coded <span className="text-violet-300">agent</span> /{" "}
            <span className="text-emerald-300">user</span>), and the status bar shows an AGENT pill while a run is operating. The Autonomy Cockpit on the
            phone view quick-launches any template, and the run console's WATCH ON PHONE button jumps straight here.
          </Faq>
          <Faq q="What are the pipeline profiles?">
            The Pipeline view submits a real APK to <code className="font-mono text-emerald-300">POST /api/jobs</code> (multipart field{" "}
            <code className="font-mono text-emerald-300">apk</code>) with one of three profiles: <b className="text-zinc-200">api</b> runs the classic
            static + dynamic API extraction → OpenAPI 3.1 catalog; <b className="text-zinc-200">uichat</b> runs UI hierarchy analysis → SkillSpec →
            SKILL.md + skill.json for AI-chat apps; <b className="text-zinc-200">both</b> runs both pipelines in one job. Optional fields are{" "}
            <code className="font-mono text-emerald-300">skip_dynamic</code>, <code className="font-mono text-emerald-300">skip_review</code>,{" "}
            <code className="font-mono text-emerald-300">device_serial</code>, <code className="font-mono text-emerald-300">vision_model</code> and{" "}
            <code className="font-mono text-emerald-300">webhook_url</code>. Static-only runs set <code className="font-mono text-emerald-300">skip_dynamic=true</code>{" "}
            and never touch an emulator.
          </Faq>
          <Faq q="Where do compiled runtime skills live and how do I use them?">
            Every <b className="text-zinc-200">uichat</b> or <b className="text-zinc-200">both</b> job writes a skill under the gateway skills directory
            (<code className="font-mono text-emerald-300">GATEWAY_SKILLS_DIR</code>, default <code className="font-mono text-emerald-300">./skills</code>) as{" "}
            <code className="font-mono text-emerald-300">skills/&lt;skill_id&gt;/SKILL.md</code> plus <code className="font-mono text-emerald-300">skill.json</code>.
            The Runtime Skills view lists them from <code className="font-mono text-emerald-300">GET /api/skills</code>; each card links to SKILL.md and
            skill.json, runs static verification (<code className="font-mono text-emerald-300">POST /api/skills/&#123;id&#125;/verify</code>), opens the MCP setup
            dialog, and jumps to the matching app catalog. Completed job cards expose the same actions plus the artifact ZIP, job.log and result JSON.
          </Faq>
          <Faq q="How do I configure the apk2skill MCP server?">
            Open <b className="text-zinc-200">MCP setup</b> on any compiled skill (Pipeline job card or Runtime Skills card). The dialog fetches the real
            config and guide from <code className="font-mono text-emerald-300">GET /api/skills/&#123;id&#125;/mcp</code>. Add the JSON block to your AI IDE's MCP
            settings: <code className="font-mono text-emerald-300">command: "apk2skill"</code>,{" "}
            <code className="font-mono text-emerald-300">args: ["serve-mcp", "--skills-dir", "&lt;skills_dir&gt;"]</code>. The server exposes 8 tools
            (list_available_apps, get_app_state, new_chat, send_prompt, stop_generation, get_latest_response, select_model, attach_file). For streamable
            HTTP use <code className="font-mono text-emerald-300">--transport http --port 17382</code>. Install the runtime extras with{" "}
            <code className="font-mono text-emerald-300">pip install -e ".[uichat]"</code> and attach a device/emulator via ADB.
          </Faq>
          <Faq q="Which ports does the stack use?">
            All defaults are custom, non-standard ports: gateway <code className="font-mono text-emerald-300">18473</code>, Next.js console{" "}
            <code className="font-mono text-emerald-300">17321</code>, pipeline WebSocket <code className="font-mono text-emerald-300">17303</code>, Damru
            socket/REST <code className="font-mono text-emerald-300">17310</code>/<code className="font-mono text-emerald-300">17311</code>, device
            socket/REST <code className="font-mono text-emerald-300">17312</code>/<code className="font-mono text-emerald-300">17313</code>, Caddy{" "}
            <code className="font-mono text-emerald-300">17381</code>, MCP HTTP <code className="font-mono text-emerald-300">17382</code>, runtime API{" "}
            <code className="font-mono text-emerald-300">18474</code>, and emulator host mappings{" "}
            <code className="font-mono text-emerald-300">17354</code>/<code className="font-mono text-emerald-300">17355</code>. Override any of them with the
            environment variables in <code className="font-mono text-emerald-300">web/.env.example</code>.
          </Faq>
          <Faq q="Is this tool meant for hacking apps?">
            No. It is built for security auditors testing apps they are authorized to assess, developers reverse-engineering their own apps, QA teams
            building automated test suites, and researchers studying mobile architectures. All dynamic analysis runs on local emulators you control.
            Always ensure you have proper authorization before analyzing any application.
          </Faq>
          <Faq q="How is the Damru integration licensed and attributed?">
            The Stealth Lab is an original integration layer that drives the public{" "}
            <a href="https://github.com/akwin1234/damru" target="_blank" rel="noreferrer" className="font-mono text-violet-300 underline decoration-violet-500/40 hover:text-violet-200">Damru</a>{" "}
            CLI — no Damru source code is vendored or redistributed here. Damru itself is by akwin1234 and licensed under PolyForm Noncommercial 1.0.0
            (personal, educational and noncommercial research use; commercial use requires a separate written license from the upstream project). The
            stealth replay plane shares our ethical-use stance: authorized targets only, local containers you control, and every replay is logged in
            the PII-masked audit trail.
          </Faq>
        </Accordion>
      </section>

      {/* Roadmap */}
      <section className="rounded-xl border bg-card/60 p-5">
        <h2 className="mb-4 flex items-center gap-2 text-sm font-semibold"><GitBranch className="h-4 w-4 text-emerald-400" /> Roadmap</h2>
        <div className="grid gap-2 sm:grid-cols-2">
          {MILESTONES.map(([name, done, desc]) => (
            <div key={name} className={`flex items-start gap-3 rounded-lg border p-3 ${done ? "border-emerald-500/20 bg-emerald-500/4" : "border-zinc-800 bg-black/20"}`}>
              <span className={`mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[10px] font-bold ${done ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-400" : "border-zinc-600 text-zinc-500"}`}>
                {done ? "✓" : "→"}
              </span>
              <div className="min-w-0">
                <div className={`text-xs font-semibold ${done ? "text-emerald-300" : "text-zinc-300"}`}>{name}</div>
                <div className="text-[11px] text-muted-foreground">{desc}</div>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

function LayerCard({ n, title, body, highlight }: { n: string; title: string; body: string; highlight?: boolean }) {
  return (
    <div className={`rounded-lg border p-4 ${highlight ? "border-emerald-500/30 bg-emerald-500/4" : "border-zinc-800 bg-black/20"}`}>
      <span className="font-mono text-[10px] font-bold text-emerald-400">{n}</span>
      <div className="mt-0.5 text-sm font-semibold">{title}</div>
      <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{body}</p>
    </div>
  );
}

function BandCard({ emoji, label, desc, cls }: { emoji: string; label: string; desc: string; cls: string }) {
  return (
    <div className={`rounded-lg border bg-black/20 p-3 ${cls}`}>
      <div className="text-xs font-bold">{emoji} {label}</div>
      <div className="mt-0.5 text-[11px] text-muted-foreground">{desc}</div>
    </div>
  );
}

function Faq({ q, children }: { q: string; children: React.ReactNode }) {
  return (
    <AccordionItem value={q} className="border-zinc-800/70">
      <AccordionTrigger className="text-left text-sm font-medium hover:text-emerald-400 hover:no-underline">{q}</AccordionTrigger>
      <AccordionContent className="text-[13px] leading-relaxed text-muted-foreground">{children}</AccordionContent>
    </AccordionItem>
  );
}
