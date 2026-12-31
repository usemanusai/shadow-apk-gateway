const TRUTHY = new Set(["1", "true", "yes", "on"]);

export function envFlag(name: string): boolean {
  return TRUTHY.has((process.env[name] ?? "").trim().toLowerCase());
}

export function authRequired(): boolean {
  return envFlag("GATEWAY_AUTH_REQUIRED");
}

export function authGuardDisabled(): boolean {
  return envFlag("SHADOW_AUTH_GUARD_DISABLED");
}
