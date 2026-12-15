import { homedir } from "node:os";
import path from "node:path";
import { managedFileExists, readManagedText } from "./agent-browser-host-fs.js";
import {
  assertExistingPrivateSupervisorDirectory,
  assertPrivateSupervisorPaths,
  assertTrustedPosixAncestry,
} from "./agent-supervisor-permissions.js";
import { isValidChromiumExtensionId } from "./browser-native-manifest.js";

export function managedHostDirectory(
  platform: "win32" | "linux",
  homeDir: string,
  localAppData?: string,
): string {
  if (platform === "win32") {
    const root =
      localAppData ?? process.env.LOCALAPPDATA ?? path.win32.join(homeDir, "AppData", "Local");
    return path.win32.join(root, "ssh-mcp-pro", "browser-host");
  }
  return path.posix.join(homeDir, ".local", "share", "ssh-mcp-pro", "browser-host");
}

export function assertTrustedHostDirectory(directory: string): void {
  assertPrivateSupervisorPaths([{ path: directory, kind: "directory" }], directory);
  assertTrustedPosixAncestry(directory, "Untrusted managed host ancestry");
}

/** Reject an existing unsafe registration directory before touching its files or registry. */
export function assertExistingTrustedHostDirectory(directory: string): boolean {
  if (!assertExistingPrivateSupervisorDirectory(directory)) return false;
  assertTrustedPosixAncestry(directory, "Untrusted managed host ancestry");
  return true;
}
export function normalizeChromiumIds(ids: readonly string[]): string[] {
  if (ids.length > 8 || ids.some((id) => !isValidChromiumExtensionId(id))) {
    throw new Error("Invalid managed Chromium extension identity");
  }
  return [...new Set(ids)].sort((left, right) => left.localeCompare(right, "en"));
}

export function readHostIdentity(
  baseDir: string,
): { version: string; chromiumExtensionIds: string[] } | undefined {
  const file = path.join(baseDir, "host-metadata.json");
  if (!managedFileExists(file)) return undefined;
  assertTrustedHostDirectory(baseDir);
  assertPrivateSupervisorPaths([{ path: file, kind: "file" }]);
  const raw = readManagedText(file);
  if (!raw) throw new Error("Invalid managed host metadata");
  const value: unknown = JSON.parse(raw);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid managed host metadata");
  }
  const parsed = value as Record<string, unknown>;
  if (typeof parsed.version !== "string") throw new Error("Invalid managed host version");
  const ids = parsed.chromiumExtensionIds ?? [];
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
    throw new Error("Invalid managed host identity");
  }
  return { version: parsed.version, chromiumExtensionIds: normalizeChromiumIds(ids as string[]) };
}

/** Extra identities originate only from the locally managed private installer record. */
export function installedChromiumExtensionIds(): string[] {
  if (process.platform !== "win32" && process.platform !== "linux") return [];
  try {
    return (
      readHostIdentity(managedHostDirectory(process.platform, homedir()))?.chromiumExtensionIds ??
      []
    );
  } catch {
    // No additional caller is trusted if the record cannot be verified.
    return [];
  }
}
