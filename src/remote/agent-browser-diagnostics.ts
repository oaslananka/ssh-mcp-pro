import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import {
  assertExistingTrustedHostDirectory,
  managedHostDirectory,
  readHostIdentity,
} from "./agent-browser-host-identity.js";
import { browserBridgePermitted } from "./agent-browser-local-bridge.js";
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

function withDirectory<T>(dirPath: string, fn: () => T): T {
  const previous = process.cwd();
  process.chdir(dirPath);
  try {
    return fn();
  } finally {
    process.chdir(previous);
  }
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
    assertPrivateSupervisorPaths(
      [
        { path: directory, kind: "directory" },
        { path: absolute, kind: "file" },
      ],
      directory,
    );
  } catch (error) {
    return isEnoent(error) ? "agent_not_enrolled" : "host_acl_unsafe";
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
    withDirectory(dirname(resolve(configFile)), () => lstatSync("browser-bridge.json"));
    return true;
  } catch {
    return false;
  }
}

function statManagedHostChild(
  parentDir: string,
  literal: "ssh-mcp-pro" | "browser-host",
): "directory" | "missing" | "unsafe" {
  try {
    const entry = withDirectory(parentDir, () =>
      literal === "ssh-mcp-pro" ? lstatSync("ssh-mcp-pro") : lstatSync("browser-host"),
    );
    return entry.isDirectory() ? "directory" : "unsafe";
  } catch (error) {
    return isEnoent(error) ? "missing" : "unsafe";
  }
}

export function hasUnsafeWindowsHostDirectory(
  platform: "win32" | "linux",
  baseDir: string,
): boolean {
  if (platform !== "win32" || process.platform !== "win32") return false;
  const productDir = dirname(baseDir);
  if (basename(baseDir) !== "browser-host" || basename(productDir) !== "ssh-mcp-pro") {
    try {
      assertExistingTrustedHostDirectory(productDir);
      assertExistingTrustedHostDirectory(baseDir);
      return false;
    } catch {
      return true;
    }
  }
  const existing: Array<{ path: string; kind: "directory" }> = [];
  const productState = statManagedHostChild(dirname(productDir), "ssh-mcp-pro");
  if (productState === "unsafe") return true;
  if (productState === "directory") {
    existing.push({ path: productDir, kind: "directory" });
    const hostState = statManagedHostChild(productDir, "browser-host");
    if (hostState === "unsafe") return true;
    if (hostState === "directory") existing.push({ path: baseDir, kind: "directory" });
  }
  const deepest = existing.at(-1);
  if (!deepest) return false;
  try {
    assertPrivateSupervisorPaths(existing, deepest.path);
    return false;
  } catch {
    return true;
  }
}
