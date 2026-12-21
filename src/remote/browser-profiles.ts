import type { Link } from "./store-browser-profiles.js";
import { safeError } from "./http-util.js";
import type { RemoteStore } from "./store.js";
import type { RemoteAgentRecord, RemotePrincipal } from "./types.js";
import type { BrowserManagementDependencies } from "./browser-management-dependencies.js";

const families = new Set(["Chrome", "Edge", "Firefox", "Chromium"]);
export const paired = (id: string) => id.startsWith("agt_browser_");
export function checkedLink(
  store: RemoteStore,
  owner: string,
  computerId: unknown,
  family: unknown,
): Link {
  if (typeof family !== "string" || (!families.has(family) && family !== "Browser"))
    throw safeError("FORBIDDEN", "Choose a browser family", 400);
  if (computerId === null || computerId === undefined || computerId === "")
    return { family, computerId: null };
  const computer = typeof computerId === "string" ? store.getAgent(computerId) : undefined;
  if (
    computer?.userId !== owner ||
    paired(computer.id) ||
    !computer.publicKey ||
    computer.status === "revoked" ||
    computer.status === "pending"
  )
    throw safeError("AGENT_NOT_FOUND", "Choose an enrolled computer in this account", 404);
  return { family, computerId: computer.id };
}

export function manageBrowser(
  deps: BrowserManagementDependencies,
  principal: RemotePrincipal | undefined,
  body: Record<string, unknown>,
) {
  if (
    !principal ||
    principal.provider === "demo" ||
    !principal.capabilities.includes("agents.admin")
  )
    throw safeError("FORBIDDEN", "Sign in as the device owner", 403);
  const { store } = deps;
  const owner = principal.userId;
  if (body.action === "revoke-group") return revokeGroup(deps, principal, body);
  const browser = typeof body.browserId === "string" ? store.getAgent(body.browserId) : undefined;
  if (!browser || !paired(browser.id) || browser.userId !== owner || browser.status === "revoked")
    throw safeError("AGENT_NOT_FOUND", "Browser unavailable", 404);
  const previous = store.browserProfiles.get(owner, browser.id);
  const link = checkedLink(store, owner, body.computerId, body.family ?? previous.family);
  if (body.action === "share") return shareBrowser(deps, browser, body.connectionId);
  if (body.action === "link") {
    store.browserProfiles.save(browser.id, link);
  } else if (body.action === "default") {
    setDefault(store, browser, body.connectionId, link, previous);
  } else throw safeError("FORBIDDEN", "Unknown browser action", 400);
  deps.audit({
    userId: owner,
    agentId: browser.id,
    eventType: "browser_placement_updated",
    severity: "info",
    metadata: { action: body.action, computer: link.computerId },
  });
  return { browserId: browser.id, ...link };
}

// Explicit selectors never fall back to native sharing, another profile, or desktop input.
export function resolvePairedBrowser(
  store: RemoteStore,
  principal: RemotePrincipal,
  computer: RemoteAgentRecord,
  selector: string,
) {
  const family = selector.slice("paired:".length);
  const owner = principal.userId;
  const connection = principal.connectionId;
  if (
    !connection ||
    !families.has(family) ||
    paired(computer.id) ||
    computer.status === "revoked" ||
    computer.userId !== owner ||
    !store.isDeviceGranted(owner, connection, computer.id)
  )
    throw safeError("AGENT_NOT_FOUND", "Computer unavailable", 404);
  const preferred = store.browserProfiles.preferred(connection, computer.id, family);
  const candidates = store.listAgents(owner).filter((a) => {
    if (
      !paired(a.id) ||
      a.status === "revoked" ||
      (preferred !== undefined && a.id !== preferred) ||
      !store.isDeviceGranted(owner, connection, a.id)
    )
      return false;
    const link = store.browserProfiles.get(owner, a.id);
    return link.computerId === computer.id && link.family === family;
  });
  if (candidates.length !== 1 || !candidates[0])
    throw safeError(
      "AGENT_NOT_FOUND",
      "Select a specific shared profile or set its default in Devices",
      409,
    );
  return candidates[0];
}

/**
 * When a browser tool targets a computer without an explicit paired:<Family> selector,
 * route seamlessly to an online, authorized paired browser linked to that computer.
 */
