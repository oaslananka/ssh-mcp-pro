import { normalizeBrowserOrigins, SHARED_BROWSER_TABS_SCOPE } from "./browser-origins.js";
import { compareAgentVersion, installedPackageVersion } from "./package-version.js";
import type { RemoteAgentRecord } from "./types.js";

/** First release whose agent supports consent-based browser bridge dispatch. */
export const BROWSER_MIN_AGENT_VERSION = "1.25.0";
/** Older agent runtimes do not understand the locally-shared-sites policy token. */
export const SHARED_TABS_MIN_AGENT_VERSION = "1.25.2";

export function agentSupportsSharedTabs(agentVersion: string | undefined): boolean {
  const status = compareAgentVersion(agentVersion, SHARED_TABS_MIN_AGENT_VERSION);
  return status === "same_as_server" || status === "newer_than_server";
}

export type BrowserAccessLevel = "off" | "read" | "control";

export function agentSupportsBrowser(
  agentVersion: string | undefined,
  serverVersion = installedPackageVersion(),
): boolean {
  const minimum =
    compareAgentVersion(serverVersion, BROWSER_MIN_AGENT_VERSION) === "older_than_server"
      ? serverVersion
      : BROWSER_MIN_AGENT_VERSION;
  const status = compareAgentVersion(agentVersion, minimum);
  return status === "same_as_server" || status === "newer_than_server";
}

export function describeBrowserAccess(agent: RemoteAgentRecord): {
  supported: boolean;
  read: boolean;
  control: boolean;
  allowed_origins: string[];
  supports_shared_tabs: boolean;
} {
  return {
    supports_shared_tabs: agentSupportsSharedTabs(agent.hostMetadata?.agentVersion),
    supported: agentSupportsBrowser(agent.hostMetadata?.agentVersion),
    read: agent.policy.capabilities["browser.read"] === true,
    control: agent.policy.capabilities["browser.control"] === true,
    allowed_origins: [...(agent.policy.allowBrowserOrigins ?? [])],
  };
}

function browserCapabilities(level: BrowserAccessLevel): Record<string, boolean> {
  return { "browser.read": level !== "off", "browser.control": level === "control" };
}

function currentBrowserLevel(agent: RemoteAgentRecord): BrowserAccessLevel {
  if (agent.policy.capabilities["browser.control"] === true) return "control";
  return agent.policy.capabilities["browser.read"] === true ? "read" : "off";
}

function requestedBrowserLevel(
  agent: RemoteAgentRecord,
  requested: unknown,
): BrowserAccessLevel | undefined {
  if (requested === undefined) return undefined;
  if (requested !== "off" && requested !== "read" && requested !== "control") {
    throw Object.assign(new Error("browser must be off, read or control"), {
      code: "POLICY_DENIED",
      status: 400,
    });
  }
  if (requested !== "off" && !agentSupportsBrowser(agent.hostMetadata?.agentVersion)) {
    throw Object.assign(
      new Error("Update the agent on this device before enabling browser access"),
      { code: "UNSUPPORTED_PLATFORM", status: 409 },
    );
  }
  return requested;
}

function requestedBrowserOrigins(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  try {
    return normalizeBrowserOrigins(raw);
  } catch (error) {
    throw Object.assign(
      new Error(error instanceof Error ? error.message : "Invalid allowed sites"),
      {
        code: "POLICY_DENIED",
        status: 400,
      },
    );
  }
}

/**
 * Overlay optional browser access level and explicit site allowlist onto a
 * dashboard policy update without coupling desktop, browser, or profile levels.
 */
export function applyBrowserPolicyInput(
  agent: RemoteAgentRecord,
  body: Record<string, unknown>,
  baseInput: Record<string, unknown>,
): Record<string, unknown> {
  const level = requestedBrowserLevel(agent, body.browser);
  const origins = requestedBrowserOrigins(body.allowBrowserOrigins);
  const existingCapabilities =
    baseInput.capabilities && typeof baseInput.capabilities === "object"
      ? (baseInput.capabilities as Record<string, unknown>)
      : {};
  const effectiveLevel = level ?? currentBrowserLevel(agent);
  const hasExplicitCaps =
    body.policy !== null &&
    typeof body.policy === "object" &&
    !Array.isArray(body.policy) &&
    "capabilities" in body.policy &&
    typeof (body.policy as Record<string, unknown>).capabilities === "object" &&
    (body.policy as Record<string, unknown>).capabilities !== null;

  const mergedCaps = hasExplicitCaps
    ? { ...browserCapabilities(effectiveLevel), ...existingCapabilities }
    : { ...existingCapabilities, ...browserCapabilities(effectiveLevel) };

  const effectiveOrigins =
    origins ??
    (Array.isArray(baseInput.allowBrowserOrigins)
      ? baseInput.allowBrowserOrigins
      : (agent.policy.allowBrowserOrigins ?? []));
  const activeOrigins =
    effectiveLevel !== "off" &&
    level !== undefined &&
    !effectiveOrigins.length &&
    agentSupportsSharedTabs(agent.hostMetadata?.agentVersion)
      ? [SHARED_BROWSER_TABS_SCOPE]
      : effectiveOrigins;
  if (
    activeOrigins.includes(SHARED_BROWSER_TABS_SCOPE) &&
    !agentSupportsSharedTabs(agent.hostMetadata?.agentVersion)
  ) {
    throw Object.assign(
      new Error("Update the agent to use automatic access to locally shared browser sites"),
      { code: "UNSUPPORTED_PLATFORM", status: 409 },
    );
  }

  return {
    ...baseInput,
    capabilities: mergedCaps,
    allowBrowserOrigins: activeOrigins,
  };
}
