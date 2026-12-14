import {
  ACCOUNT_GATED_CAPABILITIES,
  REMOTE_SCOPES,
  REVIEWER_DEMO_SCOPES,
  SCOPE_CAPABILITY_MAP,
  type RemoteCapability,
  type RemoteScope,
} from "./types.js";

export function parseScopes(scope: string | undefined): RemoteScope[] {
  if (!scope) {
    return [];
  }
  const requested = scope.split(/\s+/u).filter(Boolean);
  return requested.filter((item): item is RemoteScope =>
    REMOTE_SCOPES.includes(item as RemoteScope),
  );
}

export function capabilitiesFromScopes(scopes: RemoteScope[]): RemoteCapability[] {
  const capabilities = new Set<RemoteCapability>();
  for (const scope of scopes) {
    for (const capability of SCOPE_CAPABILITY_MAP[scope]) {
      capabilities.add(capability);
    }
  }
  return [...capabilities];
}

export function hasCapability(
  capabilities: readonly RemoteCapability[],
  capability: RemoteCapability,
): boolean {
  return capabilities.includes(capability);
}

export function allRemoteScopes(): RemoteScope[] {
  return [...REMOTE_SCOPES];
}

export function isReviewerScopeSubset(scopes: readonly RemoteScope[]): boolean {
  return (
    scopes.length > 0 &&
    new Set(scopes).size === scopes.length &&
    scopes.every((scope) => (REVIEWER_DEMO_SCOPES as readonly string[]).includes(scope))
  );
}

export function isAccountGatedCapability(capability: RemoteCapability): boolean {
  return (ACCOUNT_GATED_CAPABILITIES as readonly string[]).includes(capability);
}

/** Effective capabilities while the account has not turned on shell tools. */
export function withoutAccountGatedCapabilities(
  capabilities: readonly RemoteCapability[],
): RemoteCapability[] {
  return capabilities.filter((capability) => !isAccountGatedCapability(capability));
}

/** True when a granted OAuth scope covers the capability. */
export function scopesGrantCapability(
  scopes: readonly RemoteScope[],
  capability: RemoteCapability,
): boolean {
  return scopes.some((scope) => SCOPE_CAPABILITY_MAP[scope].includes(capability));
}
