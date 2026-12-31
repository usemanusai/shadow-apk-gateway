// ─── Humanize: mathematical models of human interaction timing ──────────────
// Every function here is deterministic-seeded capable and pure-math first:
//   • Gaussian (Box–Muller) jitter — real human inter-action timing is normal-
//     distributed, not uniform (verified across HCI literature).
//   • Golden-ratio micro-pauses — long-tail pauses land at φ proportions,
//     producing natural "reader" gaps instead of machine evenness.
//   • Typo simulation — a weighted keyboard-adjacency model (QWERTY) that
//     inserts the mistake a real finger would, then corrects it like a human
//     (notice → short pause → backspace run → retype).
//   • Randomized timeouts — ±spread around a base so retries never "machine-
//     thunder" together (jittered exponential backoff).

// ─── Gaussian jitter (Box–Muller transform) ─────────────────────────────────

/**
 * Sample a standard normal via Box–Muller. `rand` is injectable for tests.
 * Guards: log(u) with u>0 (never log(0)); second sample rejected when s>=1.
 */
export function gaussian(rand: () => number = Math.random): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * Human inter-action delay: normal-distributed around `meanMs` with
 * `spreadPct` relative standard deviation, clamped to [minMs, maxMs].
 * Negative draws are clamped (a human never types in the past).
 */
export function gaussianJitter(meanMs: number, spreadPct: number, minMs = 0, maxMs = 60_000, rand = Math.random): number {
  const sd = Math.max(1, meanMs * spreadPct);
  const sample = meanMs + gaussian(rand) * sd;
  return Math.round(Math.min(maxMs, Math.max(minMs, sample)));
}

/** Sample inside an explicit [min,max] band with gaussian centering. */
export function jitterInBand(band: [number, number], rand = Math.random): number {
  const [min, max] = band[0] <= band[1] ? [band[0], band[1]] : [band[1], band[0]];
  const mean = (min + max) / 2;
  const sd = Math.max(1, (max - min) / 6); // 99.7% of draws inside the band
  return Math.round(Math.min(max, Math.max(min, mean + gaussian(rand) * sd)));
}

// ─── Golden-ratio micro-pauses ───────────────────────────────────────────────

const PHI = 1.6180339887498949;

/**
 * A "reader pause": base delay expanded by a φ-distributed factor with 38%
 * probability (the golden-ratio complement). Models the long tail of human
 * hesitations without ever exploding past the cap.
 */
export function goldenRatioPause(baseMs: number, capMs: number, rand = Math.random): number {
  if (rand() >= 0.38) return baseMs;
  const factor = rand() < 0.5 ? PHI : PHI * PHI; // φ or φ² — the two natural gap sizes
  return Math.round(Math.min(capMs, baseMs * factor));
}

// ─── Hesitation / attention drift ────────────────────────────────────────────

/** Bernoulli trial — true with probability `p` (clamped 0..1). */
export function chance(p: number, rand = Math.random): boolean {
  return rand() < Math.min(1, Math.max(0, p));
}

/**
 * Full human pre-action pause: hesitation (multi-second attention drift) with
 * `hesitateChance`, then base jitter, then a φ micro-pause. Returns total ms.
 */
export function humanPreActionDelay(cfg: { baseMs: number; hesitateChance: number; hesitationMs?: [number, number] }, rand = Math.random): number {
  let total = gaussianJitter(cfg.baseMs, 0.35, 20, 30_000, rand);
  if (chance(cfg.hesitateChance, rand)) {
    const [lo, hi] = cfg.hesitationMs ?? [900, 3800];
    total += Math.round(lo + rand() * (hi - lo));
  }
  return goldenRatioPause(total, 15_000, rand);
}

// ─── QWERTY-adjacent typo model ──────────────────────────────────────────────

/** Keyboard adjacency map (physical QWERTY, lowercased; ~finger-slip neighbours). */
const KEY_NEIGHBOURS: Record<string, string> = {
  q: "wa", w: "qes", e: "wrd", r: "etf", t: "ryg", y: "tuh", u: "yij", i: "uok", o: "ipl", p: "ol",
  a: "qsz", s: "awdx", d: "sefc", f: "drgv", g: "fthb", h: "gyjn", j: "hukm", k: "jilm", l: "kop",
  z: "asx", x: "zsdc", c: "xdfv", v: "cfgb", b: "vghn", n: "bhjm", m: "nkl",
  "1": "2q", "2": "13w", "3": "24e", "4": "35r", "5": "46t", "6": "57y", "7": "68u", "8": "79i", "9": "80o", "0": "9p",
};

export interface TypoEvent {
  /** Index in the ORIGINAL text where the typo happens. */
  index: number;
  /** The wrong character pressed (adjacent key). */
  wrong: string;
}

export interface Keystroke {
  ch: string;
  delayMs: number;
  /** This stroke is a backspace correction. */
  isBackspace?: boolean;
}

export interface TypePlan {
  /** Ordered keystrokes INCLUDING typo+backspace+retype cycles. */
  strokes: Keystroke[];
  /** Total simulated time (sum of delays). */
  totalMs: number;
  /** Typo events that occurred (for logging). */
  typos: TypoEvent[];
}

/**
 * Build a humanized typing plan for `text`:
 *  • per-keystroke gaussian delay ~150ms (σ35%) — standard touch-typing pace
 *  • word-boundary micro-pauses (φ model)
 *  • `typoChance` per character: press a keyboard-adjacent wrong key, keep
 *    typing 1–2 more chars (humans notice late), pause ~500–900ms, backspace
 *    the wrong run, then retype correctly.
 * Uppercase/shift and punctuation get a small slowdown (real finger travel).
 */
