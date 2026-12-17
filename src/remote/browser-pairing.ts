import { checkedLink } from "./browser-profiles.js";
import { createPublicKey } from "node:crypto";
import { id, nowIso } from "./crypto.js";
import { safeError } from "./http-util.js";
import { createAgentPolicy, normalizeCapabilityPolicy } from "./policy.js";
import { SHARED_BROWSER_TABS_SCOPE } from "./browser-origins.js";
import type { AgentPolicy, RemoteAgentRecord, RemotePrincipal } from "./types.js";
import type { BrowserManagementDependencies } from "./browser-management-dependencies.js";

export function browserOnlyPolicy(policy: AgentPolicy): AgentPolicy {
  const read = policy.capabilities["browser.read"] === true;
  return {
    ...createAgentPolicy("custom"),
    version: policy.version,
    maxOutputBytes: policy.maxOutputBytes,
    maxActionTimeoutSeconds: policy.maxActionTimeoutSeconds,
    allowBrowserOrigins: policy.allowBrowserOrigins ?? [],
    capabilities: normalizeCapabilityPolicy({
      "browser.read": read,
      "browser.control": read && policy.capabilities["browser.control"] === true,
    }),
  };
}

function browserKey(raw: unknown): string {
  if (typeof raw !== "string" || !/^[A-Za-z0-9+/]{59}=$/u.test(raw)) {
    throw safeError("FORBIDDEN", "Expected a browser public key", 400);
  }
  try {
    const key = createPublicKey({ key: Buffer.from(raw, "base64"), format: "der", type: "spki" });
    if (
      key.asymmetricKeyType === "ed25519" &&
      key.export({ type: "spki", format: "der" }).toString("base64") === raw
    ) {
      return key.export({ type: "spki", format: "pem" }).toString();
    }
  } catch {
    // Return a stable client error without exposing parser internals.
  }
  throw safeError("FORBIDDEN", "Invalid browser public key", 400);
}

/** The authenticated dashboard binds an extension-generated key to its owner.
 * No enrollment secret, machine permissions or automatic AI grants are issued. */
export function pairBrowser(
  deps: Pick<BrowserManagementDependencies, "config" | "store" | "audit" | "browserSigningKey">,
  principal: RemotePrincipal | undefined,
  body: Record<string, unknown>,
) {
  if (
    !principal ||
    principal.provider === "demo" ||
    principal.userId !== body.owner ||
    !principal.capabilities.includes("agents.admin")
  ) {
    throw safeError("FORBIDDEN", "Sign in and confirm the current account", 403);
  }
  if (!deps.browserSigningKey)
    throw safeError("INTERNAL_ERROR", "Browser pairing unavailable", 503);
  const alias = typeof body.alias === "string" ? body.alias.trim() : "";
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(alias)) {
    throw safeError("FORBIDDEN", "Choose a browser name of 1 to 64 characters", 400);
  }
  const publicKey = browserKey(body.publicKey);
  const existing = deps.store.getAgentByAlias(principal.userId, alias);
  if (
    existing &&
    (existing.status === "revoked" ||
      !existing.id.startsWith("agt_browser_") ||
      existing.publicKey !== publicKey)
  ) {
    throw safeError("FORBIDDEN", "Choose another browser name", 409);
  }
  const now = nowIso();
  const policy = browserOnlyPolicy({
    ...createAgentPolicy("custom"),
    capabilities: normalizeCapabilityPolicy({ "browser.read": true, "browser.control": true }),
    allowBrowserOrigins: [SHARED_BROWSER_TABS_SCOPE],
  });
  const agent: RemoteAgentRecord = existing ?? {
    id: id("agt_browser"),
    userId: principal.userId,
    alias,
    publicKey,
    status: "offline",
    profile: policy.profile,
    policy,
    policyVersion: policy.version,
    createdAt: now,
    updatedAt: now,
  };
  const link = checkedLink(deps.store, principal.userId, body.computerId, body.family ?? "Browser");
  if (!existing) {
    deps.store.insertAgent(agent);
    deps.store.browserProfiles.save(agent.id, link);
    deps.audit({
      userId: principal.userId,
      agentId: agent.id,
      eventType: "browser_paired",
      severity: "info",
      metadata: { alias },
    });
  }
  return {
    agentId: agent.id,
    alias,
    serverKey: deps.browserSigningKey,
    wsPath: deps.config.agentWsPath,
  };
}
