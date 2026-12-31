// ─── The 10 built-in workflow templates ─────────────────────────────────────
// Three are the user's original examples, mathematically optimized:
//   1. ai-chat-responder — AI chat app → extract the real AI answer → API
//   2. email-watchdog   — monitor a sender → 1-minute labelled alarm
//   3. termux-pilot     — drive Termux: commands, scripts, dev loops
// Seven more are engineered to be equally distinct in domain and shape:
//   4. market-sentinel   5. social-publisher   6. form-autopilot
//   7. restock-sniper    8. health-coach-loop  9. news-digest
//  10. travel-deal-hunter
//
// Every template embeds the full default capability stack (adaptive waits,
// robustness, fallbacks, efficiency, human-like actions, human-logic
// self-correction, autonomous loop) as tunable capabilities.
//
// Optimization notes (why the step chains look like this):
//   • login-once: credential entry is session-cached (efficiency) — later runs
//     skip straight past it via the condition step.
//   • exponential retry/backoff with jitter (see humanize.jitteredBackoff).
//   • monitor loops use adaptive pacing (EWMA back-off + near-miss
//     acceleration) instead of fixed polling.
//   • AI steps have generous adaptive timeouts (minutes→hours) — the engine
//     NEVER resolves them faster than the real model finishes.

import type { TemplateCapabilities, TemplateParam, WorkflowStep } from "./types";
import { DEFAULT_CAPABILITIES } from "./types";

interface TemplateDef {
  slug: string;
  name: string;
  category: string;
  icon: string;
  accent: string;
  description: string;
  paramsSchema: TemplateParam[];
  defaultParams: Record<string, string | number | boolean>;
  steps: WorkflowStep[];
  capabilities: TemplateCapabilities;
}

/** Shared params for templates that emit to an API/webhook. */
const WEBHOOK_PARAM: TemplateParam = {
  key: "webhookUrl",
  label: "Webhook / API endpoint",
  type: "string",
  default: "",
  placeholder: "https://example.dev/hooks/shadow",
  help: "Optional. When set, the final artifact is POSTed there with signed retries; otherwise it is recorded in the run output + audit trail.",
};

/** Shared AI-response timeout param (minutes → the engine converts to ms). */
const AI_TIMEOUT_PARAM: TemplateParam = {
  key: "aiResponseTimeoutMin",
  label: "AI response timeout (minutes)",
  type: "number",
  default: 30,
  help: "How long a single AI reply may legitimately take. Responses can take minutes or hours for big requests — the run genuinely waits the whole time.",
};

const STANDARD_RETRY = { maxAttempts: 3, backoffMs: 800, backoffMultiplier: 2 };
const PATIENT_RETRY = { maxAttempts: 4, backoffMs: 1_500, backoffMultiplier: 2.2 };

// ═══ 1. AI Chat Responder (user example #1, optimized) ══════════════════════

const aiChatResponder: TemplateDef = {
  slug: "ai-chat-responder",
  name: "AI Chat → API Extractor",
  category: "chat",
  icon: "Bot",
  accent: "emerald",
  description:
    "Opens an AI chat app, logs in once, starts (or resumes) a chat, types your message like a human, sends it — then GENUINELY waits for the full AI response to finish (minutes if needed, streamed live), retries on stall/error, extracts the final answer and emits it to your API.",
  paramsSchema: [
    { key: "appPackage", label: "Chat app package", type: "string", default: "com.example.aiassistant", help: "Android package id of the AI chat app.", required: true },
    { key: "message", label: "Message to send", type: "text", default: "Summarise the latest release notes and list any breaking changes.", required: true },
    { key: "existingChatId", label: "Existing chat id (optional)", type: "string", default: "", placeholder: "chat_9f3…", help: "Leave empty to start a NEW chat; set it to continue a previous thread." },
    { key: "attachImagePath", label: "Attachment path (optional)", type: "string", default: "", placeholder: "/sdcard/Pictures/diagram.png", help: "Optional image/document attached before sending." },
    { key: "maxStallSec", label: "Stall watchdog (seconds)", type: "number", default: 120, help: "If the AI produces nothing for this long, the step logs a warning and keeps waiting (robust, not abort-happy)." },
    AI_TIMEOUT_PARAM,
    WEBHOOK_PARAM,
  ],
  defaultParams: { appPackage: "com.termux", aiResponseTimeoutMin: 30 },
  capabilities: { ...DEFAULT_CAPABILITIES },
  steps: [
    {
      key: "open",
      name: "Open the chat app",
      kind: "open_app",
      description: "Cold-launch the app and wait for interactive-ready (adaptive load wait, not a fixed guess).",
      config: { appParam: "appPackage", readyProbe: "composer_visible" },
      retry: STANDARD_RETRY,
      fallback: { kind: "navigate", config: { target: "home" }, note: "If cold-launch fails, deep-link to home and continue." },
      timeoutMs: 120_000,
    },
    {
      key: "session_gate",
      name: "Session gate",
      kind: "condition",
      description: "Efficiency: skip login entirely when a cached session is still valid.",
      config: { expr: "session_valid == true", onTrue: "skip_next", onFalse: "continue" },
    },
    {
      key: "login",
      name: "Login (once, then cached)",
      kind: "login",
      description: "Humanized credential entry. Runs only when the session gate says so; the token is reused by later runs.",
      config: { method: "credentials", cacheKey: "{appPackage}:session" },
      retry: STANDARD_RETRY,
      fallback: { kind: "navigate", config: { target: "login_recovery" }, note: "Password-reset path when credentials are rejected twice." },
      timeoutMs: 300_000,
      humanize: { jitterMs: [350, 1_400], hesitateChance: 0.2, typoChance: 0.02 },
    },
    {
      key: "chat_target",
      name: "New or existing chat",
      kind: "navigate",
      description: "Opens a new thread when no chat id was given, otherwise resumes {existingChatId} (2 taps, context restored).",
      config: { target: "chat_composer", modeParam: "existingChatId" },
      retry: STANDARD_RETRY,
    },
    {
      key: "attach",
      name: "Attach media (optional)",
      kind: "attach_file",
      description: "Skipped automatically when no attachment path is provided.",
      config: { pathParam: "attachImagePath", optional: true },
      timeoutMs: 180_000,
    },
    {
      key: "compose",
      name: "Type the message (humanized)",
      kind: "type_text",
      description: "Gaussian keystroke cadence, φ word-pauses, realistic typos + backspace fixes, occasional hesitations.",
      config: { textParam: "message" },
      humanize: { jitterMs: [60, 260], hesitateChance: 0.12, typoChance: 0.035, pauseChance: 0.1 },
    },
    {
      key: "send",
      name: "Send the message",
      kind: "send",
      description: "Tap send and confirm the outgoing bubble actually left (delivery probe).",
      config: { probe: "outgoing_bubble" },
      retry: STANDARD_RETRY,
      timeoutMs: 60_000,
    },
    {
      key: "await_ai",
      name: "Wait for the FULL AI response",
      kind: "wait_ai_response",
      description: "THE critical step: genuinely awaits the model's complete answer — streamed live, stall-watched, never resolved early. Big requests legitimately take minutes or even hours; the run waits all of it.",
      config: { promptParam: "message", stallTimeoutParam: "maxStallSec", timeoutParamMin: "aiResponseTimeoutMin", retryOnStall: true },
      retry: { maxAttempts: 3, backoffMs: 4_000, backoffMultiplier: 2 },
      fallback: { kind: "send", config: { action: "regenerate" }, note: "On repeated stalls, tap regenerate once and wait again." },
      timeoutMs: 86_400_000, // param-driven: aiResponseTimeoutMin × 60s (max 24h)
    },
    {
      key: "extract",
      name: "Extract the final answer",
      kind: "extract_response",
      description: "Structured extraction (model-assisted, JSON-validated): answer text, language, sentiment, key points, truncation flag.",
      config: { source: "last_ai_response", schema: { answer: "string", language: "string", keyPoints: "string[]", truncated: "boolean" } },
      retry: STANDARD_RETRY,
    },
    {
      key: "emit",
      name: "Emit answer to API",
      kind: "emit_api",
      description: "POST the extracted answer (+ timing + token stats) to the webhook; always recorded to the run output and audit trail.",
      config: { payload: "chat_extraction", urlParam: "webhookUrl", retries: 3 },
      retry: PATIENT_RETRY,
    },
  ],
};

