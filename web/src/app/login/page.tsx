"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Copy,
  KeyRound,
  Loader2,
  Lock,
  QrCode,
  ShieldCheck,
  Smartphone,
} from "lucide-react";
import { ShadowLogo } from "@/components/shadow/bits";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  AuthClientError,
  authClient,
  type AuthStatus,
  type SetupBeginResult,
} from "@/lib/auth/client";

type Mode = "login" | "setup";

function nextPath(): string {
  if (typeof window === "undefined") return "/";
  const value = new URLSearchParams(window.location.search).get("next");
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) {
    return "/";
  }
  try {
    const url = new URL(value, window.location.origin);
    if (url.origin !== window.location.origin) return "/";
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return "/";
  }
}

function formatCountdown(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export default function LoginPage() {
  const router = useRouter();
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [checking, setChecking] = useState(true);
  const [mode, setMode] = useState<Mode>("login");
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [retryUntil, setRetryUntil] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const [setupToken, setSetupToken] = useState("");
  const [setupPassword, setSetupPassword] = useState("");
  const [setupConfirm, setSetupConfirm] = useState("");
  const [setupResult, setSetupResult] = useState<SetupBeginResult | null>(null);
  const [setupCode, setSetupCode] = useState("");
  const [copied, setCopied] = useState(false);

  const retryAfter = retryUntil ? Math.max(0, Math.ceil((retryUntil - now) / 1000)) : 0;
  const countdown = useMemo(
    () => (retryAfter > 0 ? formatCountdown(retryAfter) : null),
    [retryAfter],
  );

  useEffect(() => {
    if (!retryUntil) return;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [retryUntil]);

  useEffect(() => {
    let cancelled = false;
    async function bootstrap() {
      try {
        const session = await authClient.session();
        if (session.authenticated) {
          window.location.replace(nextPath());
          return;
        }
      } catch {
        // Session probe is best-effort; the status call below reports backend errors.
      }
      try {
        const nextStatus = await authClient.status();
        if (cancelled) return;
        setStatus(nextStatus);
        setUsername(nextStatus.username || "admin");
        if (nextStatus.setup_required) setMode("setup");
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Unable to reach the gateway.");
      } finally {
        if (!cancelled) setChecking(false);
      }
    }
    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleLogin = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      setError(null);
      if (!username.trim() || !password || totpCode.trim().length !== 6) {
        setError("Enter your username, password, and the 6-digit Google Authenticator code.");
        return;
      }
      setSubmitting(true);
      try {
        await authClient.login(username.trim(), password, totpCode.trim());
        window.location.replace(nextPath());
      } catch (err) {
        if (err instanceof AuthClientError) {
          setError(err.message);
          if (err.status === 429 && err.retryAfter) {
            setRetryUntil(Date.now() + err.retryAfter * 1000);
            setNow(Date.now());
          }
        } else {
          setError(err instanceof Error ? err.message : "Sign-in failed.");
        }
        setTotpCode("");
      } finally {
        setSubmitting(false);
      }
    },
    [password, totpCode, username],
  );

  const handleSetupBegin = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      setError(null);
      if (!setupToken.trim()) {
        setError("Enter the setup token from the gateway host.");
        return;
      }
      setSubmitting(true);
      try {
        const result = await authClient.setupBegin(setupToken.trim());
        setSetupResult(result);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not start setup.");
      } finally {
        setSubmitting(false);
      }
    },
    [setupToken],
  );

  const handleSetupComplete = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      setError(null);
      if (!setupResult) return;
      if (setupPassword.length < 12) {
        setError("Password must be at least 12 characters long.");
        return;
      }
      if (setupPassword !== setupConfirm) {
        setError("Passwords do not match.");
        return;
      }
      if (setupCode.trim().length !== 6) {
        setError("Enter the 6-digit code from Google Authenticator.");
        return;
      }
      setSubmitting(true);
      try {
        await authClient.setupComplete(setupResult.setup_id, setupPassword, setupCode.trim());
        window.location.replace(nextPath());
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not complete setup.");
        setSetupCode("");
      } finally {
        setSubmitting(false);
      }
    },
    [setupCode, setupConfirm, setupPassword, setupResult],
  );

  const copySecret = useCallback(async () => {
    if (!setupResult) return;
    try {
      await navigator.clipboard.writeText(setupResult.secret);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }, [setupResult]);

  if (checking) {
    return (
      <div className="grid-bg flex min-h-dvh items-center justify-center bg-background text-sm text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin text-emerald-400" />
        Checking login state…
      </div>
    );
  }

  return (
    <div className="grid-bg flex min-h-dvh bg-background">
      <div className="relative hidden flex-col items-center justify-center overflow-hidden border-r border-emerald-500/15 bg-gradient-to-br from-emerald-950/60 via-background to-black p-12 text-center lg:flex lg:w-1/3">
        <div className="relative flex items-center justify-center">
          <div className="absolute size-80 rounded-full border border-emerald-500/10" />
          <div className="absolute size-60 rounded-full border border-emerald-500/15" />
          <div className="absolute size-40 rounded-full border border-emerald-500/20" />
          <ShadowLogo className="relative h-36 w-36" />
        </div>
        <div className="mt-10 space-y-3">
          <p className="font-mono text-[10px] uppercase tracking-[0.35em] text-emerald-400">
            Admin access only
          </p>
          <h1 className="text-2xl font-bold tracking-tight text-zinc-100">
            Shadow <span className="text-emerald-400">APK</span> Gateway
          </h1>
          <p className="mx-auto max-w-xs text-sm leading-relaxed text-muted-foreground">
            Turn Android APKs into executable, documented APIs. Sign in with your password and
            Google Authenticator to reach the console.
          </p>
        </div>
        <div className="mt-10 flex items-center gap-2 rounded-full border border-emerald-500/25 bg-emerald-500/5 px-3 py-1.5 font-mono text-[10px] text-emerald-300">
          <ShieldCheck className="h-3.5 w-3.5" /> Password + TOTP 2FA enforced
        </div>
      </div>

      <div className="flex w-full items-center justify-center p-6 lg:w-2/3 lg:p-12">
        <div className="w-full max-w-md space-y-8">
          <div className="space-y-3 text-center lg:text-left">
            <div className="flex items-center justify-center gap-2 lg:justify-start">
              <ShadowLogo className="h-8 w-8 lg:hidden" />
              <span className="font-mono text-[10px] uppercase tracking-[0.3em] text-emerald-400">
                {mode === "setup" ? "First-run setup" : "Secure sign in"}
              </span>
            </div>
            <h2 className="text-2xl font-semibold tracking-tight">
              {mode === "setup" ? "Initialize the admin account" : "Sign in"}
            </h2>
            <p className="text-sm text-muted-foreground">
              {mode === "setup"
                ? "Enroll Google Authenticator and set the admin password. This happens once."
                : "Enter your admin credentials and the current Google Authenticator code."}
            </p>
          </div>

          {status && !status.auth_required && mode === "login" && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-amber-300">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                Authentication is currently disabled on this gateway. You can open the console
                directly, or enable <code className="font-mono">GATEWAY_AUTH_REQUIRED=true</code>.
              </span>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/5 p-3 text-sm text-rose-300"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                {error}
                {countdown && (
                  <span className="mt-1 block font-mono text-xs text-rose-400">
                    Try again in {countdown}
                  </span>
                )}
              </span>
            </div>
          )}

          {mode === "login" ? (
            <form onSubmit={handleLogin} className="space-y-5">
              <div className="space-y-1.5">
                <Label htmlFor="username">Username</Label>
                <Input
                  id="username"
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  autoComplete="username"
                  placeholder="admin"
                  disabled={submitting}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="password">Password</Label>
                <div className="relative">
                  <Lock className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
                  <Input
                    id="password"
                    type="password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    autoComplete="current-password"
                    placeholder="Enter your password"
                    className="pl-9"
                    autoFocus
                    disabled={submitting}
                  />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="totp" className="flex items-center gap-1.5">
                  <Smartphone className="h-3.5 w-3.5 text-emerald-400" />
                  Google Authenticator code
                </Label>
                <Input
                  id="totp"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={6}
                  value={totpCode}
                  onChange={(event) => setTotpCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                  autoComplete="one-time-code"
                  placeholder="6-digit code"
                  className="font-mono text-lg tracking-[0.4em]"
                  disabled={submitting}
                />
                <p className="text-[11px] text-muted-foreground">
                  Open Google Authenticator and enter the current 6-digit code for{" "}
                  <span className="font-mono text-zinc-300">{status?.issuer || "Shadow APK Gateway"}</span>.
                </p>
              </div>
              <Button
                type="submit"
                className="w-full bg-emerald-500 text-black hover:bg-emerald-400"
                disabled={submitting || retryAfter > 0}
              >
                {submitting ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Signing in…
                  </>
                ) : (
                  <>
                    Sign in <ArrowRight className="ml-2 h-4 w-4" />
                  </>
                )}
              </Button>
            </form>
          ) : !setupResult ? (
            <form onSubmit={handleSetupBegin} className="space-y-5">
              <div className="space-y-1.5">
                <Label htmlFor="setup-token">Setup token</Label>
                <div className="relative">
                  <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
                  <Input
                    id="setup-token"
                    type="password"
                    value={setupToken}
                    onChange={(event) => setSetupToken(event.target.value)}
                    placeholder="From GATEWAY_SETUP_TOKEN or data/setup_token.txt"
                    className="pl-9"
                    autoFocus
                    disabled={submitting}
                  />
                </div>
                <p className="text-[11px] text-muted-foreground">
                  The setup token is generated on the gateway host at{" "}
                  <code className="font-mono text-zinc-300">data/setup_token.txt</code> or supplied via{" "}
                  <code className="font-mono text-zinc-300">GATEWAY_SETUP_TOKEN</code>.
                </p>
              </div>
              <Button
                type="submit"
                className="w-full bg-emerald-500 text-black hover:bg-emerald-400"
                disabled={submitting}
              >
                {submitting ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Preparing enrollment…
                  </>
                ) : (
                  <>
                    Continue <ArrowRight className="ml-2 h-4 w-4" />
                  </>
                )}
              </Button>
              {status?.initialized && (
                <button
                  type="button"
                  onClick={() => {
                    setMode("login");
                    setError(null);
                  }}
                  className="w-full text-center text-xs text-muted-foreground underline-offset-4 hover:text-zinc-200 hover:underline"
                >
                  Already initialized? Return to sign in
                </button>
              )}
            </form>
          ) : (
            <form onSubmit={handleSetupComplete} className="space-y-5">
              <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-4">
                <div className="flex items-center gap-2 text-sm font-medium text-emerald-300">
                  <QrCode className="h-4 w-4" /> Scan with Google Authenticator
                </div>
                <div className="mt-3 flex flex-col items-center gap-3 sm:flex-row sm:items-start">
                  {setupResult.qr_code_data_url ? (
                    <img
                      src={setupResult.qr_code_data_url}
                      alt="Google Authenticator QR code"
                      className="h-40 w-40 rounded-lg border border-emerald-500/20 bg-white p-2"
                    />
                  ) : (
                    <div className="flex h-40 w-40 items-center justify-center rounded-lg border border-dashed border-emerald-500/30 text-center text-[10px] text-muted-foreground">
                      QR unavailable — enter the secret manually
                    </div>
                  )}
                  <div className="min-w-0 flex-1 space-y-2">
                    <p className="text-xs text-muted-foreground">
                      Account: <span className="font-mono text-zinc-200">{setupResult.account}</span>
                      <br />
                      Issuer: <span className="font-mono text-zinc-200">{setupResult.issuer}</span>
                    </p>
                    <div className="flex items-center gap-2">
                      <code className="min-w-0 flex-1 truncate rounded-md border border-zinc-800 bg-black/40 px-2 py-1.5 font-mono text-[11px] text-emerald-300">
                        {setupResult.secret}
                      </code>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={copySecret}
                        className="shrink-0 border-zinc-700"
                      >
                        {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="setup-password">New admin password</Label>
                <Input
                  id="setup-password"
                  type="password"
                  value={setupPassword}
                  onChange={(event) => setSetupPassword(event.target.value)}
                  autoComplete="new-password"
                  placeholder="At least 12 characters"
                  disabled={submitting}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="setup-confirm">Confirm password</Label>
                <Input
                  id="setup-confirm"
                  type="password"
                  value={setupConfirm}
                  onChange={(event) => setSetupConfirm(event.target.value)}
                  autoComplete="new-password"
                  placeholder="Repeat the password"
                  disabled={submitting}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="setup-code">Google Authenticator code</Label>
                <Input
                  id="setup-code"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={6}
                  value={setupCode}
                  onChange={(event) => setSetupCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                  autoComplete="one-time-code"
                  placeholder="6-digit code"
                  className="font-mono text-lg tracking-[0.4em]"
                  disabled={submitting}
                />
              </div>
              <Button
                type="submit"
                className="w-full bg-emerald-500 text-black hover:bg-emerald-400"
                disabled={submitting}
              >
                {submitting ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Creating admin account…
                  </>
                ) : (
                  <>
                    Enable 2FA and sign in <ArrowRight className="ml-2 h-4 w-4" />
                  </>
                )}
              </Button>
            </form>
          )}

          <div className="flex items-center justify-between border-t border-zinc-800/80 pt-4 font-mono text-[10px] text-zinc-600">
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="h-3 w-3 text-emerald-500" /> shadow-apk-gateway
            </span>
            <button
              type="button"
              onClick={() => router.push("/")}
              className="underline-offset-4 hover:text-zinc-300 hover:underline"
            >
              Console
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
