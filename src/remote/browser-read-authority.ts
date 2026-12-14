import { normalizeBrowserOrigins } from "./browser-origins.js";
import { hasCapability, scopesGrantCapability } from "./scopes.js";
import type { RemoteStore } from "./store.js";
import {
  REVIEWER_DEMO_USER_ID,
  TOOL_CAPABILITY_MAP,
  isBrowserTool,
  type RemotePrincipal,
} from "./types.js";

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

export interface BrowserAuthority extends BrowserReadAuthority {
  readonly canRead: true;
  readonly canControl: boolean;
}

function sameSites(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((site, index) => site === right.at(index));
}

function eligiblePrincipal(principal: RemotePrincipal, requireControl = false): boolean {
  if (
    principal.provider === "demo" ||
    principal.userId === REVIEWER_DEMO_USER_ID ||
    !hasCapability(principal.capabilities, "browser.read") ||
    !scopesGrantCapability(principal.scopes, "browser.read")
  ) {
    return false;
  }
  if (!requireControl) return true;
  return (
    hasCapability(principal.capabilities, "browser.control") &&
    scopesGrantCapability(principal.scopes, "browser.control")
  );
}

function currentAgentPolicy(
  agent: ReturnType<AuthorityStore["getAgent"]>,
  userId: string,
  requireControl = false,
): boolean {
  const hasRead =
    agent?.userId === userId &&
    agent.status === "online" &&
    Number.isSafeInteger(agent.policyVersion) &&
    agent.policyVersion >= 1 &&
    agent.policyVersion === agent.policy.version &&
    Object.getOwnPropertyDescriptor(agent.policy.capabilities, "browser.read")?.value === true;
  if (!hasRead) return false;
  if (!requireControl) return true;
  return (
    Object.getOwnPropertyDescriptor(agent.policy.capabilities, "browser.control")?.value === true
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
 * Full server-side browser preflight covering read and control tools.
 * Verifies account ownership, active OAuth connection, clientId match, live
 * device grant revision, OAuth scope/capability, signed policy version, and
 * canonical allowed origins independently.
 */
const TOOL_CAPABILITY_LOOKUP = new Map<string, string>(Object.entries(TOOL_CAPABILITY_MAP));

export function resolveBrowserAuthority(
  store: AuthorityStore,
  principal: RemotePrincipal,
  agentId: string,
  tool: string,
): BrowserAuthority | undefined {
  if (!isBrowserTool(tool)) return undefined;
  const requiredCapability = TOOL_CAPABILITY_LOOKUP.get(tool);
  const requireControl = requiredCapability === "browser.control";
  const { userId, connectionId, clientId } = principal;
  if (
    !connectionId ||
    !/^con_[0-9a-f]{32}$/u.test(connectionId) ||
    !clientId ||
    !eligiblePrincipal(principal, requireControl)
  ) {
    return undefined;
  }

  const agent = store.getAgent(agentId);
  if (!agent || !currentAgentPolicy(agent, userId, requireControl)) return undefined;

  const connection = store.getOAuthConnection(userId, connectionId);
  if (
    connection?.id !== connectionId ||
    connection.status !== "active" ||
    connection.clientId !== clientId
  ) {
    return undefined;
  }
  const grantRevision = store.getDeviceGrantRevision(userId, connectionId, agentId);
  if (grantRevision === undefined) return undefined;

  const allowedOrigins = canonicalAllowedOrigins(agent.policy.allowBrowserOrigins);
  if (!allowedOrigins) return undefined;

  const canControl = eligiblePrincipal(principal, true) && currentAgentPolicy(agent, userId, true);

  return Object.freeze({
    userId,
    connectionId,
    clientId,
    agentId,
    policyVersion: agent.policyVersion,
    grantRevision,
    allowedOrigins: Object.freeze(allowedOrigins),
    canRead: true,
    canControl,
  });
}

export function browserAuthorityCurrent(
  store: AuthorityStore,
  principal: RemotePrincipal,
  original: BrowserAuthority,
  tool: string,
): boolean {
  const current = resolveBrowserAuthority(store, principal, original.agentId, tool);
  return (
    current?.userId === original.userId &&
    current.connectionId === original.connectionId &&
    current.clientId === original.clientId &&
    current.policyVersion === original.policyVersion &&
    current.grantRevision === original.grantRevision &&
    current.canControl === original.canControl &&
    sameSites(current.allowedOrigins, original.allowedOrigins)
  );
}

/**
 * Server-side preflight for the initial read-only browser feature. Preserved
 * for read-only callers that explicitly restrict to tabs.list and page.read.
 */
export function resolveBrowserReadAuthority(
  store: AuthorityStore,
  principal: RemotePrincipal,
  agentId: string,
  tool: string,
): BrowserReadAuthority | undefined {
  if (tool !== "browser_list_tabs" && tool !== "browser_read_page") return undefined;
  const full = resolveBrowserAuthority(store, principal, agentId, tool);
  if (!full) return undefined;
  return Object.freeze({
    userId: full.userId,
    connectionId: full.connectionId,
    clientId: full.clientId,
    agentId: full.agentId,
    policyVersion: full.policyVersion,
    grantRevision: full.grantRevision,
    allowedOrigins: full.allowedOrigins,
  });
}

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
