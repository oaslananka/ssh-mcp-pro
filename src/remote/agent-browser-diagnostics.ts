import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { managedHostDirectory, readHostIdentity } from "./agent-browser-host-identity.js";
import { BROWSER_BRIDGE_METADATA, browserBridgePermitted } from "./agent-browser-local-bridge.js";
import { readLegacyPrivateFile } from "./agent-legacy-package-backup.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import { normalizeBrowserOrigins } from "./browser-origins.js";
import { parseAgentPolicy } from "./schemas.js";

export type BrowserBridgeDiagnosticReason =
  | "agent_not_enrolled"
  | "host_acl_unsafe"
  | "host_version_mismatch"
  | "browser_policy_disabled"
  | "bridge_disabled"
  | "agent_offline"
  | "agent_unavailable";

export interface BrowserBridgeDiagnosticOptions {
  env?: string | undefined;
  packageVersion?: string | undefined;
  hostBaseDir?: string | undefined;
}

function isEnoent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function hasHostVersionMismatch(
  packageVersion: string | undefined,
  hostBaseDir: string | undefined,
): boolean {
  if (!packageVersion || packageVersion === "unknown") return false;
  const dir =
    hostBaseDir ??
    (process.platform === "win32" || process.platform === "linux"
      ? managedHostDirectory(process.platform, homedir())
      : undefined);
  if (!dir) return false;
  try {
    const identity = readHostIdentity(dir);
    return identity !== undefined && identity.version !== packageVersion;
  } catch {
    return false;
  }
}

function policyAllowsBrowserRead(rawConfig: string): boolean | undefined {
  try {
    const parsed = JSON.parse(rawConfig) as { policy?: unknown };
    const policy = parseAgentPolicy(parsed.policy);
    if (
      policy.capabilities["browser.read"] !== true ||
      !Array.isArray(policy.allowBrowserOrigins) ||
      policy.allowBrowserOrigins.length === 0
    ) {
      return false;
    }
    const normalized = normalizeBrowserOrigins(policy.allowBrowserOrigins);
    return (
      normalized.length === policy.allowBrowserOrigins.length &&
      normalized.every((origin, index) => origin === policy.allowBrowserOrigins?.at(index))
    );
  } catch {
    return undefined;
  }
}

/**
 * Classify why the local agent browser bridge could not be reached into a
 * closed, safe enum. Never includes local paths, tokens, or exception strings.
 */
export function diagnoseUnavailableBridge(
  configFile: string,
  options: BrowserBridgeDiagnosticOptions = {},
): BrowserBridgeDiagnosticReason {
  if (hasHostVersionMismatch(options.packageVersion, options.hostBaseDir)) {
    return "host_version_mismatch";
  }
  const absolute = resolve(configFile);
  const directory = dirname(absolute);
  try {
    lstatSync(absolute);
  } catch (error) {
    return isEnoent(error) ? "agent_not_enrolled" : "host_acl_unsafe";
  }
  try {
    assertPrivateSupervisorPaths(
      [
        { path: directory, kind: "directory" },
        { path: absolute, kind: "file" },
      ],
      directory,
    );
  } catch {
    return "host_acl_unsafe";
  }
  try {
    const raw = readLegacyPrivateFile(absolute, 1024 * 1024).toString("utf8");
    const policyAllowed = policyAllowsBrowserRead(raw);
    if (policyAllowed === false) return "browser_policy_disabled";
    if (policyAllowed === true) {
      const parsed = JSON.parse(raw) as { policy?: unknown };
      const policy = parseAgentPolicy(parsed.policy);
      const env = "env" in options ? options.env : process.env.SSH_MCP_AGENT_BROWSER;
      if (!browserBridgePermitted(policy, env, absolute)) {
        return "bridge_disabled";
      }
      return "agent_offline";
    }
    return "agent_unavailable";
  } catch {
    return "agent_unavailable";
  }
}

export function isBrowserBridgeMetadataPresent(configFile: string): boolean {
  try {
    lstatSync(join(dirname(resolve(configFile)), BROWSER_BRIDGE_METADATA));
    return true;
  } catch {
    return false;
  }
}

export function hasUnsafeWindowsHostDirectory(
  platform: "win32" | "linux",
  baseDir: string,
): boolean {
  if (platform !== "win32" || process.platform !== "win32") return false;
  const existing: Array<{ path: string; kind: "directory" }> = [];
  for (const dir of [dirname(baseDir), baseDir]) {
    try {
      if (!lstatSync(dir).isDirectory()) return true;
      existing.push({ path: dir, kind: "directory" });
    } catch (error) {
      if (!isEnoent(error)) return true;
    }
  }
  if (existing.length === 0) return false;
  try {
    assertPrivateSupervisorPaths(existing, existing.at(-1)!.path);
    return false;
  } catch {
    return true;
  }
}
