import path from "node:path";
import { normalizeBrowserOrigins } from "./browser-origins.js";
import { unfoldDarwinSystemAlias } from "./darwin-system-paths.js";
import {
  CORE_CAPABILITIES,
  OPT_IN_CAPABILITIES,
  type AgentPolicy,
  type AgentProfileName,
  type CapabilityPolicy,
} from "./types.js";

type AgentPolicyPatch = Partial<Omit<AgentPolicy, "capabilities">> & {
  capabilities?: Partial<CapabilityPolicy>;
};

function allCapabilities(value: boolean): CapabilityPolicy {
  return Object.fromEntries(
    CORE_CAPABILITIES.map((capability) => [capability, value]),
  ) as CapabilityPolicy;
}

/**
 * Keep opt-in capabilities only when explicitly enabled. A disabled opt-in key
 * is omitted so the canonical policy (signature and digest) stays identical
 * for agents that predate the capability.
 */
export function normalizeCapabilityPolicy(
  capabilities: Partial<Record<string, unknown>>,
): CapabilityPolicy {
  const enabled = new Set(
    Object.entries(capabilities)
      .filter(([, value]) => value === true)
      .map(([name]) => name),
  );
  return Object.fromEntries([
    ...CORE_CAPABILITIES.map((capability) => [capability, enabled.has(capability)]),
    ...OPT_IN_CAPABILITIES.filter((capability) => enabled.has(capability)).map((capability) => [
      capability,
      true,
    ]),
  ]) as CapabilityPolicy;
}

export function createAgentPolicy(profile: AgentProfileName = "read-only"): AgentPolicy {
  const base = allCapabilities(false);
  let allowServices: string[] = [];
  let allowContainers: string[] = [];

  if (profile === "read-only") {
    base["hosts.read"] = true;
    base["agents.read"] = true;
    base["system.read"] = true;
    base["logs.read"] = true;
    base["audit.read"] = true;
  }

  if (profile === "operations") {
    base["hosts.read"] = true;
    base["agents.read"] = true;
    base["system.read"] = true;
    base["logs.read"] = true;
    base["service.manage"] = true;
    base["docker.manage"] = true;
    base["files.read"] = true;
    base["audit.read"] = true;
  }

  if (profile === "full-admin") {
    // Opt-in capabilities such as desktop control are never implied by a profile.
    for (const capability of CORE_CAPABILITIES) {
      base[capability] = true;
    }
    allowServices = ["*"];
    allowContainers = ["*"];
  }

  return {
    profile,
    capabilities: base,
    // A user-selected Full Admin profile follows the agent process's OS account permissions.
    // Previously the temp-only defaults made ordinary Windows/home/project files unusable.
    allowPaths: profile === "full-admin" ? ["*"] : ["/tmp", "/var/tmp"],
    denyPaths: profile === "full-admin" ? [] : ["/", "/etc", "/boot", "/dev", "/proc", "/sys"],
    allowServices,
    allowContainers,
    maxOutputBytes: 200_000,
    maxActionTimeoutSeconds: 120,
    version: 1,
  };
}

/** Allowed sites are kept only while a browser capability is enabled. */
function browserOriginsFor(
  capabilities: CapabilityPolicy,
  origins: unknown,
): { allowBrowserOrigins?: string[] } {
  if (!capabilities["browser.read"] && !capabilities["browser.control"]) return {};
  try {
    return { allowBrowserOrigins: origins === undefined ? [] : normalizeBrowserOrigins(origins) };
  } catch (error) {
    throw Object.assign(new Error((error as Error).message), {
      code: "POLICY_DENIED",
      status: 400,
    });
  }
}

export function mergeCustomPolicy(policy: AgentPolicyPatch): AgentPolicy {
  const base = createAgentPolicy(policy.profile ?? "custom");
  const { allowBrowserOrigins, ...rest } = policy;
  const capabilities = normalizeCapabilityPolicy({ ...base.capabilities, ...policy.capabilities });
  return {
    ...base,
    ...rest,
    ...browserOriginsFor(capabilities, allowBrowserOrigins),
    profile: policy.profile ?? "custom",
    capabilities,
    allowPaths: policy.allowPaths ?? base.allowPaths,
    denyPaths: policy.denyPaths ?? base.denyPaths,
    allowServices: policy.allowServices ?? base.allowServices,
    allowContainers: policy.allowContainers ?? base.allowContainers,
    maxOutputBytes: policy.maxOutputBytes ?? base.maxOutputBytes,
    maxActionTimeoutSeconds: policy.maxActionTimeoutSeconds ?? base.maxActionTimeoutSeconds,
    version: policy.version ?? base.version,
  };
}

function normalizePolicyPath(value: string): string {
  let slashPath = value.replaceAll("\\", "/");
  if (/^\/\/\?\/UNC\//iu.test(slashPath)) {
    slashPath = `//${slashPath.slice(8)}`;
  } else if (/^\/\/[?.]\//u.test(slashPath)) {
    slashPath = slashPath.slice(4);
  }

  const windowsLike = /^[A-Za-z]:\//u.test(slashPath) || slashPath.startsWith("//");
  if (windowsLike) {
    const normalized = path.win32.normalize(slashPath.replaceAll("/", "\\")).replaceAll("\\", "/");
    return (normalized.replace(/\/$/u, "") || "/").toLowerCase();
  }
  const normalized = path.posix.normalize(slashPath).replace(/\/$/u, "") || "/";
  return unfoldDarwinSystemAlias(normalized);
}

export function isPathAllowed(policy: AgentPolicy, filePath: string): boolean {
  const normalized = normalizePolicyPath(filePath);
  const denied = policy.denyPaths.some((rawPrefix) => {
    const prefix = normalizePolicyPath(rawPrefix);
    if (prefix === "/") {
      return normalized === "/";
    }
    return normalized === prefix || normalized.startsWith(`${prefix}/`);
  });
  if (denied) {
    return false;
  }
  return policy.allowPaths.some((rawPrefix) => {
    if (rawPrefix === "*")
      return path.posix.isAbsolute(filePath) || path.win32.isAbsolute(filePath);
    const prefix = normalizePolicyPath(rawPrefix);
    return prefix === "/"
      ? normalized === "/"
      : normalized === prefix || normalized.startsWith(`${prefix}/`);
  });
}

export function isServiceAllowed(policy: AgentPolicy, service: string): boolean {
  return policy.allowServices.includes("*") || policy.allowServices.includes(service);
}

export function isContainerAllowed(policy: AgentPolicy, container: string): boolean {
  return policy.allowContainers.includes("*") || policy.allowContainers.includes(container);
}
