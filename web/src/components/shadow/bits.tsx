"use client";

import { useEffect, useState } from "react";
import { useMotionValue, useSpring } from "framer-motion";
import { cn } from "@/lib/utils";
import type { ConfidenceBand } from "@/lib/types";
import { Shield, ShieldCheck, ShieldAlert, ShieldX, Fingerprint, Radio, FileCode2, Globe, Link2 } from "lucide-react";

// ─── Logo ───────────────────────────────────────────────────────────
export function ShadowLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" fill="none" className={className} aria-hidden>
      <path
        d="M24 3 8 9v13c0 10.5 6.7 18.6 16 23 9.3-4.4 16-12.5 16-23V9L24 3Z"
        stroke="oklch(0.79 0.17 162)"
        strokeWidth="2.4"
        fill="oklch(0.79 0.17 162 / 8%)"
      />
      <path d="M16 24.5l5.5 5.5L32 18.5" stroke="oklch(0.79 0.17 162)" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="24" cy="12.5" r="1.6" fill="oklch(0.79 0.17 162)" />
    </svg>
  );
}

// ─── HTTP method badge ──────────────────────────────────────────────
const METHOD_COLORS: Record<string, string> = {
  GET: "bg-emerald-500/12 text-emerald-400 border-emerald-500/35",
  POST: "bg-amber-500/12 text-amber-400 border-amber-500/35",
  PUT: "bg-violet-500/12 text-violet-400 border-violet-500/35",
  PATCH: "bg-cyan-500/12 text-cyan-400 border-cyan-500/35",
  DELETE: "bg-red-500/12 text-red-400 border-red-500/35",
};

export function MethodBadge({ method, className }: { method: string; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center justify-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-bold tracking-wider min-w-[46px]",
        METHOD_COLORS[method] ?? "bg-zinc-500/12 text-zinc-300 border-zinc-500/35",
        className
      )}
    >
      {method}
    </span>
  );
}

// ─── Confidence ─────────────────────────────────────────────────────
export const BAND_META: Record<ConfidenceBand, { label: string; dot: string; text: string; bar: string; icon: typeof Shield }> = {
  high: { label: "High", dot: "bg-emerald-400", text: "text-emerald-400", bar: "bg-emerald-400", icon: ShieldCheck },
  medium: { label: "Medium", dot: "bg-amber-400", text: "text-amber-400", bar: "bg-amber-400", icon: ShieldAlert },
  low: { label: "Low", dot: "bg-red-400", text: "text-red-400", bar: "bg-red-400", icon: ShieldX },
};

export function BandBadge({ band, className }: { band: ConfidenceBand; className?: string }) {
  const m = BAND_META[band];
  const Icon = m.icon;
  return (
    <span className={cn("inline-flex items-center gap-1 rounded border border-current/30 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider", m.text, className)}>
      <Icon className="h-3 w-3" />
      {m.label}
    </span>
  );
}

export function ConfidenceMeter({ value, band, className }: { value: number; band: ConfidenceBand; className?: string }) {
  const m = BAND_META[band];
  return (
    <div className={cn("flex items-center gap-2", className)} title={`confidence ${value.toFixed(2)}`}>
      <div className="h-1.5 w-20 overflow-hidden rounded-full bg-zinc-700/60">
        <div className={cn("stripes h-full rounded-full transition-all", m.bar)} style={{ width: `${Math.max(4, value * 100)}%` }} />
      </div>
      <span className={cn("font-mono text-xs font-semibold", m.text)}>{value.toFixed(2)}</span>
    </div>
  );
}

// ─── Risk tags ──────────────────────────────────────────────────────
const RISK_COLORS: Record<string, string> = {
  login: "text-amber-400 border-amber-500/40 bg-amber-500/8",
  payment: "text-red-400 border-red-500/40 bg-red-500/8",
  "2fa": "text-amber-400 border-amber-500/40 bg-amber-500/8",
  device_binding: "text-violet-400 border-violet-500/40 bg-violet-500/8",
  pii: "text-violet-400 border-violet-500/40 bg-violet-500/8",
  upload: "text-emerald-400 border-emerald-500/40 bg-emerald-500/8",
  deeplink: "text-cyan-400 border-cyan-500/40 bg-cyan-500/8",
};

export function RiskTag({ tag, className }: { tag: string; className?: string }) {
  return (
    <span className={cn("inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-medium", RISK_COLORS[tag] ?? "text-zinc-300 border-zinc-500/40 bg-zinc-500/8", className)}>
      <Fingerprint className="mr-1 h-2.5 w-2.5" />
      {tag}
    </span>
  );
}

// ─── Source chips ───────────────────────────────────────────────────
const SOURCE_ICONS: Record<string, typeof FileCode2> = {
  retrofit: FileCode2,
  okhttp: Radio,
  webview: Globe,
  jsasset: FileCode2,
  deeplink: Link2,
  dynamic: Radio,
};

export function SourceChip({ source, className }: { source: string; className?: string }) {
  const Icon = SOURCE_ICONS[source] ?? FileCode2;
  const isDynamic = source === "dynamic";
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] border",
        isDynamic ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-400" : "border-zinc-600/50 bg-zinc-800/60 text-zinc-300",
        className
      )}
      title={isDynamic ? "Frida dynamic trace (L3)" : "Static parser evidence (L2)"}
    >
      <Icon className="h-2.5 w-2.5" />
      {source}
    </span>
  );
}

