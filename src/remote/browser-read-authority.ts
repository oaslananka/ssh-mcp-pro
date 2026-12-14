import { normalizeBrowserOrigins } from "./browser-origins.js";
import { hasCapability, scopesGrantCapability } from "./scopes.js";
import type { RemoteStore } from "./store.js";
import { REVIEWER_DEMO_USER_ID, type RemotePrincipal } from "./types.js";

type AuthorityStore = Pick<
  RemoteStore,
  "getAgent" | "getOAuthConnection" | "getDeviceGrantRevision"
>;

export interface BrowserReadAuthority {
  readonly userId: string;
  readonly connectionId: string;
  readonly clientId: string;
  readonly agentId: string;
  readonly policyVersion: number;
  readonly grantRevision: number;
  readonly allowedOrigins: readonly string[];
}

function sameSites(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((site, index) => site === right.at(index));
}

function eligiblePrincipal(principal: RemotePrincipal): boolean {
  return (
    principal.provider !== "demo" &&
    principal.userId !== REVIEWER_DEMO_USER_ID &&
    hasCapability(principal.capabilities, "browser.read") &&
    scopesGrantCapability(principal.scopes, "browser.read")
  );
}

function currentAgentPolicy(
  agent: ReturnType<AuthorityStore["getAgent"]>,
  userId: string,
): boolean {
  return (
    agent?.userId === userId &&
    agent.status === "online" &&
    Number.isSafeInteger(agent.policyVersion) &&
    agent.policyVersion >= 1 &&
    agent.policyVersion === agent.policy.version &&
    Object.getOwnPropertyDescriptor(agent.policy.capabilities, "browser.read")?.value === true
  );
}

function canonicalAllowedOrigins(raw: readonly string[] | undefined): string[] | undefined {
  if (!raw) return undefined;
  try {
    const normalized = normalizeBrowserOrigins(raw);
    if (normalized.length === 0 || !sameSites(raw, normalized)) return undefined;
    return normalized;
  } catch {
    return undefined;
  }
}

/**
 * Server-side preflight for the initial read-only browser feature. The
 * principal must come from existing verified authentication, never request
 * arguments. The current store, not a cached agent or caller-supplied policy,
 * supplies ownership, grant and policy state. This is not a local consent
 * grant, a capability token or permission to execute browser operations.
 */
export function resolveBrowserReadAuthority(
  store: AuthorityStore,
  principal: RemotePrincipal,
  agentId: string,
  tool: string,
): BrowserReadAuthority | undefined {
  if (tool !== "browser_list_tabs" && tool !== "browser_read_page") return undefined;
  const { userId, connectionId, clientId } = principal;
  if (
    !connectionId ||
    !/^con_[0-9a-f]{32}$/u.test(connectionId) ||
    !clientId ||
    !eligiblePrincipal(principal)
  )
    return undefined;

  const agent = store.getAgent(agentId);
  if (!agent || !currentAgentPolicy(agent, userId)) return undefined;

  const connection = store.getOAuthConnection(userId, connectionId);
  if (
    connection?.id !== connectionId ||
    connection.status !== "active" ||
    connection.clientId !== clientId
  )
    return undefined;
  const grantRevision = store.getDeviceGrantRevision(userId, connectionId, agentId);
  if (grantRevision === undefined) return undefined;

  const allowedOrigins = canonicalAllowedOrigins(agent.policy.allowBrowserOrigins);
  if (!allowedOrigins) return undefined;

  return Object.freeze({
    userId,
    connectionId,
    clientId,
    agentId,
    policyVersion: agent.policyVersion,
    grantRevision,
    allowedOrigins: Object.freeze(allowedOrigins),
  });
}

/**
 * Recheck live authority immediately before dispatch or releasing a result.
 * A true result describes the present store state only; continuous revocation
 * and local consent still need separate session and transport enforcement.
 */
export function browserReadAuthorityCurrent(
  store: AuthorityStore,
  principal: RemotePrincipal,
  original: BrowserReadAuthority,
  tool: string,
): boolean {
  const current = resolveBrowserReadAuthority(store, principal, original.agentId, tool);
  return (
    current?.userId === original.userId &&
    current.connectionId === original.connectionId &&
    current.clientId === original.clientId &&
    current.policyVersion === original.policyVersion &&
    current.grantRevision === original.grantRevision &&
    sameSites(current.allowedOrigins, original.allowedOrigins)
  );
}