// ═══ 2. Email Watchdog (user example #2, optimized) ═════════════════════════

const emailWatchdog: TemplateDef = {
  slug: "email-watchdog",
  name: "Priority Email Watchdog",
  category: "email",
  icon: "Mail",
  accent: "amber",
  description:
    "Watches an email provider for an important incoming email (specific sender or subject pattern) with adaptive polling — accelerating as signals rise, backing off when quiet — then fires a 1-minute labelled alarm ('IMPORTANT EMAIL FROM …') and notifies your API.",
  paramsSchema: [
    { key: "appPackage", label: "Email app package", type: "string", default: "com.example.mail", required: true },
    { key: "watchSender", label: "Watch sender", type: "string", default: "example@mail.com", placeholder: "boss@corp.com", help: "Exact address or @domain.com for the whole domain." },
    { key: "subjectPattern", label: "Subject contains (optional)", type: "string", default: "", placeholder: "invoice, urgent, …" },
    { key: "pollEverySec", label: "Base poll interval (seconds)", type: "number", default: 60, help: "Starting interval; pacing adapts (back-off when quiet, accelerate on near-miss signals)." },
    { key: "budgetMin", label: "Watch budget (minutes)", type: "number", default: 480, help: "Total monitoring time before the run ends (up to 24h = 1440)." },
    { key: "alarmLeadSec", label: "Alarm lead (seconds)", type: "number", default: 60, help: "The alarm is scheduled this many seconds after detection (1-minute by default)." },
    WEBHOOK_PARAM,
  ],
  defaultParams: { appPackage: "com.termux", watchSender: "example@mail.com", alarmLeadSec: 60 },
  capabilities: { ...DEFAULT_CAPABILITIES },
  steps: [
    {
      key: "open",
      name: "Open the mail app",
      kind: "open_app",
      config: { appParam: "appPackage", readyProbe: "inbox_visible" },
      retry: STANDARD_RETRY,
      timeoutMs: 120_000,
    },
    {
      key: "session_gate",
      name: "Session gate",
      kind: "condition",
      config: { expr: "session_valid == true", onTrue: "skip_next", onFalse: "continue" },
    },
    {
      key: "login",
      name: "Login (once, then cached)",
      kind: "login",
      config: { method: "credentials", cacheKey: "{appPackage}:session" },
      retry: STANDARD_RETRY,
      timeoutMs: 300_000,
      humanize: { jitterMs: [350, 1_400], hesitateChance: 0.2, typoChance: 0.02 },
    },
    {
      key: "inbox",
      name: "Go to priority inbox",
      kind: "navigate",
      description: "Focused inbox first, falling back to All Mail — the probe reads the visible list either way.",
      config: { target: "inbox", scope: "focused_then_all" },
      retry: STANDARD_RETRY,
    },
    {
      key: "watch",
      name: "Monitor for the sender",
      kind: "monitor",
      description: "Adaptive loop: each tick reads the newest messages, scores near-miss signals (same-domain mail accelerates polling), backs off when quiet. The model classifies matched candidates against the watch rules (human-logic), reducing false alarms.",
      config: {
        probe: "inbox_newest",
        pollEveryParam: "pollEverySec",
        budgetMinParam: "budgetMin",
        minIntervalMs: 15_000,
        maxIntervalMs: 420_000,
        check: {
          kind: "hybrid",
          quickMatch: { senderParam: "watchSender", subjectContainsParam: "subjectPattern" },
          confirm: { kind: "llm_classify", prompt: "New email observed on the device: {message}. Watch rules — sender: {watchSender}, subject contains: '{subjectPattern}'. Is this email genuinely important/urgent for the recipient given the rules and its content? Reply STRICT JSON: {important: boolean, reason: string}.", threshold: 0.75 },
        },
        recordMatches: true,
      },
      retry: PATIENT_RETRY,
      fallback: { kind: "monitor", config: { probe: "notification_tray" }, note: "If the inbox probe degrades, watch the OS notification tray instead." },
      timeoutMs: 86_400_000,
    },
    {
      key: "alarm",
      name: "1-minute labelled alarm",
      kind: "alarm",
      description: "Schedules 'IMPORTANT EMAIL FROM {watchSender}' {alarmLeadSec}s ahead — real console alarm event (toast + audit + optional webhook).",
      config: { label: "IMPORTANT EMAIL FROM {watchSender}", delayParamSec: "alarmLeadSec", severity: "high" },
      retry: STANDARD_RETRY,
    },
    {
      key: "emit",
      name: "Notify API",
      kind: "emit_api",
      description: "POST the matched email (from, subject, receivedAt, importance reason) to the webhook.",
      config: { payload: "email_match", urlParam: "webhookUrl", retries: 3 },
      retry: PATIENT_RETRY,
    },
  ],
};

