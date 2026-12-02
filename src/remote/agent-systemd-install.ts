import { execFileSync } from "node:child_process";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  nativeSystemdLegacyEvidence,
  parseSystemdProperties,
} from "./agent-systemd-migration-preflight.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { assertTrustedSystemGh } from "./agent-trusted-linux-tools.js";
import { verifyStagedReference } from "./agent-supervisor-store.js";
import { buildSystemdTrialDefinition } from "./agent-systemd-migration.js";
import {
  absent,
  assertNoKnownAgents,
  journalReady,
  syncDirectory,
  verifyWithSystemGh,
} from "./agent-systemd-migration-native.js";
import type { StagedReference } from "./agent-update-journal.js";

function assertAbsent(
  evidence: ReturnType<typeof nativeSystemdLegacyEvidence>,
  fragment: string,
  scan: typeof assertNoKnownAgents,
) {
  for (const scope of ["user", "system"] as const) {
    const state = parseSystemdProperties(evidence.show(scope));
    if (state.get("LoadState") !== "not-found" || state.get("ActiveState") !== "inactive")
      throw new Error("An existing agent service requires maintenance migration");
  }
  if (!absent(fragment))
    throw new Error("Existing native service definition requires maintenance migration");
  scan(evidence.uid);
}

function ensureUnitDirectory(fragment: string, uid: number) {
  mkdirSync(dirname(fragment), { recursive: true, mode: 0o700 });
  const directory = lstatSync(dirname(fragment));
  if (
    !directory.isDirectory() ||
    directory.uid !== uid ||
    (directory.mode & 0o022) !== 0 ||
    realpathSync(dirname(fragment)) !== dirname(fragment)
  )
    throw new Error("Native user unit directory must be owner controlled");
}

function assertFreshProcess(
  evidence: ReturnType<typeof nativeSystemdLegacyEvidence>,
  pid: number,
  group: string,
  node: string,
  runtimePath: string,
  deviceId: string,
  baseline: StagedReference,
): void {
  const info = evidence.readProcess(pid);
  const args = [
    node,
    runtimePath,
    "supervise-systemd",
    deviceId,
    baseline.version,
    baseline.sha256,
    baseline.sourceSha,
  ];
  if (
    info.uid !== evidence.uid ||
    info.executable !== node ||
    info.membership !== "0::" + group ||
    JSON.stringify(info.argv) !== JSON.stringify(args)
  )
    throw new Error("Fresh supervisor process identity mismatch");
}

function freshReady(
  state: Map<string, string>,
  evidence: ReturnType<typeof nativeSystemdLegacyEvidence>,
  unit: string,
  fragment: string,
  node: string,
  runtimePath: string,
  deviceId: string,
  baseline: StagedReference,
): boolean {
  if (["failed", "inactive"].includes(state.get("ActiveState") ?? ""))
    throw new Error("Native supervisor stopped before readiness");
  if (
    state.get("ActiveState") === "active" &&
    state.get("FragmentPath") === fragment &&
    state.get("DropInPaths") === "" &&
    state.get("UnitFileState") === "enabled"
  ) {
    const pid = Number(state.get("MainPID"));
    const id = state.get("InvocationID") ?? "";
    const group = state.get("ControlGroup") ?? "";
    if (
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      /^[a-f0-9]{32}$/u.test(id) &&
      group.endsWith("/" + unit)
    ) {
      assertFreshProcess(evidence, pid, group, node, runtimePath, deviceId, baseline);
      if (journalReady(unit, { pid, id, group }, evidence.uid, "trial", deviceId)) return true;
    }
  }
  return false;
}

/** Register a new native supervisor for an enrolled device that has no
 * existing native service. Existing installations must use maintenance migration. */
export async function installFreshSystemdSupervisor(
  configPath: string,
  deviceId: string,
  baseline: StagedReference,
  autoUpdate: () => void,
  unit = "ssh-mcp-pro-agent.service",
  verify = verifyWithSystemGh,
  scan = assertNoKnownAgents,
): Promise<{ service: "connected"; version: string; automaticUpdates: true }> {
  const config = resolve(configPath);
  const evidence = nativeSystemdLegacyEvidence(config, unit);
  const enrollment = readSupervisorEnrollment(config, deviceId);
  evidence.assertPrivateEnrollment();
  assertTrustedSystemGh();
  const fragment = evidence.expectedFragment;
  const show = () => parseSystemdProperties(evidence.show("user"));
  const native = (...args: string[]) =>
    execFileSync("/usr/bin/systemctl", ["--user", "--no-pager", ...args], {
      encoding: "utf8",
      timeout: 150_000,
      maxBuffer: 64 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  assertAbsent(evidence, fragment, scan);
  const staged = await verifyStagedReference(config, baseline, verify);
  const node = evidence.resolveExecutable(process.execPath);
  const definition = buildSystemdTrialDefinition(
    config,
    node,
    staged.runtimePath,
    deviceId,
    baseline,
  );
  ensureUnitDirectory(fragment, evidence.uid);
  assertAbsent(evidence, fragment, scan);
  if (readSupervisorEnrollment(config, deviceId).fingerprint !== enrollment.fingerprint)
    throw new Error("Enrollment changed before service installation");
  autoUpdate();
  const fd = openSync(fragment, "wx", 0o600);
  try {
    writeFileSync(fd, definition);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectory(dirname(fragment));
  try {
    native("daemon-reload");
    native("enable", "--", unit);
    native("start", "--", unit);
    for (let attempt = 0; attempt < 120; attempt++) {
      if (
        freshReady(show(), evidence, unit, fragment, node, staged.runtimePath, deviceId, baseline)
      )
        return { service: "connected", version: baseline.version, automaticUpdates: true };
      await delay(500);
    }
    throw new Error("Fresh agent did not authenticate within the readiness window");
  } catch (error) {
    // Keep the enrollment and staged evidence. Never re-enroll or silently
    // erase a possibly running/uncertain service after a failed installation.
    throw new Error(
      "Supervisor installation not confirmed; use local service recovery. " +
        (error instanceof Error ? error.message : "Native failure"),
    );
  }
}
