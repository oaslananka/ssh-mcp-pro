import { safeError, scopeList } from "./http-util.js";
import { REVIEWER_DEMO_SCOPES } from "./types.js";

/** Ordinary read-only device permissions; desktop viewing remains a separate opt-in. */
const READ_ONLY_CONSENT_SCOPES = [...REVIEWER_DEMO_SCOPES, "logs:read", "files:read"] as const;

/** A consent choice must never add scopes not requested by the client. */
export function readOnlyConsentScope(requested: string): string | undefined {
  const requestedScopes = scopeList(requested);
  const readScopes = READ_ONLY_CONSENT_SCOPES.filter((entry) => requestedScopes.includes(entry));
  return readScopes.length > 0 ? readScopes.join(" ") : undefined;
}

export function reviewerConsentScope(requested: string): string | undefined {
  const requestedScopes = scopeList(requested);
  const reviewerScopes = REVIEWER_DEMO_SCOPES.filter((entry) => requestedScopes.includes(entry));
  return reviewerScopes.length > 0 ? reviewerScopes.join(" ") : undefined;
}

export function resolveConsentScope(requested: string, mode: string | undefined): string {
  const grantMode = mode ?? "read_only";
  if (grantMode === "read_only") {
    const narrowed = readOnlyConsentScope(requested);
    if (!narrowed) {
      throw safeError("INVALID_SCOPE", "Read-only consent is not available", 400);
    }
    return narrowed;
  } else if (grantMode !== "requested") {
    throw safeError("INVALID_SCOPE", "Invalid access level", 400);
  }
  return scopeList(requested).join(" ");
}

/**
 * Device choice from the consent form. A form without the field (older page)
 * keeps the previous behaviour: no devices until the user selects them.
 */
export type OAuthDeviceSelection = "later" | "current" | "all";

export function resolveConsentDevices(mode: string | undefined): OAuthDeviceSelection {
  if (mode === undefined || mode === "later") return "later";
  if (mode === "current" || mode === "all") return mode;
  throw safeError("INVALID_SCOPE", "Invalid device choice", 400);
}