// ═══ 3. Termux Pilot (user example #3, optimized) ═══════════════════════════

const termuxPilot: TemplateDef = {
  slug: "termux-pilot",
  name: "Termux Command Pilot",
  category: "dev",
  icon: "Terminal",
  accent: "lime",
  description:
    "Drives a Termux environment: boot-checks the shell, runs your command/script with live output capture, lets the model analyse the result and (when autonomous mode is on) decide + run follow-up commands until the goal is met — every command is really executed, every analysis really inferred.",
  paramsSchema: [
    { key: "bootstrapCommand", label: "Bootstrap command", type: "string", default: "pwd && whoami && uname -a", help: "Environment sanity check executed first." },
    { key: "command", label: "Main command / script", type: "text", default: "python3 - <<'PY'\nprint('hello from termux pilot')\nPY", required: true },
    { key: "goal", label: "Goal (for autonomous mode)", type: "text", default: "Make the script exit 0 and print the expected output.", help: "The model steers follow-up commands toward this goal." },
    { key: "maxAutonomousIterations", label: "Max autonomous iterations", type: "number", default: 4, help: "Upper bound of AI-driven follow-up rounds (safety cap)." },
    { key: "commandTimeoutSec", label: "Command timeout (seconds)", type: "number", default: 120 },
    WEBHOOK_PARAM,
  ],
  defaultParams: { bootstrapCommand: "pwd && whoami && uname -a", commandTimeoutSec: 120 },
  capabilities: { ...DEFAULT_CAPABILITIES },
  steps: [
    {
      key: "open",
      name: "Open Termux",
      kind: "open_app",
      config: { appParam: "com.termux", readyProbe: "shell_prompt" },
      retry: STANDARD_RETRY,
    },
    {
      key: "bootstrap",
      name: "Bootstrap check",
      kind: "shell",
      description: "Verifies the environment is alive (cwd, user, kernel). Output lands in the run context for later steps.",
      config: { commandParam: "bootstrapCommand", timeoutParamSec: "commandTimeoutSec", capture: true },
      retry: STANDARD_RETRY,
      fallback: { kind: "shell", config: { command: "echo fallback && id", timeoutParamSec: "commandTimeoutSec" }, note: "If the bootstrap pipeline fails, a simpler probe confirms the shell works." },
    },
    {
      key: "main",
      name: "Run the main command",
      kind: "shell",
      description: "Executes {command} with streaming capture; exit code, stdout and stderr are all recorded.",
      config: { commandParam: "command", timeoutParamSec: "commandTimeoutSec", capture: true },
      retry: STANDARD_RETRY,
    },
    {
      key: "analyze",
      name: "AI analysis of output",
      kind: "ai_generate",
      description: "The model reads the real command output and judges success against {goal}, proposing the exact next command if needed.",
      config: {
        system: "You are a Termux automation copilot. You receive a command, its exit code and captured output. Reply with strict JSON: {success: boolean, analysis: string, nextCommand: string | null, escalate: boolean}. nextCommand must be a single safe shell line when success is false.",
        contextFields: ["shell.main.command", "shell.main.exitCode", "shell.main.stdout", "shell.main.stderr"],
        goalParam: "goal",
        jsonMode: true,
      },
      retry: STANDARD_RETRY,
      timeoutMs: 300_000,
    },
    {
      key: "auto_loop",
      name: "Autonomous fix loop",
      kind: "condition",
      description: "When autonomy is enabled and the analysis says not-success-yet: run the model's proposed command, re-analyse, up to {maxAutonomousIterations} rounds (self-heal loop with hard safety cap).",
      config: {
        expr: "capabilities.autonomousLoop == true && ai.analyze.success == false && loop_index < {maxAutonomousIterations}",
        onTrue: "run_shell_and_reanalyze",
        onFalse: "continue",
        maxIterationsParam: "maxAutonomousIterations",
        reanalyzeStep: "analyze",
      },
      retry: PATIENT_RETRY,
    },
    {
      key: "verify",
      name: "Verification run",
      kind: "shell",
      description: "Final confirmation command proving the goal state (idempotent re-run of the main command when success was declared).",
      config: { command: "echo 'verify:' && {command}", timeoutParamSec: "commandTimeoutSec", capture: true, when: "ai.analyze.success == true" },
      retry: STANDARD_RETRY,
    },
    {
      key: "emit",
      name: "Session report to API",
      kind: "emit_api",
      description: "Full pilot report: every command, exit codes, outputs, AI analyses, iterations used, total duration.",
      config: { payload: "termux_session_report", urlParam: "webhookUrl", retries: 3 },
      retry: PATIENT_RETRY,
    },
  ],
};

// ═══ 4. Market Sentinel ══════════════════════════════════════════════════════

