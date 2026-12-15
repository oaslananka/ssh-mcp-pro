import { applyBrowserPolicyInput } from "./browser-device-policy.js";
import { compareAgentVersion, installedPackageVersion } from "./package-version.js";
import type { RemoteAgentRecord } from "./types.js";

/** First release whose agent understands desktop actions and opt-in desktop capabilities. */
export const DESKTOP_MIN_AGENT_VERSION = "1.24.0";

/**
 * Older agents reject unknown tools and capability keys, so desktop control is
 * offered only to agents at least as new as the first desktop release (or the
 * running server, for pre-release builds that already contain the feature).
 */
export function agentSupportsDesktop(
  agentVersion: string | undefined,
  serverVersion = installedPackageVersion(),
): boolean {
  const minimum =
    compareAgentVersion(serverVersion, DESKTOP_MIN_AGENT_VERSION) === "older_than_server"
      ? serverVersion
      : DESKTOP_MIN_AGENT_VERSION;
  const status = compareAgentVersion(agentVersion, minimum);
  return status === "same_as_server" || status === "newer_than_server";
}

export function describeDesktopAccess(agent: RemoteAgentRecord): Record<string, boolean> {
  return {
    supported: agentSupportsDesktop(agent.hostMetadata?.agentVersion),
    view: agent.policy.capabilities["desktop.view"] === true,
    control: agent.policy.capabilities["desktop.control"] === true,
  };
}

export type DesktopAccessLevel = "off" | "view" | "control";

function desktopCapabilities(level: DesktopAccessLevel): Record<string, boolean> {
  return { "desktop.view": level !== "off", "desktop.control": level === "control" };
}

function currentLevel(agent: RemoteAgentRecord): DesktopAccessLevel {
  if (agent.policy.capabilities["desktop.control"] === true) return "control";
  return agent.policy.capabilities["desktop.view"] === true ? "view" : "off";
}

/**
 * Translate a dashboard device update into a policy input. A desktop-only
 * change keeps the rest of the current policy; a profile change keeps the
 * current desktop access level, which no profile grants on its own.
 */
function requestedDesktopLevel(
  agent: RemoteAgentRecord,
  requested: unknown,
): "off" | "view" | "control" | undefined {
  if (
    requested !== undefined &&
    requested !== "off" &&
    requested !== "view" &&
    requested !== "control"
  ) {
    throw Object.assign(new Error("desktop must be off, view or control"), {
      code: "POLICY_DENIED",
      status: 400,
    });
  }
  if (
    requested !== undefined &&
    requested !== "off" &&
    !agentSupportsDesktop(agent.hostMetadata?.agentVersion)
  ) {
    throw Object.assign(
      new Error("Update the agent on this device before enabling desktop access"),
      {
        code: "UNSUPPORTED_PLATFORM",
        status: 409,
      },
    );
  }
  return requested;
}

export function dashboardPolicyInput(
  agent: RemoteAgentRecord,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const requested = requestedDesktopLevel(agent, body.desktop);
  const policy =
    body.policy !== null && typeof body.policy === "object" && !Array.isArray(body.policy)
      ? (body.policy as Record<string, unknown>)
      : undefined;
  const baseInput = !policy
    ? {
        ...agent.policy,
        capabilities: {
          ...agent.policy.capabilities,
          ...desktopCapabilities(requested ?? currentLevel(agent)),
        },
      }
    : {
        ...policy,
        capabilities: {
          ...desktopCapabilities(requested ?? currentLevel(agent)),
          ...(policy.capabilities !== null && typeof policy.capabilities === "object"
            ? (policy.capabilities as Record<string, unknown>)
            : {}),
        },
      };
  return applyBrowserPolicyInput(agent, body, baseInput);
}
