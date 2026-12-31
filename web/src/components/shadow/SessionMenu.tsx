"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Check,
  Copy,
  KeyRound,
  Loader2,
  LogOut,
  QrCode,
  RefreshCw,
  ShieldCheck,
  UserRound,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  AuthClientError,
  authClient,
  type AuthSession,
  type AuthStatus,
  type SetupBeginResult,
  type TwoFactorSetup,
} from "@/lib/auth/client";

type DialogKind = "password" | "2fa-setup" | "2fa-rotate" | null;

export function SessionMenu() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [session, setSession] = useState<AuthSession | null>(null);
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");

  const [twoFactor, setTwoFactor] = useState<TwoFactorSetup | null>(null);
  const [rotation, setRotation] = useState<SetupBeginResult | null>(null);
  const [rotationCode, setRotationCode] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const [nextStatus, nextSession] = await Promise.all([
          authClient.status(),
          authClient.session(),
        ]);
        if (cancelled) return;
        setStatus(nextStatus);
        setSession(nextSession);
        if (nextStatus.auth_required && !nextSession.authenticated) {
          window.location.replace("/login");
        }
      } catch {
        // Leave the header usable; individual actions surface errors.
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  const resetDialogState = useCallback(() => {
    setError(null);
    setNotice(null);
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setTotpCode("");
    setTwoFactor(null);
    setRotation(null);
    setRotationCode("");
    setCopied(false);
  }, []);

  const loadTwoFactorSetup = useCallback(async () => {
    setError(null);
    setBusy(true);
    try {
      setTwoFactor(await authClient.twoFactorSetup());
    } catch (err) {
      setError(err instanceof AuthClientError ? err.message : "Could not load 2FA details.");
    } finally {
      setBusy(false);
    }
  }, []);

  const openDialog = useCallback(
    (kind: DialogKind) => {
      resetDialogState();
      setDialog(kind);
      if (kind === "2fa-setup") void loadTwoFactorSetup();
    },
    [loadTwoFactorSetup, resetDialogState],
  );

  const handleLogout = useCallback(async () => {
    try {
      await authClient.logout();
    } finally {
      window.location.replace("/login");
    }
  }, []);

  const handleChangePassword = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      setError(null);
      if (newPassword.length < 12) {
        setError("New password must be at least 12 characters long.");
        return;
      }
      if (newPassword !== confirmPassword) {
        setError("New passwords do not match.");
        return;
      }
      if (totpCode.trim().length !== 6) {
        setError("Enter the 6-digit Google Authenticator code.");
        return;
      }
      setBusy(true);
      try {
        await authClient.changePassword(currentPassword, newPassword, totpCode.trim());
        setNotice("Password changed. Sign in again with the new password.");
        window.setTimeout(() => window.location.replace("/login"), 900);
      } catch (err) {
        setError(err instanceof AuthClientError ? err.message : "Could not change password.");
      } finally {
        setBusy(false);
      }
    },
    [confirmPassword, currentPassword, newPassword, totpCode],
  );

  const handleRotateBegin = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      setError(null);
      if (totpCode.trim().length !== 6) {
        setError("Enter the current 6-digit Google Authenticator code.");
        return;
      }
      setBusy(true);
      try {
        setRotation(await authClient.rotate2faBegin(totpCode.trim()));
        setTotpCode("");
      } catch (err) {
        setError(err instanceof AuthClientError ? err.message : "Could not start 2FA rotation.");
      } finally {
        setBusy(false);
      }
    },
    [totpCode],
  );

  const handleRotateComplete = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      setError(null);
      if (!rotation) return;
      if (rotationCode.trim().length !== 6) {
        setError("Enter the 6-digit code from the new authenticator entry.");
        return;
      }
      setBusy(true);
      try {
        await authClient.rotate2faComplete(rotation.setup_id, rotationCode.trim());
        setNotice("2FA rotated. Sign in again with the new authenticator entry.");
        window.setTimeout(() => window.location.replace("/login"), 900);
      } catch (err) {
        setError(err instanceof AuthClientError ? err.message : "Could not complete 2FA rotation.");
      } finally {
        setBusy(false);
      }
    },
    [rotation, rotationCode],
  );

  const copySecret = useCallback(async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }, []);

  if (!status?.auth_required) {
    return null;
  }

  const username = session?.username ?? status.username ?? "admin";

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/8 px-2 py-1.5 font-mono text-[10px] text-emerald-300 transition-colors hover:border-emerald-400/60 hover:text-emerald-200"
            aria-label="Admin session menu"
          >
            <UserRound className="h-3.5 w-3.5" />
            <span className="hidden max-w-[120px] truncate md:inline">{username}</span>
            <ShieldCheck className="h-3 w-3 text-emerald-400" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56 border-zinc-800 bg-card">
          <DropdownMenuLabel className="font-mono text-[10px] uppercase tracking-widest text-zinc-500">
            Admin session
          </DropdownMenuLabel>
          <div className="px-2 pb-1.5 text-xs text-zinc-300">
            <div className="truncate font-medium">{username}</div>
            <div className="truncate text-[10px] text-zinc-500">
              {session?.expires_at ? `expires ${new Date(session.expires_at).toLocaleString()}` : "2FA protected"}
            </div>
          </div>
          <DropdownMenuSeparator className="bg-zinc-800" />
          <DropdownMenuItem onClick={() => openDialog("password")} className="gap-2 text-xs">
            <KeyRound className="h-3.5 w-3.5" /> Change password
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => openDialog("2fa-setup")} className="gap-2 text-xs">
            <QrCode className="h-3.5 w-3.5" /> 2FA enrollment
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => openDialog("2fa-rotate")} className="gap-2 text-xs">
            <RefreshCw className="h-3.5 w-3.5" /> Rotate 2FA
          </DropdownMenuItem>
          <DropdownMenuSeparator className="bg-zinc-800" />
          <DropdownMenuItem
            onClick={() => void handleLogout()}
            className="gap-2 text-xs text-rose-300 focus:text-rose-200"
          >
            <LogOut className="h-3.5 w-3.5" /> Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={dialog === "password"} onOpenChange={(open) => !open && setDialog(null)}>
        <DialogContent className="border-zinc-800 bg-card sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm">
              <KeyRound className="h-4 w-4 text-emerald-400" /> Change admin password
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              Changing the password revokes every active session, including this one.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleChangePassword} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="current-password">Current password</Label>
              <Input
                id="current-password"
                type="password"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                autoComplete="current-password"
                disabled={busy}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-password">New password</Label>
              <Input
                id="new-password"
                type="password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                autoComplete="new-password"
                placeholder="At least 12 characters"
                disabled={busy}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="confirm-password">Confirm new password</Label>
              <Input
                id="confirm-password"
                type="password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                autoComplete="new-password"
                disabled={busy}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="change-totp">Google Authenticator code</Label>
              <Input
                id="change-totp"
                inputMode="numeric"
                maxLength={6}
                value={totpCode}
                onChange={(event) => setTotpCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                autoComplete="one-time-code"
                className="font-mono tracking-[0.35em]"
                disabled={busy}
              />
            </div>
            {error && <p className="text-xs text-rose-300">{error}</p>}
            {notice && <p className="text-xs text-emerald-300">{notice}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setDialog(null)} disabled={busy}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy} className="bg-emerald-500 text-black hover:bg-emerald-400">
                {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                Update password
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={dialog === "2fa-setup"} onOpenChange={(open) => !open && setDialog(null)}>
        <DialogContent className="border-zinc-800 bg-card sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm">
              <QrCode className="h-4 w-4 text-emerald-400" /> Google Authenticator enrollment
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              {twoFactor?.instructions ?? "Scan this QR code or enter the secret manually."}
            </DialogDescription>
          </DialogHeader>
          {busy && !twoFactor ? (
            <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading enrollment…
            </div>
          ) : twoFactor ? (
            <div className="space-y-4">
              <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
                {twoFactor.qr_code_data_url ? (
                  <img
                    src={twoFactor.qr_code_data_url}
                    alt="Google Authenticator QR code"
                    className="h-40 w-40 rounded-lg border border-emerald-500/20 bg-white p-2"
                  />
                ) : null}
                <div className="min-w-0 flex-1 space-y-2 text-xs text-muted-foreground">
                  <p>
                    Account: <span className="font-mono text-zinc-200">{twoFactor.account}</span>
                    <br />
                    Issuer: <span className="font-mono text-zinc-200">{twoFactor.issuer}</span>
                  </p>
                  <div className="flex items-center gap-2">
                    <code className="min-w-0 flex-1 truncate rounded-md border border-zinc-800 bg-black/40 px-2 py-1.5 font-mono text-[11px] text-emerald-300">
                      {twoFactor.secret}
                    </code>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void copySecret(twoFactor.secret)}
                      className="shrink-0 border-zinc-700"
                    >
                      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    </Button>
                  </div>
                </div>
              </div>
              {error && <p className="text-xs text-rose-300">{error}</p>}
            </div>
          ) : (
            <p className="text-xs text-rose-300">{error ?? "Could not load 2FA details."}</p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDialog(null)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={dialog === "2fa-rotate"} onOpenChange={(open) => !open && setDialog(null)}>
        <DialogContent className="border-zinc-800 bg-card sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm">
              <RefreshCw className="h-4 w-4 text-emerald-400" /> Rotate Google Authenticator secret
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              {rotation
                ? "Scan the new QR code, then confirm with a code from the new entry."
                : "Confirm with your current Google Authenticator code to generate a new secret."}
            </DialogDescription>
          </DialogHeader>
          {!rotation ? (
            <form onSubmit={handleRotateBegin} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="rotate-current-totp">Current Google Authenticator code</Label>
                <Input
                  id="rotate-current-totp"
                  inputMode="numeric"
                  maxLength={6}
                  value={totpCode}
                  onChange={(event) => setTotpCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                  autoComplete="one-time-code"
                  className="font-mono tracking-[0.35em]"
                  disabled={busy}
                />
              </div>
              {error && <p className="text-xs text-rose-300">{error}</p>}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setDialog(null)} disabled={busy}>
                  Cancel
                </Button>
                <Button type="submit" disabled={busy} className="bg-emerald-500 text-black hover:bg-emerald-400">
                  {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                  Generate new secret
                </Button>
              </DialogFooter>
            </form>
          ) : (
            <form onSubmit={handleRotateComplete} className="space-y-4">
              <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
                {rotation.qr_code_data_url ? (
                  <img
                    src={rotation.qr_code_data_url}
                    alt="New Google Authenticator QR code"
                    className="h-40 w-40 rounded-lg border border-emerald-500/20 bg-white p-2"
                  />
                ) : null}
                <div className="min-w-0 flex-1 space-y-2 text-xs text-muted-foreground">
                  <p>
                    Account: <span className="font-mono text-zinc-200">{rotation.account}</span>
                    <br />
                    Issuer: <span className="font-mono text-zinc-200">{rotation.issuer}</span>
                  </p>
                  <div className="flex items-center gap-2">
                    <code className="min-w-0 flex-1 truncate rounded-md border border-zinc-800 bg-black/40 px-2 py-1.5 font-mono text-[11px] text-emerald-300">
                      {rotation.secret}
                    </code>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void copySecret(rotation.secret)}
                      className="shrink-0 border-zinc-700"
                    >
                      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    </Button>
                  </div>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="rotate-new-totp">Code from the new authenticator entry</Label>
                <Input
                  id="rotate-new-totp"
                  inputMode="numeric"
                  maxLength={6}
                  value={rotationCode}
                  onChange={(event) => setRotationCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                  autoComplete="one-time-code"
                  className="font-mono tracking-[0.35em]"
                  disabled={busy}
                />
              </div>
              {error && <p className="text-xs text-rose-300">{error}</p>}
              {notice && <p className="text-xs text-emerald-300">{notice}</p>}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setDialog(null)} disabled={busy}>
                  Cancel
                </Button>
                <Button type="submit" disabled={busy} className="bg-emerald-500 text-black hover:bg-emerald-400">
                  {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                  Confirm rotation
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