const marketSentinel: TemplateDef = {
  slug: "market-sentinel",
  name: "Market Price Sentinel",
  category: "finance",
  icon: "TrendingUp",
  accent: "cyan",
  description:
    "Watches a ticker in a trading app with adaptive polling, detects threshold crossings (price target or % move), gets a model-written briefing of the move, then fires a labelled alert and notifies your API.",
  paramsSchema: [
    { key: "appPackage", label: "Trading app package", type: "string", default: "com.example.trader", required: true },
    { key: "ticker", label: "Ticker / symbol", type: "string", default: "BTC-EUR", required: true },
    { key: "thresholdPct", label: "Alert on % move", type: "number", default: 2.5, help: "Fires when the observed move vs. baseline crosses this percentage." },
    { key: "direction", label: "Direction", type: "select", default: "any", options: ["any", "up", "down"] },
    { key: "pollEverySec", label: "Base poll interval (seconds)", type: "number", default: 45 },
    { key: "budgetMin", label: "Watch budget (minutes)", type: "number", default: 720 },
    WEBHOOK_PARAM,
  ],
  defaultParams: { appPackage: "com.example.trader", thresholdPct: 2.5, direction: "any" },
  capabilities: { ...DEFAULT_CAPABILITIES },
  steps: [
    { key: "open", name: "Open trading app", kind: "open_app", config: { appParam: "appPackage", readyProbe: "watchlist_visible" }, retry: STANDARD_RETRY },
    {
      key: "session_gate",
      name: "Session gate",
      kind: "condition",
      config: { expr: "session_valid == true", onTrue: "skip_next", onFalse: "continue" },
    },
    { key: "login", name: "Login (once, then cached)", kind: "login", config: { method: "credentials", cacheKey: "{appPackage}:session" }, retry: STANDARD_RETRY, timeoutMs: 300_000, humanize: { jitterMs: [350, 1_400], hesitateChance: 0.2, typoChance: 0.02 } },
    { key: "ticker_page", name: "Open {ticker} page", kind: "navigate", config: { target: "asset_detail", symbolParam: "ticker" }, retry: STANDARD_RETRY },
    {
      key: "baseline",
      name: "Capture baseline quote",
      kind: "extract_response",
      description: "First reading becomes the baseline the % move is computed against (mathematically stable reference, not a running average that drifts).",
      config: { source: "device_probe", probe: "quote", fields: ["price", "change24h", "volume"], as: "baseline" },
      retry: STANDARD_RETRY,
    },
    {
      key: "watch",
      name: "Monitor price vs threshold",
      kind: "monitor",
      description: "Adaptive loop: |move| approaching the threshold accelerates polling (up to 4×), quiet markets back off. Fires when the move crosses {thresholdPct}% in the chosen direction.",
      config: {
        probe: "quote",
        pollEveryParam: "pollEverySec",
        budgetMinParam: "budgetMin",
        minIntervalMs: 10_000,
        maxIntervalMs: 600_000,
        check: {
          kind: "expr",
          directionParam: "direction",
          expressions: {
            up: "(price / baseline.price - 1) * 100 >= {thresholdPct}",
            down: "(baseline.price / price - 1) * 100 >= {thresholdPct}",
            any: "(price / baseline.price - 1) * 100 >= {thresholdPct} || (baseline.price / price - 1) * 100 >= {thresholdPct}",
          },
          nearMissSignal: "(price / baseline.price - 1) * 100 / {thresholdPct}",
        },
        recordMatches: true,
      },
      retry: PATIENT_RETRY,
      timeoutMs: 86_400_000,
    },
    {
      key: "brief",
      name: "AI move briefing",
      kind: "ai_generate",
      description: "Model writes a 3-sentence briefing: what moved, how much, context from the observed series (real inference).",
      config: {
        system: "You are a terse market analyst. Given baseline and trigger quotes plus recent observations, write a 3-sentence briefing. Strict JSON: {headline, briefing, severity}.",
        contextFields: ["baseline", "monitor.match", "monitor.observations"],
        jsonMode: true,
      },
      retry: STANDARD_RETRY,
    },
    {
      key: "alarm",
      name: "Price alert",
      kind: "alarm",
      description: "Labelled alarm '{ticker} moved {thresholdPct}% · {direction}' — instant (delay 0).",
      config: { label: "{ticker} moved ≥{thresholdPct}%", delaySec: 0, severity: "high" },
    },
    { key: "emit", name: "Notify API", kind: "emit_api", config: { payload: "market_alert", urlParam: "webhookUrl", retries: 3 }, retry: PATIENT_RETRY },
  ],
};

// ═══ 5. Social Publisher ═════════════════════════════════════════════════════