export function resolveLinkedPairedBrowserForComputer(
  store: RemoteStore,
  principal: RemotePrincipal,
  computer: RemoteAgentRecord,
  mayAccess: (agent: RemoteAgentRecord) => boolean,
  isOnline: (agentId: string) => boolean,
): RemoteAgentRecord | undefined {
  if (
    paired(computer.id) ||
    computer.status === "revoked" ||
    computer.userId !== principal.userId ||
    !mayAccess(computer)
  ) {
    return undefined;
  }
  const candidates = store.listAgents(principal.userId).filter((agent) => {
    if (!paired(agent.id) || agent.status === "revoked" || !mayAccess(agent) || !isOnline(agent.id))
      return false;
    return store.browserProfiles.get(principal.userId, agent.id).computerId === computer.id;
  });
  if (candidates.length === 0) return undefined;
  const connectionId = principal.connectionId;
  if (connectionId) {
    const preferred = candidates.filter((agent) => {
      const link = store.browserProfiles.get(principal.userId, agent.id);
      return store.browserProfiles.preferred(connectionId, computer.id, link.family) === agent.id;
    });
    if (preferred.length === 1) return preferred[0];
  }
  if (candidates.length === 1) return candidates[0];
  const computerHasLocalBrowser =
    isOnline(computer.id) && computer.policy.capabilities["browser.read"] === true;
  if (!computerHasLocalBrowser) {
    throw safeError(
      "AGENT_NOT_FOUND",
      "Multiple paired browsers are linked to this computer. Select a specific paired browser profile or set a default in Devices.",
      409,
    );
  }
  return undefined;
}

/** Resolves which agent receives a browser tool call for the selected computer/profile. */
export function resolveBrowserTarget(
  store: RemoteStore,
  principal: RemotePrincipal,
  target: RemoteAgentRecord,
  selector: string,
  mayAccess: (agent: RemoteAgentRecord) => boolean,
  isOnline: (agentId: string) => boolean,
): RemoteAgentRecord {
  if (selector.startsWith("paired:")) {
    return resolvePairedBrowser(store, principal, target, selector);
  }
  if (selector === "" || selector === "default") {
    return (
      resolveLinkedPairedBrowserForComputer(store, principal, target, mayAccess, isOnline) ?? target
    );
  }
  return target;
}

function revokeGroup(
  deps: BrowserManagementDependencies,
  principal: RemotePrincipal,
  body: Record<string, unknown>,
) {
  const { store } = deps;
  const owner = principal.userId;
  const computer =
    typeof body.computerId === "string" ? store.getAgent(body.computerId) : undefined;
  if (
    !computer ||
    paired(computer.id) ||
    computer.userId !== owner ||
    computer.status === "revoked"
  )
    throw safeError("AGENT_NOT_FOUND", "Computer unavailable", 404);
  const profiles = store
    .listAgents(owner)
    .filter(
      (a) =>
        paired(a.id) &&
        a.status !== "revoked" &&
        store.browserProfiles.get(owner, a.id).computerId === computer.id,
    );
  const ids = body.browsers;
  if (
    !Array.isArray(ids) ||
    !profiles.length ||
    ids.length !== profiles.length ||
    profiles.some((b) => !ids.includes(b.id))
  )
    throw safeError("FORBIDDEN", "Browser selection changed. Refresh Devices.", 409);
  for (const profile of profiles) deps.revokeAgent(principal, profile);
  deps.revokeAgent(principal, computer);
  return { revoked: true };
}
function shareBrowser(
  deps: BrowserManagementDependencies,
  browser: RemoteAgentRecord,
  connectionId: unknown,
) {
  const { store } = deps;
  const owner = browser.userId;
  const app = store
    .listUserOAuthConnections(owner)
    .find((c) => c.id === connectionId && c.status === "active");
  if (!app || app.profileId || app.allDevices || app.deviceIds.length >= 100)
    throw safeError("FORBIDDEN", "Manage this connection in Connected AI Apps", 409);
  if (!app.deviceIds.includes(browser.id))
    store.setOAuthConnectionDevices(
      owner,
      app.id,
      [...app.deviceIds, browser.id],
      new Date().toISOString(),
    );
  deps.audit({
    userId: owner,
    agentId: browser.id,
    eventType: "ai_connection_devices_updated",
    severity: "warn",
    metadata: { connection_id: app.id, source: "browser_pairing" },
  });
  return { browserId: browser.id, shared: true };
}
function setDefault(
  store: RemoteStore,
  browser: RemoteAgentRecord,
  connection: unknown,
  link: Link,
  previous: Link,
) {
  const owner = browser.userId;
  if (
    !link.computerId ||
    previous.computerId !== link.computerId ||
    previous.family !== link.family ||
    typeof connection !== "string" ||
    !store.isDeviceGranted(owner, connection, browser.id) ||
    !store.isDeviceGranted(owner, connection, link.computerId)
  )
    throw safeError("FORBIDDEN", "Share both devices with this connection first", 403);
  store.browserProfiles.prefer(connection, link.computerId, link.family, browser.id);
}
