import { closeSync, lstatSync, openSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { readLegacyPrivateFile } from "./agent-legacy-package-backup.js";

export const BROWSER_BRIDGE_OPT_IN_FILE = "browser-bridge-opt-in.json";

function missing(error: unknown): boolean {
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

function identity(configPath: string) {
  const config = resolve(configPath);
  const parent = dirname(config);
  assertPrivateSupervisorPaths([
    { path: parent, kind: "directory" },
    { path: config, kind: "file" },
  ]);
  const enrollment = readSupervisorEnrollment(config);
  return {
    parent,
    path: join(parent, BROWSER_BRIDGE_OPT_IN_FILE),
    expected: JSON.stringify({
      schema: 1,
      deviceId: enrollment.deviceId,
      enrollmentFingerprint: enrollment.fingerprint,
      enabled: true,
    }),
  };
}

function isEnabled(parent: string, filePath: string, expected: string): boolean {
  try {
    withDirectory(parent, () => lstatSync("browser-bridge-opt-in.json"));
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
  assertPrivateSupervisorPaths([{ path: filePath, kind: "file" }]);
  if (readLegacyPrivateFile(filePath, 4096).toString("utf8") !== expected) {
    throw new Error("Browser bridge preference does not match enrolled device");
  }
  return true;
}

/** Local device-owner opt-in for the browser bridge, bound to exact enrollment. */
export function browserBridgeOptInEnabled(configPath: string): boolean {
  const { parent, path, expected } = identity(configPath);
  return isEnabled(parent, path, expected);
}

/** Fail-closed runtime helper: any missing, tampered, or unsafe opt-in returns false. */
export function safeBrowserBridgeOptInEnabled(configPath: string): boolean {
  try {
    return browserBridgeOptInEnabled(configPath);
  } catch {
    return false;
  }
}

export function setBrowserBridgeOptIn(configPath: string, value: boolean) {
  const { parent, path, expected } = identity(configPath);
  const current = isEnabled(parent, path, expected);
  if (value && !current) {
    withDirectory(parent, () => {
      const fd = openSync("browser-bridge-opt-in.json", "wx", 0o600);
      try {
        const bytes = Buffer.from(expected, "utf8");
        let written = 0;
        while (written < bytes.length) {
          written += writeSync(fd, bytes, written, bytes.length - written);
        }
      } finally {
        closeSync(fd);
      }
    });
    assertPrivateSupervisorPaths([{ path, kind: "file" }]);
  }
  if (!value && current) {
    withDirectory(parent, () => {
      unlinkSync("browser-bridge-opt-in.json");
    });
  }
  return {
    browserBridge: value,
    activation: "restart_required" as const,
  };
}

export function trySetBrowserBridgeOptIn(
  configPath: string,
  value: boolean,
): "enabled" | "disabled" | "not_enrolled" {
  try {
    setBrowserBridgeOptIn(configPath, value);
    return value ? "enabled" : "disabled";
  } catch (error) {
    if (missing(error)) return "not_enrolled";
    throw error;
  }
}

export function readBrowserBridgeOptInState(
  configPath: string,
): "enabled" | "disabled" | "not_enrolled" | "unsafe" {
  try {
    return browserBridgeOptInEnabled(configPath) ? "enabled" : "disabled";
  } catch (error) {
    return missing(error) ? "not_enrolled" : "unsafe";
  }
}