const socialPublisher: TemplateDef = {
  slug: "social-publisher",
  name: "Humanized Social Publisher",
  category: "social",
  icon: "Share2",
  accent: "fuchsia",
  description:
    "Has the model draft a post from your topic, opens the social app and types it like a person (cadence, typos + fixes, hesitations), publishes, then verifies the post is live and snapshots early engagement before reporting.",
  paramsSchema: [
    { key: "appPackage", label: "Social app package", type: "string", default: "com.example.social", required: true },
    { key: "topic", label: "Post topic / brief", type: "text", default: "Ship log: what we learned automating APK analysis this week.", required: true },
    { key: "tone", label: "Tone", type: "select", default: "witty-professional", options: ["witty-professional", "formal", "hype", "dry-humour", "educational"] },
    { key: "maxChars", label: "Max characters", type: "number", default: 280 },
    { key: "includeHashtags", label: "Append hashtags", type: "boolean", default: true },
    { key: "engagementWaitMin", label: "Engagement snapshot after (minutes)", type: "number", default: 15 },
    WEBHOOK_PARAM,
  ],
  defaultParams: { appPackage: "com.example.social", tone: "witty-professional", includeHashtags: true },
  capabilities: { ...DEFAULT_CAPABILITIES },
  steps: [
    {
      key: "draft",
      name: "AI drafts the post",
      kind: "ai_generate",
      description: "Real model call: topic + tone + char budget → post text (hashtags appended when enabled). Length-clamped and tone-checked.",
      config: {
        system: "You write social posts. Given a topic, tone and a hard character budget, reply with strict JSON: {text, hashtags: string[]}. The text alone must fit the budget; only append hashtags when the total still fits.",
        contextFields: [],
        topicParam: "topic",
        toneParam: "tone",
        maxCharsParam: "maxChars",
        hashtagsParam: "includeHashtags",
        jsonMode: true,
      },
      retry: STANDARD_RETRY,
    },
    { key: "open", name: "Open the social app", kind: "open_app", config: { appParam: "appPackage", readyProbe: "feed_visible" }, retry: STANDARD_RETRY },
    {
      key: "session_gate",
      name: "Session gate",
      kind: "condition",
      config: { expr: "session_valid == true", onTrue: "skip_next", onFalse: "continue" },
    },
    { key: "login", name: "Login (once, then cached)", kind: "login", config: { method: "credentials", cacheKey: "{appPackage}:session" }, retry: STANDARD_RETRY, timeoutMs: 300_000, humanize: { jitterMs: [350, 1_400], hesitateChance: 0.2, typoChance: 0.02 } },
    { key: "composer", name: "Open composer", kind: "navigate", config: { target: "post_composer" }, retry: STANDARD_RETRY },
    {
      key: "type",
      name: "Type the post (humanized)",
      kind: "type_text",
      description: "The full drafted text typed with human cadence — typos happen and get corrected like a person would.",
      config: { textFromStep: "draft.text" },
      humanize: { jitterMs: [55, 240], hesitateChance: 0.15, typoChance: 0.04, pauseChance: 0.12 },
    },
    { key: "publish", name: "Publish", kind: "send", config: { probe: "post_confirmation" }, retry: STANDARD_RETRY, timeoutMs: 90_000 },
    {
      key: "verify_wait",
      name: "Let it breathe",
      kind: "monitor",
      description: "Waits {engagementWaitMin} minutes (adaptive single-shot monitor) so early engagement can accumulate, then probes the live post.",
      config: {
        probe: "post_metrics",
        pollEveryParam: "engagementWaitMin",
        pollEveryUnit: "minutes",
        singleShot: true,
        budgetMinParam: "engagementWaitMin",
        check: { kind: "expr", expression: "elapsed >= budget" },
        recordMatches: false,
      },
      timeoutMs: 7_200_000,
    },
    {
      key: "extract",
      name: "Snapshot engagement",
      kind: "extract_response",
      description: "Reads likes/reposts/replies from the live post into the report (device probe + structured parse).",
      config: { source: "device_probe", probe: "post_metrics", fields: ["likes", "reposts", "replies", "impressions"], as: "engagement" },
      retry: STANDARD_RETRY,
    },
    { key: "emit", name: "Report to API", kind: "emit_api", config: { payload: "social_post_report", urlParam: "webhookUrl", retries: 3 }, retry: PATIENT_RETRY },
  ],
};

// ═══ 6. Form Autopilot ═══════════════════════════════════════════════════════

const formAutopilot: TemplateDef = {
  slug: "form-autopilot",
  name: "Long-Form Autopilot",
  category: "forms",
  icon: "ClipboardList",
  accent: "orange",
  description:
    "Fills a long multi-page form from your data blob: humanized field entry, per-page validation with model-guided self-correction when a field is rejected, a full preflight review before the final submit, and a confirmation capture.",
  paramsSchema: [
    { key: "appPackage", label: "Form app / webview package", type: "string", default: "com.example.applicant", required: true },
    { key: "formData", label: "Form data (JSON)", type: "text", default: "{\n  \"full_name\": \"Ada Lovelace\",\n  \"email\": \"ada@example.dev\",\n  \"years_experience\": \"9\",\n  \"motivation\": \"Reliable pipelines beat heroic fixes.\"\n}", required: true, help: "JSON object whose keys map to form field labels." },
    { key: "reviewBeforeSubmit", label: "AI preflight review", type: "boolean", default: true, help: "Model re-reads every entered value for consistency before submitting." },
    WEBHOOK_PARAM,
  ],
  defaultParams: { appPackage: "com.example.applicant", reviewBeforeSubmit: true },
  capabilities: { ...DEFAULT_CAPABILITIES },
  steps: [
    { key: "open", name: "Open the form", kind: "open_app", config: { appParam: "appPackage", readyProbe: "form_first_page" }, retry: STANDARD_RETRY },
    {
      key: "fill",
      name: "Fill fields (humanized, self-correcting)",
      kind: "type_text",
      description: "Iterates every key of {formData}: tab-to-field, type value humanized; when validation rejects a value the model re-reads the field label + error and re-enters a corrected value (human-logic self-correction).",
      config: { mode: "form_fill", dataParam: "formData", onError: "llm_self_correct" },
      retry: { maxAttempts: 4, backoffMs: 1_000, backoffMultiplier: 2 },
      humanize: { jitterMs: [70, 300], hesitateChance: 0.12, typoChance: 0.03, pauseChance: 0.1 },
      timeoutMs: 1_800_000,
    },
    {
      key: "preflight",
      name: "AI preflight review",
      kind: "condition",
      description: "When {reviewBeforeSubmit}: the model compares entered values against the data blob + visible field labels; mismatches are re-entered before submit.",
      config: {
        expr: "{reviewBeforeSubmit} == true",
        onTrue: "llm_review_then_fix",
        onFalse: "continue",
        reviewPrompt: "Compare entered values with intended values. Reply strict JSON: {allCorrect: boolean, corrections: [{field, value}]}.",
      },
      retry: STANDARD_RETRY,
    },
    { key: "review_screen", name: "Capture review page", kind: "screenshot", config: { as: "review_page" }, retry: STANDARD_RETRY },
    { key: "submit", name: "Submit the form", kind: "send", config: { probe: "submission_confirmation" }, retry: { maxAttempts: 2, backoffMs: 2_000, backoffMultiplier: 2 }, timeoutMs: 180_000 },
    { key: "confirm", name: "Capture confirmation", kind: "screenshot", config: { as: "confirmation" }, retry: STANDARD_RETRY },
    { key: "emit", name: "Report to API", kind: "emit_api", config: { payload: "form_submission_report", urlParam: "webhookUrl", retries: 3 }, retry: PATIENT_RETRY },
  ],
};

