import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { readManagedText } from "./agent-browser-host-fs.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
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
  if (process.platform === "win32") return;
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Missing local owner");
  let parent = path.dirname(directory);
  for (;;) {
    const stat = lstatSync(parent);
    if (
      !stat.isDirectory() ||
      (stat.uid !== 0 && stat.uid !== uid) ||
      ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)
    ) {
      throw new Error("Untrusted managed host ancestry");
    }
    const next = path.dirname(parent);
    if (next === parent) break;
    parent = next;
  }
}

/** Reject an existing unsafe registration directory before touching its files or registry. */
export function assertExistingTrustedHostDirectory(directory: string): boolean {
  try {
    lstatSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  assertTrustedHostDirectory(directory);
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
  try {
    lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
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
