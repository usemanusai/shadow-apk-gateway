/**
 * Shadow APK Gateway — confidence signal scoring (official table).
 *
 *   dynamic trace           +0.40
 *   static finding          +0.25
 *   URL templates agree     +0.15   (requires dynamic + static)
 *   HTTP 2xx seen           +0.10   (requires dynamic)
 *   static-only concat      -0.15   (static only, concatenated URL)
 *   native in call stack    -0.20
 *   opaque hash in URL      -0.10
 *
 * Final score is clamped to [0, 1] and rounded to 2 decimals.
 *
 * Two entry points:
 *  - computeSignals(): forward evaluation from known flags (pipeline / seed).
 *  - deriveInput():    reverse-solves the unknown boolean flags for a stored
 *                      action from its final score. The penalty subset sums
 *                      {0, .10, .15, .20, .25, .30, .35, .45} are all unique,
 *                      so (agree, concat, native, hash) is uniquely determined
 *                      once dynamic/static/2xx are observed from evidence.
 */

export interface SignalInput {
  hasDynamic: boolean;
  hasStatic: boolean;
  agree: boolean;
  http2xx: boolean;
  concat: boolean;
  native: boolean;
  hash: boolean;
}

export interface SignalContribution {
  key: "dynamic" | "static" | "agree" | "http2xx" | "concat" | "native" | "hash";
  label: string;
  weight: number; // weight applied when hit (signed)
  hit: boolean;
  applied: number; // signed value actually applied (0 when missed)
  why: string; // one-line human explanation
}

export const SIGNAL_WEIGHTS = {
  dynamic: 0.4,
  static: 0.25,
  agree: 0.15,
  http2xx: 0.1,
  concat: -0.15,
  native: -0.2,
  hash: -0.1,
} as const;

const RULES: { key: SignalContribution["key"]; label: string; weight: number; why: string }[] = [
  { key: "dynamic", label: "Dynamic trace", weight: SIGNAL_WEIGHTS.dynamic, why: "Frida hook captured live traffic for this endpoint" },
  { key: "static", label: "Static finding", weight: SIGNAL_WEIGHTS.static, why: "Bytecode parser matched a client call site" },
  { key: "agree", label: "URL templates agree", weight: SIGNAL_WEIGHTS.agree, why: "Normalized dynamic URL matches the static template" },
  { key: "http2xx", label: "HTTP 2xx seen", weight: SIGNAL_WEIGHTS.http2xx, why: "Captured trace completed with a 2xx response" },
  { key: "concat", label: "Static-only concat", weight: SIGNAL_WEIGHTS.concat, why: "URL was string-concatenated and never observed live" },
  { key: "native", label: "Native in call stack", weight: SIGNAL_WEIGHTS.native, why: "Request path goes through native/JNI code" },
  { key: "hash", label: "Opaque hash in URL", weight: SIGNAL_WEIGHTS.hash, why: "Endpoint contains an opaque hash segment" },
];

export function computeSignals(input: SignalInput): SignalContribution[] {
  return RULES.map((r) => {
    let hit = false;
    switch (r.key) {
      case "dynamic": hit = input.hasDynamic; break;
      case "static": hit = input.hasStatic; break;
      case "agree": hit = input.hasDynamic && input.hasStatic && input.agree; break;
      case "http2xx": hit = input.hasDynamic && input.http2xx; break;
      case "concat": hit = !input.hasDynamic && input.concat; break;
      case "native": hit = input.native; break;
      case "hash": hit = input.hash; break;
    }
    return { ...r, hit, applied: hit ? r.weight : 0 };
  });
}

export function computeConfidence(input: SignalInput): number {
  const total = computeSignals(input).reduce((s, x) => s + x.applied, 0);
  return Math.max(0, Math.min(1, Math.round(total * 100) / 100));
}

/** Sum of penalty weights currently applied (positive number). */
function penaltyTotal(signals: SignalContribution[]): number {
  return signals.filter((s) => s.hit && s.weight < 0).reduce((s, x) => s + -x.weight, 0);
}

/**
 * Reverse-solve the unknowable flags for a stored action.
 * `confidence` is the stored final score; dyn/static/2xx come from evidence.
 * Penalty applicability is respected (concat can only fire without dynamic
 * evidence), and a candidate is only returned when it reproduces the stored
 * score exactly. Falls back to the observed-evidence baseline otherwise.
 */
export function deriveInput(confidence: number, hasDynamic: boolean, hasStatic: boolean, http2xx: boolean): { input: SignalInput; signals: SignalContribution[]; exact: boolean } {
  const stored = Math.round(confidence * 100) / 100;

  // Penalty subsets that are actually applicable, with their total weights.
  const applicable: { set: "none" | "hash" | "concat" | "native" | "concat+hash" | "native+hash" | "concat+native" | "all"; total: number }[] = hasDynamic
    ? [
        { set: "none", total: 0 },
        { set: "hash", total: 0.1 },
        { set: "native", total: 0.2 },
        { set: "native+hash", total: 0.3 },
      ]
    : [
        { set: "none", total: 0 },
        { set: "hash", total: 0.1 },
        { set: "concat", total: 0.15 },
        { set: "native", total: 0.2 },
        { set: "concat+hash", total: 0.25 },
        { set: "native+hash", total: 0.3 },
        { set: "concat+native", total: 0.35 },
        { set: "all", total: 0.45 },
      ];

  let fallback: { input: SignalInput; signals: SignalContribution[]; exact: boolean } | null = null;

  for (const agree of hasDynamic && hasStatic ? [true, false] : [false]) {
    const gross = computeSignals({ hasDynamic, hasStatic, agree, http2xx, concat: false, native: false, hash: false })
      .reduce((s, x) => s + Math.max(0, x.applied), 0);
    const deficit = Math.round((gross - stored) * 100) / 100; // expected total penalty (positive)
    if (deficit < -0.005) continue; // impossible: bonuses alone exceed the stored score
    if (deficit > 0.45 + 0.005) continue; // stored value was clamped below 0
    const matches = applicable.filter((a) => Math.abs(a.total - deficit) < 0.005);
    if (matches.length !== 1) continue; // ambiguous or unsolvable — try other agree
    const set = matches[0].set;
    const input: SignalInput = {
      hasDynamic,
      hasStatic,
      agree,
      http2xx,
      concat: set.includes("concat"),
      native: set.includes("native"),
      hash: set.includes("hash"),
    };
    const signals = computeSignals(input);
    if (Math.abs(computeConfidence(input) - stored) < 0.005) {
      return { input, signals, exact: true };
    }
    fallback ??= { input, signals, exact: false };
  }

  if (fallback) return fallback;

  // Fallback: trust dyn/static/2xx, assume agreement + no penalties, accept mismatch.
  const input: SignalInput = { hasDynamic, hasStatic, agree: hasDynamic && hasStatic, http2xx, concat: false, native: false, hash: false };
  return { input, signals: computeSignals(input), exact: false };
}

/** Penalty total actually applied — used by the UI to annotate the waterfall. */
export function appliedPenalty(signals: SignalContribution[]): number {
  return penaltyTotal(signals);
}
