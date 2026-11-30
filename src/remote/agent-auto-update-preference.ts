import { closeSync, lstatSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { readLegacyPrivateFile } from "./agent-legacy-package-backup.js";

function identity(configPath: string) {
  const config = resolve(configPath);
  const parent = dirname(config);
  assertPrivateSupervisorPaths([
    { path: parent, kind: "directory" },
    { path: config, kind: "file" },
  ]);
  const enrollment = readSupervisorEnrollment(config);
  return {
    path: join(parent, "automatic-updates.json"),
    expected: JSON.stringify({
      schema: 1,
      deviceId: enrollment.deviceId,
      enrollmentFingerprint: enrollment.fingerprint,
      channel: "stable",
    }),
  };
}
function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
function enabled(path: string, expected: string): boolean {
  try {
    lstatSync(path);
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
  assertPrivateSupervisorPaths([{ path, kind: "file" }]);
  if (readLegacyPrivateFile(path, 4096).toString("utf8") !== expected)
    throw new Error("Automatic update preference does not match enrolled device");
  return true;
}
/** Local device-owner preference, never accepted from a server action. */
export function automaticUpdateEnabled(configPath: string): boolean {
  const { path, expected } = identity(configPath);
  return enabled(path, expected);
}
export function setAutomaticUpdate(configPath: string, value: boolean) {
  const { path, expected } = identity(configPath);
  const current = enabled(path, expected);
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
  return { automaticUpdates: value, channel: "stable", activation: "not_performed" };
}
