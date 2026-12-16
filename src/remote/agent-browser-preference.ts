import { closeSync, lstatSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { readLegacyPrivateFile } from "./agent-legacy-package-backup.js";

export const BROWSER_BRIDGE_OPT_IN_FILE = "browser-bridge-opt-in.json";

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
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
    path: join(parent, BROWSER_BRIDGE_OPT_IN_FILE),
    expected: JSON.stringify({
      schema: 1,
      deviceId: enrollment.deviceId,
      enrollmentFingerprint: enrollment.fingerprint,
      enabled: true,
    }),
  };
}

function isEnabled(filePath: string, expected: string): boolean {
  try {
    lstatSync(filePath);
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
  const { path, expected } = identity(configPath);
  return isEnabled(path, expected);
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
  const { path, expected } = identity(configPath);
  const current = isEnabled(path, expected);
  if (value && !current) {
    const fd = openSync(path, "wx", 0o600);
    try {
      writeFileSync(fd, expected, { flush: true });
    } finally {
      closeSync(fd);
    }
    assertPrivateSupervisorPaths([{ path, kind: "file" }]);
  }
  if (!value && current) unlinkSync(path);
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
    lstatSync(resolve(configPath));
  } catch (error) {
    if (missing(error)) return "not_enrolled";
    throw error;
  }
  setBrowserBridgeOptIn(configPath, value);
  return value ? "enabled" : "disabled";
}

export function readBrowserBridgeOptInState(
  configPath: string,
): "enabled" | "disabled" | "not_enrolled" | "unsafe" {
  try {
    lstatSync(resolve(configPath));
  } catch (error) {
    if (missing(error)) return "not_enrolled";
    return "unsafe";
  }
  try {
    return browserBridgeOptInEnabled(configPath) ? "enabled" : "disabled";
  } catch {
    return "unsafe";
  }
}
