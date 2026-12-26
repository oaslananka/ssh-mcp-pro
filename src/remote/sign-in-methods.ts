import type { AccountPlans } from "./account-plans.js";
import { hostedAccountReference } from "./hosted-account-identity.js";
import type { OAuthHandler } from "./oauth-handler.js";
import type { RemoteStore } from "./store.js";
import type { AuditEvent, SignInIdentity, SignInProvider } from "./types.js";

/** A stolen older session must not be able to add a permanent way in. */
export const RECENT_SIGN_IN_MS = 15 * 60_000;

/** Result shown on the Account page after the provider returns. */
export type SignInLinkOutcome =
  "connected" | "cancelled" | "expired" | "in-use" | "unavailable" | "retry" | "failed";

export interface SignInMethodDependencies {
  store: RemoteStore;
  oauth: OAuthHandler;
  plans: AccountPlans;
  audit: (event: Omit<AuditEvent, "id" | "createdAt">) => void;
}

export interface SignInMethod {
  provider: SignInProvider;
  label: string;
  /** The account was created with this sign-in, so it cannot be disconnected. */
  main: boolean;
}

export function listSignInMethods(
  user:
    | {
        provider: string;
        githubId?: string | undefined;
        githubLogin?: string | undefined;
        googleId?: string | undefined;
        email?: string | undefined;
      }
    | undefined,
): SignInMethod[] {
  const methods: SignInMethod[] = [];
  if (user?.googleId) {
    methods.push({ provider: "google", label: user.email ?? "", main: user.provider === "google" });
  }
  if (user?.githubId) {
    methods.push({
      provider: "github",
      label: user.githubLogin ?? "",
      main: user.provider === "github",
    });
  }
  return methods;
}

/** Why the account that already uses the new sign-in must be kept, if it must. */
async function reasonToKeep(
  deps: SignInMethodDependencies,
  owner: { userId: string; suspended: boolean },
): Promise<SignInLinkOutcome | undefined> {
  if (owner.suspended) return "unavailable";
  if (!deps.store.signInMethods.isEmptyAccount(owner.userId)) return "in-use";
  if (!deps.plans.enabled) return undefined;
  // Never erase an account whose subscription may still be running.
  const plan = await deps.plans.current(owner.userId);
  if (!plan) return "retry";
  return plan.tier === "free" ? undefined : "in-use";
}

/**
 * Connect a provider identity to the signed-in account. Accounts are never matched
 * by email: both sign-ins must be completed in the same browser session.
 */
export async function connectSignInMethod(
  deps: SignInMethodDependencies,
  userId: string,
  identity: SignInIdentity,
): Promise<SignInLinkOutcome> {
  const allowed =
    identity.provider === "github"
      ? deps.oauth.isGitHubUserAllowed({ id: identity.id, login: identity.label })
      : deps.oauth.isGoogleUserAllowed({ id: identity.id, email: identity.label, name: "" });
  if (!allowed) return "unavailable";
  const owner = deps.store.signInMethods.findOwner(identity.provider, identity.id);
  if (owner?.userId === userId) return "connected";
  const keep = owner ? await reasonToKeep(deps, owner) : undefined;
  if (keep) return keep;
  const now = new Date().toISOString();
  if (!deps.store.signInMethods.attach(userId, identity, now, owner?.userId)) return "failed";
  deps.audit({
    userId,
    eventType: "sign_in_method_connected",
    severity: "warn",
    metadata: {
      provider: identity.provider,
      ...(owner ? { replaced_account_ref: hostedAccountReference(owner.userId) } : {}),
    },
  });
  return "connected";
}

/** Returns false when the provider is not an added sign-in of this account. */
export function disconnectSignInMethod(
  deps: Pick<SignInMethodDependencies, "store" | "audit">,
  userId: string,
  provider: SignInProvider,
  currentTokenHash: string,
): boolean {
  const now = new Date().toISOString();
  if (!deps.store.signInMethods.detach(userId, provider, currentTokenHash, now)) return false;
  deps.audit({
    userId,
    eventType: "sign_in_method_disconnected",
    severity: "warn",
    metadata: { provider },
  });
  return true;
}