// ═══ 7. Restock Sniper ═══════════════════════════════════════════════════════

const restockSniper: TemplateDef = {
  slug: "restock-sniper",
  name: "Restock Watcher & Checkout",
  category: "commerce",
  icon: "PackageSearch",
  accent: "rose",
  description:
    "Polls a product page until stock appears (adaptive fast-polling as availability signals rise), then switches to speed-tuned checkout: add-to-cart, humanized but efficient address/payment entry, order placement and confirmation — with a hard spend guard.",
  paramsSchema: [
    { key: "appPackage", label: "Store app package", type: "string", default: "com.example.shop", required: true },
    { key: "productQuery", label: "Product search query", type: "string", default: "gpu rx 7800 xt", required: true },
    { key: "pollEverySec", label: "Base poll interval (seconds)", type: "number", default: 30 },
    { key: "budgetMin", label: "Watch budget (minutes)", type: "number", default: 240 },
    { key: "maxPriceEur", label: "Hard price ceiling (EUR)", type: "number", default: 600, help: "Safety guard: checkout aborts when the price exceeds this." },
    { key: "expressMode", label: "Express mode (faster, less human-like at checkout)", type: "boolean", default: false },
    WEBHOOK_PARAM,
  ],
  defaultParams: { appPackage: "com.example.shop", pollEverySec: 30, maxPriceEur: 600 },
  capabilities: { ...DEFAULT_CAPABILITIES },
  steps: [
    { key: "open", name: "Open the store", kind: "open_app", config: { appParam: "appPackage", readyProbe: "search_ready" }, retry: STANDARD_RETRY },
    {
      key: "session_gate",
      name: "Session gate",
      kind: "condition",
      config: { expr: "session_valid == true", onTrue: "skip_next", onFalse: "continue" },
    },
    { key: "login", name: "Login (once, then cached)", kind: "login", config: { method: "credentials", cacheKey: "{appPackage}:session" }, retry: STANDARD_RETRY, timeoutMs: 300_000, humanize: { jitterMs: [300, 1_200], hesitateChance: 0.18, typoChance: 0.02 } },
    { key: "product", name: "Find the product", kind: "navigate", config: { target: "product_detail", queryParam: "productQuery" }, retry: STANDARD_RETRY },
    {
      key: "watch",
      name: "Monitor stock availability",
      kind: "monitor",
      description: "Adaptive availability polling: 'notify me' buttons and price fields appearing accelerate the poll (near-miss signal), sold-out states back off. Fires the moment an 'add to cart' control exists.",
      config: {
        probe: "product_availability",
        pollEveryParam: "pollEverySec",
        budgetMinParam: "budgetMin",
        minIntervalMs: 5_000,
        maxIntervalMs: 300_000,
        check: { kind: "expr", expression: "availability == 'in_stock'", nearMissSignal: "availability == 'low_stock' || price_visible" },
        recordMatches: true,
      },
      retry: PATIENT_RETRY,
      timeoutMs: 86_400_000,
    },
    {
      key: "price_guard",
      name: "Price guard",
      kind: "condition",
      description: "Hard safety: aborts checkout when the live price exceeds {maxPriceEur} (fail the run instead of overspending).",
      config: { expr: "price <= {maxPriceEur}", onTrue: "continue", onFalse: "fail_run", failMessage: "Live price exceeded the hard ceiling — checkout refused by design." },
    },
    { key: "cart", name: "Add to cart", kind: "send", config: { action: "add_to_cart", probe: "cart_badge" }, retry: STANDARD_RETRY, humanize: { jitterMs: [40, 160], hesitateChance: 0.05, typoChance: 0 }, timeoutMs: 60_000 },
    { key: "checkout", name: "Go to checkout", kind: "navigate", config: { target: "checkout" }, retry: STANDARD_RETRY, timeoutMs: 90_000 },
    {
      key: "details",
      name: "Address & payment entry",
      kind: "type_text",
      description: "Speed/stealth balance: express mode shrinks jitter and disables typos; normal mode keeps full humanization.",
      config: { mode: "checkout_details", expressParam: "expressMode" },
      humanize: { jitterMs: [60, 220], hesitateChance: 0.08, typoChance: 0.015 },
      timeoutMs: 600_000,
    },
    { key: "order", name: "Place the order", kind: "send", config: { action: "place_order", probe: "order_confirmation" }, retry: { maxAttempts: 2, backoffMs: 2_500, backoffMultiplier: 2 }, timeoutMs: 180_000 },
    { key: "alarm", name: "Order confirmation alarm", kind: "alarm", config: { label: "ORDER PLACED · {productQuery}", delaySec: 0, severity: "high" } },
    { key: "emit", name: "Report to API", kind: "emit_api", config: { payload: "order_report", urlParam: "webhookUrl", retries: 3 }, retry: PATIENT_RETRY },
  ],
};

// ═══ 8. Health Coach Loop ════════════════════════════════════════════════════

