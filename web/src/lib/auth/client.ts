// ─── Admin auth client (ARTEX-style login + mandatory Google 2FA) ───────────
// All calls go through the Next.js /api proxy to the Python gateway. The
// gateway sets an HttpOnly session cookie; the browser never stores the JWT in
// localStorage. Bearer tokens are returned for CLI/API clients.

export interface AuthStatus {
  initialized: boolean;
  auth_required: boolean;
  totp_enabled: boolean;
  username: string;
  account: string;
  issuer: string;
  setup_required: boolean;
}

export interface AuthSession {
  authenticated: boolean;
  username: string | null;
  role: string | null;
  expires_at: string | null;
}

export interface LoginResult {
  token: string;
  expires_in: number;
  expires_at: string;
  username: string;
  role: string;
}

export interface SetupBeginResult {
  setup_id: string;
  secret: string;
  provisioning_uri: string;
  qr_code_data_url: string | null;
  issuer: string;
  account: string;
  expires_in: number;
}

export interface TwoFactorSetup {
  secret: string;
  provisioning_uri: string;
  qr_code_data_url: string | null;
  issuer: string;
  account: string;
  instructions: string;
}

export class AuthClientError extends Error {
  status: number;
  code: string;
  retryAfter: number | null;

  constructor(status: number, code: string, detail: string, retryAfter: number | null = null) {
    super(detail);
    this.name = "AuthClientError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

async function authRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "include",
    cache: "no-store",
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const body = (payload ?? {}) as { error?: string; detail?: string };
    const retryHeader = response.headers.get("retry-after");
    const retryAfter = retryHeader ? Number.parseInt(retryHeader, 10) : null;
    throw new AuthClientError(
      response.status,
      body.error ?? "request_failed",
      body.detail ?? `Request failed with status ${response.status}`,
      Number.isFinite(retryAfter) ? retryAfter : null,
    );
  }
  return payload as T;
}

export const authClient = {
  status(): Promise<AuthStatus> {
    return authRequest<AuthStatus>("/api/auth/status");
  },

  session(): Promise<AuthSession> {
    return authRequest<AuthSession>("/api/auth/session");
  },

  login(username: string, password: string, totpCode: string): Promise<LoginResult> {
    return authRequest<LoginResult>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password, totp_code: totpCode }),
    });
  },

  logout(): Promise<{ ok: boolean }> {
    return authRequest<{ ok: boolean }>("/api/auth/logout", { method: "POST" });
  },

  setupBegin(setupToken: string): Promise<SetupBeginResult> {
    return authRequest<SetupBeginResult>("/api/auth/setup/begin", {
      method: "POST",
      body: JSON.stringify({ setup_token: setupToken }),
    });
  },

  setupComplete(setupId: string, password: string, totpCode: string): Promise<LoginResult> {
    return authRequest<LoginResult>("/api/auth/setup/complete", {
      method: "POST",
      body: JSON.stringify({ setup_id: setupId, password, totp_code: totpCode }),
    });
  },

  changePassword(currentPassword: string, newPassword: string, totpCode: string): Promise<{ ok: boolean; relogin_required: boolean }> {
    return authRequest<{ ok: boolean; relogin_required: boolean }>("/api/auth/change-password", {
      method: "POST",
      body: JSON.stringify({
        current_password: currentPassword,
        new_password: newPassword,
        totp_code: totpCode,
      }),
    });
  },

  twoFactorSetup(): Promise<TwoFactorSetup> {
    return authRequest<TwoFactorSetup>("/api/auth/2fa/setup");
  },

  rotate2faBegin(totpCode: string): Promise<SetupBeginResult> {
    return authRequest<SetupBeginResult>("/api/auth/2fa/rotate", {
      method: "POST",
      body: JSON.stringify({ totp_code: totpCode }),
    });
  },

  rotate2faComplete(setupId: string, totpCode: string): Promise<{ ok: boolean; relogin_required: boolean }> {
    return authRequest<{ ok: boolean; relogin_required: boolean }>("/api/auth/2fa/rotate/complete", {
      method: "POST",
      body: JSON.stringify({ setup_id: setupId, totp_code: totpCode }),
    });
  },
};
