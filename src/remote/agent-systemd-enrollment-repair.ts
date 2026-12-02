import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  captureSystemdLegacy,
  nativeSystemdLegacyEvidence,
} from "./agent-systemd-migration-preflight.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
export function assertConfigSelection(pid: number, config: string): void {
  const env = readFileSync("/proc/" + pid + "/environ")
    .toString("utf8")
    .split("\0");
  const selected = env
    .find((value) => value.startsWith("SSHAUTOMATOR_AGENT_CONFIG="))
    ?.slice("SSHAUTOMATOR_AGENT_CONFIG=".length);
  const home = env.find((value) => value.startsWith("HOME="))?.slice(5);
  if (
    !home ||
    resolve(selected ?? join(home, ".sshautomator", "agent.json")) !== config ||
    (selected !== undefined && !selected.startsWith("/"))
  )
    throw new Error("Legacy process uses a different enrollment configuration");
}

/** Local owner maintenance only. Open the directory first and operate on
 * that descriptor, not on a pathname checked before opening. */
export function secureExistingSystemdEnrollment(
  configPath: string,
  unit = "ssh-mcp-pro-agent.service",
): void {
  const config = resolve(configPath),
    parent = dirname(config);
  const evidence = nativeSystemdLegacyEvidence(config, unit, true);
  const fd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let enrollment: ReturnType<typeof readSupervisorEnrollment>;
  try {
    const opened = fstatSync(fd);
    const entry = lstatSync(parent);
    if (
      !opened.isDirectory() ||
      opened.uid !== evidence.uid ||
      entry.ino !== opened.ino ||
      entry.dev !== opened.dev ||
      realpathSync(parent) !== parent
    )
      throw new Error("Existing enrollment directory is not owned by this device user");
    assertPrivateSupervisorPaths([{ path: config, kind: "file" }]);
    enrollment = readSupervisorEnrollment(config);
    const legacy = captureSystemdLegacy(evidence);
    assertConfigSelection(legacy.mainPid, config);
    const current = lstatSync(parent);
    if (current.ino !== opened.ino || current.dev !== opened.dev)
      throw new Error("Enrollment directory changed during permission repair");
    fchmodSync(fd, 0o700);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  assertPrivateSupervisorPaths([
    { path: parent, kind: "directory" },
    { path: config, kind: "file" },
  ]);
  if (readSupervisorEnrollment(config, enrollment.deviceId).fingerprint !== enrollment.fingerprint)
    throw new Error("Enrollment identity changed during permission repair");
}