const healthCoachLoop: TemplateDef = {
  slug: "health-coach-loop",
  name: "Daily Health Coach Loop",
  category: "health",
  icon: "HeartPulse",
  accent: "teal",
  description:
    "Reads today's metrics from a health app, gets a real model-written coaching analysis + plan, logs the plan into the journal with humanized typing, then runs a daytime reminder loop that pings you about hydration/movement until evening.",
  paramsSchema: [
    { key: "appPackage", label: "Health app package", type: "string", default: "com.example.health", required: true },
    { key: "focus", label: "Coach focus", type: "select", default: "balanced", options: ["balanced", "recovery", "endurance", "strength", "sleep"] },
    { key: "reminderStartHour", label: "Reminder window start (hour)", type: "number", default: 9 },
    { key: "reminderEndHour", label: "Reminder window end (hour)", type: "number", default: 21 },
    { key: "reminderEveryMin", label: "Reminder interval (minutes)", type: "number", default: 90 },
    WEBHOOK_PARAM,
  ],
  defaultParams: { appPackage: "com.example.health", focus: "balanced" },
  capabilities: { ...DEFAULT_CAPABILITIES },
  steps: [
    { key: "open", name: "Open the health app", kind: "open_app", config: { appParam: "appPackage", readyProbe: "today_dashboard" }, retry: STANDARD_RETRY },
    { key: "metrics", name: "Read today's metrics", kind: "extract_response", description: "Device probe: steps, sleep score, resting HR, readiness — the raw numbers the coach reasons over.", config: { source: "device_probe", probe: "daily_metrics", fields: ["steps", "sleepScore", "restingHr", "readiness"], as: "metrics" }, retry: STANDARD_RETRY },
    {
      key: "coach",
      name: "AI coach analysis + plan",
      kind: "ai_generate",
      description: "Real model inference over the observed metrics with the chosen focus → strict-JSON plan (sessions, hydration targets, recovery advice).",
      config: {
        system: "You are a pragmatic health coach. Given daily metrics and a focus area, reply strict JSON: {summary, plan: string[], hydrationTargetMl, intensity: 'low'|'moderate'|'high', caution: string | null}. Be specific and numbers-driven.",
        contextFields: ["metrics"],
        focusParam: "focus",
        jsonMode: true,
      },
      retry: STANDARD_RETRY,
    },
    { key: "journal", name: "Open journal", kind: "navigate", config: { target: "notes_journal" }, retry: STANDARD_RETRY },
    { key: "log_plan", name: "Log the plan (humanized)", kind: "type_text", config: { textFromStep: "coach.plan_text" }, humanize: { jitterMs: [60, 260], hesitateChance: 0.12, typoChance: 0.03 } },
    {
      key: "reminders",
      name: "Daytime reminder loop",
      kind: "monitor",
      description: "Runs until the reminder window closes: every {reminderEveryMin} minutes an adaptive-timed alarm nudges hydration/movement (skips outside {reminderStartHour}–{reminderEndHour}).",
      config: {
        probe: "clock",
        pollEveryParam: "reminderEveryMin",
        pollEveryUnit: "minutes",
        budgetMinParam: "reminderEndHour",
        budgetUnit: "hours_of_day",
        windowStartParam: "reminderStartHour",
        windowEndParam: "reminderEndHour",
        check: { kind: "expr", expression: "localHour >= {reminderEndHour}" },
        onTick: { kind: "alarm", label: "Coach nudge · hydration + movement", severity: "low", inWindowGuard: true },
        recordMatches: false,
      },
      timeoutMs: 43_200_000,
    },
    { key: "emit", name: "Daily digest to API", kind: "emit_api", config: { payload: "health_coach_digest", urlParam: "webhookUrl", retries: 3 }, retry: PATIENT_RETRY },
  ],
};

// ═══ 9. News Digest Distiller ════════════════════════════════════════════════

const newsDigest: TemplateDef = {
  slug: "news-digest",
  name: "News Digest Distiller",
  category: "news",
  icon: "Newspaper",
  accent: "sky",
  description:
    "Sweeps a news app's top stories, has the model cluster + summarize them into a tight digest (with novelty scoring vs. the previous sweep), and loops autonomously — each cycle only emits when there is enough new signal, so your API never gets noise.",
  paramsSchema: [
    { key: "appPackage", label: "News app package", type: "string", default: "com.example.news", required: true },
    { key: "topics", label: "Topic filter", type: "string", default: "technology, security, ai", help: "Comma-separated; empty = everything." },
    { key: "sweepEveryMin", label: "Sweep interval (minutes)", type: "number", default: 90 },
    { key: "noveltyThreshold", label: "Novelty threshold (0-1)", type: "number", default: 0.55, help: "Minimum model-scored novelty before a digest is emitted." },
    { key: "cycles", label: "Sweep cycles", type: "number", default: 6, help: "How many sweeps before the run completes (autonomous loop)." },
    WEBHOOK_PARAM,
  ],
  defaultParams: { appPackage: "com.example.news", noveltyThreshold: 0.55 },
  capabilities: { ...DEFAULT_CAPABILITIES },
  steps: [
    { key: "open", name: "Open the news app", kind: "open_app", config: { appParam: "appPackage", readyProbe: "top_stories" }, retry: STANDARD_RETRY },
    {
      key: "sweep",
      name: "Sweep top stories",
      kind: "extract_response",
      description: "Device probe of the visible story list: headline, source, relative time — stored as this cycle's raw corpus.",
      config: { source: "device_probe", probe: "top_stories", fields: ["headline", "source", "ageMinutes"], as: "corpus", max: 30 },
      retry: STANDARD_RETRY,
    },
    {
      key: "digest",
      name: "AI cluster + summarize",
      kind: "ai_generate",
      description: "Model clusters the corpus, dedupes against the previous cycle's headlines, scores novelty 0–1 and writes the digest. Strict JSON.",
      config: {
        system: "You are a news editor. Given a story corpus (and the previous digest's headlines), cluster duplicates, score novelty 0-1 for the batch, and write a tight digest (max 8 bullets). Reply strict JSON: {novelty: number, bullets: string[], headlineCount: number, recurringStories: string[]}.",
        contextFields: ["corpus", "history.last_digest"],
        topicsParam: "topics",
        jsonMode: true,
      },
      retry: STANDARD_RETRY,
    },
    {
      key: "novelty_gate",
      name: "Novelty gate",
      kind: "condition",
      description: "Efficiency: only emit when novelty ≥ {noveltyThreshold}; otherwise the cycle is skipped silently (no API noise).",
      config: { expr: "ai.digest.novelty >= {noveltyThreshold}", onTrue: "continue", onFalse: "skip_next" },
    },
    { key: "emit", name: "Publish digest", kind: "emit_api", config: { payload: "news_digest", urlParam: "webhookUrl", retries: 3 }, retry: PATIENT_RETRY },
    {
      key: "next_cycle",
      name: "Autonomous next sweep",
      kind: "condition",
      description: "Waits {sweepEveryMin} minutes (adaptive wait), then loops back to the sweep until {cycles} cycles are done — the self-healing loop the template is named for.",
      config: {
        expr: "loop_index < {cycles}",
        onTrue: "goto",
        onFalse: "continue",
        gotoStep: "sweep",
        waitBeforeGotoParam: "sweepEveryMin",
        waitUnit: "minutes",
      },
      timeoutMs: 86_400_000,
    },
  ],
};