// ─── Status badge for review state ──────────────────────────────────
export function StatusBadge({ status }: { status: string }) {
  if (status === "approved")
    return <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-400">● approved</span>;
  if (status === "rejected")
    return <span className="inline-flex items-center gap-1 rounded-full border border-red-500/40 bg-red-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-red-400">● rejected</span>;
  return <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-400">● pending</span>;
}

// ─── Code block ─────────────────────────────────────────────────────
export function CodeBlock({ code, className, maxHeight = "18rem", label }: { code: string; className?: string; maxHeight?: string; label?: string }) {
  return (
    <div className={cn("overflow-hidden rounded-md border border-zinc-800 bg-black/50", className)}>
      {label && (
        <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-900/80 px-3 py-1.5">
          <span className="font-mono text-[10px] uppercase tracking-widest text-zinc-500">{label}</span>
        </div>
      )}
      <pre className="shadow-scroll overflow-auto p-3 font-mono text-[11px] leading-relaxed text-emerald-200/90" style={{ maxHeight }}>
        <code>{code}</code>
      </pre>
    </div>
  );
}

// ─── JSON viewer ────────────────────────────────────────────────────
export function JsonBlock({ data, className, maxHeight = "20rem", label }: { data: unknown; className?: string; maxHeight?: string; label?: string }) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return (
    <div className={cn("overflow-hidden rounded-md border border-zinc-800 bg-black/50", className)}>
      {label && (
        <div className="border-b border-zinc-800 bg-zinc-900/80 px-3 py-1.5 font-mono text-[10px] uppercase tracking-widest text-zinc-500">{label}</div>
      )}
      <pre className="shadow-scroll overflow-auto p-3 font-mono text-[11px] leading-relaxed" style={{ maxHeight }}>
        <code className="text-emerald-200/90">{text}</code>
      </pre>
    </div>
  );
}

// ─── Animated counter (spring-driven, used by stat cards) ──────────
export function AnimatedNumber({ value, decimals = 0, className }: { value: number; decimals?: number; className?: string }) {
  const mv = useMotionValue(0);
  const spring = useSpring(mv, { stiffness: 90, damping: 22, mass: 0.6 });
  const [display, setDisplay] = useState((0).toFixed(decimals));

  useEffect(() => {
    mv.set(value);
  }, [value, mv]);

  useEffect(() => {
    const unsub = spring.on("change", (v) => setDisplay(v.toFixed(decimals)));
    return unsub;
  }, [spring, decimals]);

  return (
    <span className={cn("tabular-nums", className)}>{display}</span>
  );
}

// ─── Stat card ──────────────────────────────────────────────────────
export function StatCard({
  label,
  value,
  sub,
  icon: Icon,
  accent = "emerald",
  className,
}: {
  label: string;
  value: React.ReactNode;
  sub?: string;
  icon: React.ComponentType<{ className?: string }>;
  accent?: "emerald" | "amber" | "red" | "violet" | "cyan";
  className?: string;
}) {
  const accents: Record<string, string> = {
    emerald: "text-emerald-400 bg-emerald-500/10 border-emerald-500/25",
    amber: "text-amber-400 bg-amber-500/10 border-amber-500/25",
    red: "text-red-400 bg-red-500/10 border-red-500/25",
    violet: "text-violet-400 bg-violet-500/10 border-violet-500/25",
    cyan: "text-cyan-400 bg-cyan-500/10 border-cyan-500/25",
  };
  return (
    <div className={cn("rounded-lg border bg-card/60 p-4 backdrop-blur transition-colors hover:border-primary/30", className)}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate font-mono text-[10px] uppercase tracking-widest text-muted-foreground">{label}</div>
          <div className="mt-1.5 text-2xl font-bold tabular-nums">
            {typeof value === "number" ? (
              <AnimatedNumber value={value} />
            ) : typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value) ? (
              <AnimatedNumber value={parseFloat(value)} decimals={value.includes(".") ? 2 : 0} />
            ) : (
              value
            )}
          </div>
          {sub && <div className="mt-0.5 truncate text-xs text-muted-foreground">{sub}</div>}
        </div>
        <div className={cn("rounded-md border p-2", accents[accent])}>
          <Icon className="h-4 w-4" />
        </div>
      </div>
    </div>
  );
}

// ─── Helpers ────────────────────────────────────────────────────────
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function timeAgo(iso: string | null): string {
  if (!iso) return "—";
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

export function StatusDot({ code }: { code: number }) {
  const color = code < 300 ? "text-emerald-400" : code < 400 ? "text-amber-400" : code < 500 ? "text-orange-400" : "text-red-400";
  return <span className={cn("font-mono font-semibold", color)}>{code}</span>;
}

// ─── Dashboard loading skeletons (shimmer) ─────────────────────────
export function DashboardSkeleton() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Loading dashboard">
      <div className="skeleton h-40 rounded-xl md:h-44" />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="skeleton h-[104px] rounded-lg" style={{ animationDelay: `${i * 90}ms` }} />
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="skeleton h-64 rounded-lg" style={{ animationDelay: `${i * 120}ms` }} />
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="skeleton h-56 rounded-lg" style={{ animationDelay: `${i * 120}ms` }} />
        ))}
      </div>
    </div>
  );
}