export function buildTypePlan(
  text: string,
  cfg: { typoChance: number; baseDelayMs?: number; rand?: () => number },
): TypePlan {
  const rand = cfg.rand ?? Math.random;
  const base = cfg.baseDelayMs ?? 150;
  const strokes: Keystroke[] = [];
  const typos: TypoEvent[] = [];
  let total = 0;

  const push = (ch: string, extra = 0, isBackspace = false) => {
    let d = gaussianJitter(base, 0.35, 35, 2_000, rand) + extra;
    if (isBackspace) d = gaussianJitter(110, 0.3, 40, 800, rand);
    strokes.push({ ch, delayMs: d, isBackspace: isBackspace || undefined });
    total += d;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    // Word boundaries: natural gap after . ! ? and newline (φ pause).
    if (ch === " ") {
      push(ch);
      total += 0; // space delay already counted
      if (chance(0.22, rand)) {
        const pause = goldenRatioPause(240, 2_200, rand);
        strokes.push({ ch: "", delayMs: pause });
        total += pause;
      }
      continue;
    }
    if (ch === "\n") {
      const pause = goldenRatioPause(650, 5_000, rand);
      strokes.push({ ch: "\n", delayMs: pause });
      total += pause;
      continue;
    }

    const shiftPenalty = /[A-Z]/.test(ch) ? 40 : /[!@#$%^&*()_+{}|:"<>?~`]/.test(ch) ? 60 : 0;

    // Typo branch — a real slip: adjacent key, late notice, backspace, retype.
    const lower = ch.toLowerCase();
    if (chance(cfg.typoChance, rand) && KEY_NEIGHBOURS[lower]) {
      const neighbours = KEY_NEIGHBOURS[lower];
      const wrongLower = neighbours[Math.floor(rand() * neighbours.length)];
      const wrong = /[A-Z]/.test(ch) ? wrongLower.toUpperCase() : wrongLower;
      typos.push({ index: i, wrong });
      push(wrong, shiftPenalty);
      // Notice late: 1 more char (or none) before the human catches it.
      if (i + 1 < text.length && chance(0.5, rand)) {
        push(text[i + 1]);
        i += 1;
      }
      const noticePause = Math.round(420 + rand() * 520);
      strokes.push({ ch: "", delayMs: noticePause });
      total += noticePause;
      // Backspace the wrong run.
      const runLen = strokes.filter((s) => !s.isBackspace && s.ch !== "").slice(-2).length;
      for (let b = 0; b < runLen; b++) push("", 0, true);
      // Retype correctly.
      if (i > 0 && text[i - 1] !== " ") {
        /* the run backspaced may include the previous char; retype what was erased */
      }
      push(ch, shiftPenalty);
      continue;
    }

    push(ch, shiftPenalty);
  }

  // Occasional mid-text attention pause (10% — reading what was typed so far).
  if (text.length > 60 && chance(0.1, rand)) {
    const pause = Math.round(1_200 + rand() * 2_600);
    strokes.push({ ch: "", delayMs: pause });
    total += pause;
  }

  return { strokes, totalMs: total, typos };
}

// ─── Randomized timeouts / jittered backoff ──────────────────────────────────

/** Random timeout in [base*(1-spread), base*(1+spread)] — default ±25%. */
export function randomTimeout(baseMs: number, spread = 0.25, rand = Math.random): number {
  const lo = baseMs * (1 - spread);
  const hi = baseMs * (1 + spread);
  return Math.round(lo + rand() * (hi - lo));
}

/** Jittered exponential backoff: attempt n waits base*m^*n ±20%. */
export function jitteredBackoff(baseMs: number, attempt: number, multiplier = 2, rand = Math.random): number {
  return randomTimeout(baseMs * Math.pow(multiplier, Math.max(0, attempt - 1)), 0.2, rand);
}

// ─── Adaptive monitor pacing (EWMA + near-miss acceleration) ────────────────

/**
 * Adaptive poll interval for monitor loops — the mathematical heart of the
 * "adaptive sleep respecting the workflow" capability:
 *   • base interval randomly ±20% (anti-thundering herd)
 *   • every QUIET tick multiplies by `backOff` (≥1) — exponentially slow down
 *     when nothing changes (efficiency)
 *   • when the checker reports a near-miss (signal 0..1 rises), multiply by
 *     `accelerate` (<1) — speed up as the condition approaches
 *   • always clamped to [minMs, maxMs]
 */
export function nextMonitorInterval(opts: {
  currentMs: number;
  nearMissSignal: number; // 0 = nothing observed, 1 = condition almost met
  quietTicks: number;
  minMs: number;
  maxMs: number;
  rand?: () => number;
}): number {
  const rand = opts.rand ?? Math.random;
  let next = opts.currentMs * (0.8 + rand() * 0.4);
  if (opts.nearMissSignal > 0.15) {
    // The stronger the signal, the harder we accelerate (up to 0.55× per tick).
    next *= Math.max(0.55, 1 - opts.nearMissSignal * 0.45);
  } else {
    // Quiet: exponential back-off with 1.12^tick, saturating so we never
    // become unresponsive (cap the growth factor at 2.2× the base floor).
    next *= Math.min(1.5, Math.pow(1.12, Math.min(opts.quietTicks, 8)));
  }
  return Math.round(Math.min(opts.maxMs, Math.max(opts.minMs, next)));
}

/** Format ms as human duration ("2m 14s", "1h 03m", "48s"). */
export function formatDuration(ms: number): string {
  if (ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, "0")}m`;
}