// ═══ 10. Travel Deal Hunter ══════════════════════════════════════════════════

const travelDealHunter: TemplateDef = {
  slug: "travel-deal-hunter",
  name: "Travel Deal Hunter",
  category: "travel",
  icon: "Plane",
  accent: "violet",
  description:
    "Watches a route in a travel app across dates, detects a price drop beyond your threshold, gets a model briefing on the deal, prefills the booking flow with passenger details (humanized) and fires a deal alarm — booking stays one confirmation away, never auto-purchased.",
  paramsSchema: [
    { key: "appPackage", label: "Travel app package", type: "string", default: "com.example.travel", required: true },
    { key: "route", label: "Route", type: "string", default: "AMS → BCN", required: true },
    { key: "dateWindow", label: "Date window", type: "string", default: "next month, 5-night trip", help: "Natural language; the model converts it to concrete probe dates." },
    { key: "dropThresholdPct", label: "Alert on price drop %", type: "number", default: 20 },
    { key: "pollEveryMin", label: "Base poll interval (minutes)", type: "number", default: 20 },
    { key: "budgetMin", label: "Watch budget (minutes)", type: "number", default: 1440 },
    WEBHOOK_PARAM,
  ],
  defaultParams: { appPackage: "com.example.travel", dropThresholdPct: 20 },
  capabilities: { ...DEFAULT_CAPABILITIES },
  steps: [
    { key: "open", name: "Open the travel app", kind: "open_app", config: { appParam: "appPackage", readyProbe: "search_ready" }, retry: STANDARD_RETRY },
    {
      key: "session_gate",
      name: "Session gate",
      kind: "condition",
      config: { expr: "session_valid == true", onTrue: "skip_next", onFalse: "continue" },
    },
    { key: "login", name: "Login (once, then cached)", kind: "login", config: { method: "credentials", cacheKey: "{appPackage}:session" }, retry: STANDARD_RETRY, timeoutMs: 300_000, humanize: { jitterMs: [350, 1_400], hesitateChance: 0.2, typoChance: 0.02 } },
    { key: "search", name: "Set up route search", kind: "navigate", description: "Search screen with {route}; {dateWindow} is converted to concrete probe dates by the model on first run.", config: { target: "route_search", routeParam: "route", dateWindowParam: "dateWindow" }, retry: STANDARD_RETRY },
    { key: "baseline", name: "Capture baseline fares", kind: "extract_response", config: { source: "device_probe", probe: "fare_calendar", fields: ["date", "priceEur"], as: "baseline_fares" }, retry: STANDARD_RETRY },
    {
      key: "watch",
      name: "Monitor fare drops",
      kind: "monitor",
      description: "Adaptive fare polling across the window: a dipping price accelerates polling, stable prices back off. Fires when the best fare drops {dropThresholdPct}% below baseline.",
      config: {
        probe: "fare_calendar",
        pollEveryParam: "pollEveryMin",
        pollEveryUnit: "minutes",
        budgetMinParam: "budgetMin",
        minIntervalMs: 120_000,
        maxIntervalMs: 1_800_000,
        check: { kind: "expr", expression: "minPriceEur <= baseline_fares.minPriceEur * (1 - {dropThresholdPct} / 100)", nearMissSignal: "(1 - minPriceEur / baseline_fares.minPriceEur) / {dropThresholdPct} * 100" },
        recordMatches: true,
      },
      retry: PATIENT_RETRY,
      timeoutMs: 86_400_000,
    },
    {
      key: "brief",
      name: "AI deal briefing",
      kind: "ai_generate",
      description: "Model writes the deal brief: drop size, which dates, whether it's genuinely good vs. seasonal noise.",
      config: {
        system: "You are a travel-deal analyst. Given baseline fares, the trigger fare and the date window, reply strict JSON: {verdict: 'good'|'great'|'meh', dropPct, bestDate, briefing, seasonalCaveat: string | null}.",
        contextFields: ["baseline_fares", "monitor.match"],
        jsonMode: true,
      },
      retry: STANDARD_RETRY,
    },
    { key: "prefill", name: "Prefill booking flow", kind: "navigate", config: { target: "booking_prefill", fromStep: "monitor.match" }, retry: STANDARD_RETRY },
    { key: "passengers", name: "Passenger details (humanized)", kind: "type_text", config: { mode: "booking_prefill" }, humanize: { jitterMs: [70, 280], hesitateChance: 0.1, typoChance: 0.02 }, timeoutMs: 600_000 },
    { key: "alarm", name: "Deal alarm", kind: "alarm", description: "Review-first by design: the alarm asks you to confirm — the template never auto-purchases.", config: { label: "DEAL · {route} dropped {dropThresholdPct}% · review booking", delaySec: 0, severity: "high" } },
    { key: "emit", name: "Notify API", kind: "emit_api", config: { payload: "travel_deal", urlParam: "webhookUrl", retries: 3 }, retry: PATIENT_RETRY },
  ],
};

// ─── Export ──────────────────────────────────────────────────────────────────

export const TEMPLATE_DEFS: TemplateDef[] = [
  aiChatResponder,
  emailWatchdog,
  termuxPilot,
  marketSentinel,
  socialPublisher,
  formAutopilot,
  restockSniper,
  healthCoachLoop,
  newsDigest,
  travelDealHunter,
];

export const TEMPLATE_CATEGORIES = Array.from(new Set(TEMPLATE_DEFS.map((t) => t.category)));
