import { inspectStagedRuntime } from "./agent-update-stage.js";
import { execFileSync, execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { createNativeMigrationRecord } from "./agent-native-migration-record.js";
import {
  captureSystemdLegacy,
  nativeSystemdLegacyEvidence,
  parseSystemdProperties,
} from "./agent-systemd-migration-preflight.js";
import { verifyLegacyPackage, verifyLegacySource } from "./agent-legacy-package-backup.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import { verifyStagedReference } from "./agent-supervisor-store.js";
import { verifyPublicReleaseAttestation } from "./agent-update-attestation.js";
import {
  buildSystemdTrialDefinition,
  runSystemdMigration,
  type SystemdMigrationDependencies,
} from "./agent-systemd-migration.js";
import type { StagedReference } from "./agent-update-journal.js";

const fixedUnit = "ssh-mcp-pro-agent.service";
type Snapshot = ReturnType<typeof captureSystemdLegacy>;
type Verifier = typeof verifyPublicReleaseAttestation;

function missing(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH")
  );
}
function absent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    if (missing(error)) return true;
    throw error;
  }
}

function assertTrustedGh(): void {
  for (const path of ["/usr", "/usr/bin", "/usr/bin/gh"]) {
    const stat = lstatSync(path);
    if (
      stat.uid !== 0 ||
      (stat.mode & 0o022) !== 0 ||
      realpathSync(path) !== path ||
      (path.endsWith("/gh") ? !stat.isFile() || (stat.mode & 0o111) === 0 : !stat.isDirectory())
    )
      throw new Error("Trusted system GitHub CLI is required at /usr/bin/gh");
  }
}

const verifyWithSystemGh: Verifier = (filename, sha256, sourceSha, fetcher) =>
  verifyPublicReleaseAttestation(filename, sha256, sourceSha, fetcher, async (args, env) => {
    assertTrustedGh();
    const clean: NodeJS.ProcessEnv = { ...env, PATH: "/usr/bin:/bin" };
    delete clean.SSL_CERT_FILE;
    delete clean.SSL_CERT_DIR;
    const result = await promisify(execFile)("/usr/bin/gh", args, {
      env: clean,
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return result.stdout;
  });

function assertGroupEmpty(group: string): void {
  const root = join("/sys/fs/cgroup", group);
  if (absent(root)) return;
  if (
    readdirSync(root, { withFileTypes: true }).some((entry) => entry.isDirectory()) ||
    readFileSync(join(root, "cgroup.procs"), "utf8").trim()
  )
    throw new Error("Native cgroup still contains processes");
}

/** Detect known same-user agent launch paths. This is deliberately not a
 * claim that an arbitrary renamed or externally delegated process is absent.
 * The device owner must separately establish maintenance exclusivity. */
function assertNoKnownAgents(uid: number, allowedPid?: number): void {
  for (const name of readdirSync("/proc")) {
    if (!/^[0-9]+$/u.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid || pid === allowedPid) continue;
    try {
      const root = "/proc/" + name;
      if (lstatSync(root).uid !== uid) continue;
      const args = readFileSync(join(root, "cmdline")).toString("utf8").split("\0");
      if (
        args.some((arg) =>
          ["ssh-mcp-pro-agent", "agent-bin.js", "agent.mjs"].includes(basename(arg)),
        )
      )
        throw new Error("Another known agent process exists");
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
}

function assertConfigSelection(pid: number, config: string): void {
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

function syncDirectory(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function replaceDefinition(
  path: string,
  expected: Buffer,
  replacement: Buffer,
  read: (path: string) => Buffer,
): void {
  const current = read(path);
  if (current.equals(replacement)) return;
  if (!current.equals(expected))
    throw new Error("Native service definition changed; recovery required");
  const temp = join(dirname(path), ".ssh-mcp-migration-" + randomUUID() + ".tmp");
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, replacement);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!read(path).equals(expected)) throw new Error("Native service definition changed");
    renameSync(temp, path);
    syncDirectory(dirname(path));
  } finally {
    if (!absent(temp)) unlinkSync(temp);
  }
}

type Invocation = { pid: number; id: string; group: string };
function invocation(properties: Map<string, string>, snapshot: Snapshot): Invocation {
  const pid = Number(properties.get("MainPID"));
  const id = properties.get("InvocationID") ?? "";
  const group = properties.get("ControlGroup") ?? "";
  if (
    !Number.isSafeInteger(pid) ||
    pid < 1 ||
    !/^[a-f0-9]{32}$/u.test(id) ||
    id === snapshot.invocationId ||
    group !== snapshot.controlGroup ||
    properties.get("ActiveState") !== "active" ||
    properties.get("NeedDaemonReload") !== "no"
  )
    throw new Error("Fresh native service invocation is not ready");
  return { pid, id, group };
}

function journalReady(
  unit: string,
  current: Invocation,
  uid: number,
  kind: "legacy" | "trial",
  deviceId: string,
): boolean {
  const pattern =
    kind === "trial"
      ? "^Supervisor: (ready|connecting|retrying|draining|stopped)$"
      : "^Agent connected: |^Agent connection lost;|^Agent WebSocket connection closed";
  const result = spawnSync(
    "/usr/bin/journalctl",
    [
      "--user",
      "--no-pager",
      "--output=json",
      "--lines=1",
      "--grep=" + pattern,
      "_SYSTEMD_USER_UNIT=" + unit,
      "_SYSTEMD_INVOCATION_ID=" + current.id,
      "_PID=" + current.pid,
      "_UID=" + uid,
    ],
    { encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024, stdio: ["ignore", "pipe", "pipe"] },
  );
  if (result.error) throw result.error;
  if (result.status === 1 && !result.stdout.trim() && !result.stderr.trim()) return false;
  if (result.status !== 0) throw new Error("Native journal query failed");
  const stdout = result.stdout;
  if (!stdout.trim()) return false;
  const row = JSON.parse(stdout.trim()) as Record<string, unknown>;
  return (
    row._SYSTEMD_USER_UNIT === unit &&
    row._SYSTEMD_INVOCATION_ID === current.id &&
    row._PID === String(current.pid) &&
    row._UID === String(uid) &&
    row.MESSAGE === (kind === "trial" ? "Supervisor: ready" : "Agent connected: " + deviceId)
  );
}

/** Native Linux user-service implementation, fixed unit in the public
 * command. Alternate fixture units and verifier injection are internal only. */
export function createSystemdMigrationDependencies(
  configPath: string,
  deviceId: string,
  baseline: StagedReference,
  unit = fixedUnit,
  verify: Verifier = verifyWithSystemGh,
  scan = assertNoKnownAgents,
): SystemdMigrationDependencies {
  const config = resolve(configPath);
  const parent = dirname(config);
  const backup = join(parent, "legacy-backup");
  const evidence = nativeSystemdLegacyEvidence(config, unit);
  const fragment = evidence.expectedFragment;
  let stage: string | undefined;
  let original: Buffer | undefined;
  let selected: Buffer | undefined;
  let initialEnrollment: string | undefined;
  let captured: Snapshot | undefined;
  const show = () => parseSystemdProperties(evidence.show("user"));
  const native = (...args: string[]) =>
    execFileSync("/usr/bin/systemctl", ["--user", "--no-pager", ...args], {
      encoding: "utf8",
      timeout: 150_000,
      maxBuffer: 64 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  const read = () => evidence.readDefinition(fragment);
  const enrollment = () => {
    const e = readSupervisorEnrollment(config, deviceId);
    if (initialEnrollment !== undefined && e.fingerprint !== initialEnrollment)
      throw new Error("Migration enrollment changed");
    initialEnrollment = e.fingerprint;
    return { deviceId: e.deviceId, enrollmentFingerprint: e.fingerprint };
  };
  const binding = (snapshot: Snapshot) => ({
    ...enrollment(),
    definitionSha256: snapshot.legacy.definitionSha256,
  });
  function assertStopped(snapshot: Snapshot): void {
    const current = show();
    if (
      !["inactive", "failed"].includes(current.get("ActiveState") ?? "") ||
      current.get("MainPID") !== "0" ||
      !["", snapshot.controlGroup].includes(current.get("ControlGroup") ?? "unknown")
    )
      throw new Error("Native service exit is uncertain");
    assertGroupEmpty(snapshot.controlGroup);
  }
  function assertTrialProcess(current: Invocation): void {
    if (!stage) throw new Error("Missing trial runtime");
    const expected = [
      join(backup, "node"),
      stage,
      "supervise-systemd",
      deviceId,
      baseline.version,
      baseline.sha256,
      baseline.sourceSha,
    ];
    const info = evidence.readProcess(current.pid);
    if (
      info.uid !== evidence.uid ||
      info.executable !== expected[0] ||
      info.membership !== "0::" + current.group ||
      JSON.stringify(info.argv) !== JSON.stringify(expected)
    )
      throw new Error("Trial service process identity mismatch");
  }
  function assertDefinitionAndEnablement(snapshot: Snapshot, expected: Buffer): void {
    if (!read().equals(expected)) throw new Error("Native service definition changed");
    const current = show();
    if (
      current.get("UnitFileState") !== (snapshot.legacy.enabled ? "enabled" : "disabled") ||
      current.get("DropInPaths") !== "" ||
      current.get("FragmentPath") !== fragment
    )
      throw new Error("Native service configuration changed");
  }
  async function confirm(kind: "trial" | "legacy", snapshot: Snapshot): Promise<void> {
    const expected = kind === "trial" ? selected : original;
    if (!expected) throw new Error("Missing selected definition");
    for (let attempt = 0; attempt < 120; attempt++) {
      const current = show();
      if (["failed", "inactive"].includes(current.get("ActiveState") ?? ""))
        throw new Error("Native service stopped before readiness");
      if (current.get("ActiveState") === "active") {
        assertDefinitionAndEnablement(snapshot, expected);
        const live = invocation(current, snapshot);
        enrollment();
        if (kind === "trial") assertTrialProcess(live);
        else {
          const restored = captureSystemdLegacy(evidence);
          if (
            restored.executable !== snapshot.executable ||
            restored.agentEntry !== snapshot.agentEntry ||
            restored.legacy.definitionSha256 !== snapshot.legacy.definitionSha256
          )
            throw new Error("Restored legacy identity mismatch");
          assertConfigSelection(restored.mainPid, config);
        }
        if (journalReady(unit, live, evidence.uid, kind, deviceId)) {
          const after = invocation(show(), snapshot);
          if (after.id === live.id && after.pid === live.pid) return;
        }
      }
      await delay(500);
    }
    throw new Error("Native service readiness was not confirmed");
  }
  return {
    inspect() {
      const snapshot = captureSystemdLegacy(evidence);
      assertConfigSelection(snapshot.mainPid, config);
      captured = snapshot;
      original = Buffer.from(snapshot.legacy.definition, "base64");
      return snapshot;
    },
    enrollment,
    verifyBackup(snapshot) {
      return verifyLegacyPackage(backup, binding(snapshot));
    },
    verifyOriginal(snapshot, sha256) {
      verifyLegacySource(
        backup,
        snapshot.executable,
        snapshot.agentEntry,
        binding(snapshot),
        sha256,
      );
    },
    async verifyTarget(reference) {
      const result = await verifyStagedReference(config, reference, verify);
      stage = result.runtimePath;
      selected = buildSystemdTrialDefinition(
        config,
        join(backup, "node"),
        stage,
        deviceId,
        baseline,
      );
      return stage;
    },
    async assertTargetUnchanged(reference, path) {
      const current = await inspectStagedRuntime(config, reference.version, true);
      if (
        current.sha256 !== reference.sha256 ||
        current.sourceSha !== reference.sourceSha ||
        current.runtimePath !== path
      )
        throw new Error("Staged migration target changed");
      assertPrivateSupervisorPaths([
        { path: dirname(path), kind: "directory" },
        { path, kind: "file" },
      ]);
    },
    assertFresh() {
      assertPrivateSupervisorPaths([
        { path: parent, kind: "directory" },
        { path: config, kind: "file" },
        { path: dirname(fragment), kind: "directory" },
      ]);
      assertTrustedGh();
      if (!absent(join(parent, "migration")) || !absent(join(parent, "updates", "supervisor")))
        throw new Error("Existing migration or supervisor state requires explicit recovery");
    },
    assertOtherAgentsAbsent(allowedPid) {
      scan(evidence.uid, allowedPid);
    },
    createRecord(input) {
      return createNativeMigrationRecord(config, input);
    },
    assertStopped,
    stop(kind, snapshot, expected) {
      const current = show();
      if (["inactive", "failed"].includes(current.get("ActiveState") ?? "")) {
        assertStopped(snapshot);
        return;
      }
      assertDefinitionAndEnablement(snapshot, expected);
      if (kind === "legacy") {
        if (
          current.get("InvocationID") !== snapshot.invocationId ||
          current.get("MainPID") !== String(snapshot.mainPid)
        )
          throw new Error("Legacy invocation changed before stop");
      } else assertTrialProcess(invocation(current, snapshot));
      native("stop", "--", unit);
    },
    replace(expected, replacement) {
      if (!captured) throw new Error("Missing native snapshot");
      assertStopped(captured);
      replaceDefinition(fragment, expected, replacement, evidence.readDefinition);
    },
    start() {
      if (!captured || !original || !selected)
        throw new Error("Missing native migration selection");
      assertStopped(captured);
      const definition = read();
      if (!definition.equals(original) && !definition.equals(selected))
        throw new Error("Unrecognized native service definition");
      const opposite = parseSystemdProperties(evidence.show("system"));
      if (opposite.get("LoadState") !== "not-found" || opposite.get("ActiveState") !== "inactive")
        throw new Error("A system agent service exists");
      native("daemon-reload");
      assertStopped(captured);
      assertDefinitionAndEnablement(captured, definition);
      scan(evidence.uid);
      enrollment();
      native("start", "--", unit);
    },
    confirm,
    assertUnchanged(snapshot, expected) {
      const current = captureSystemdLegacy(evidence);
      if (
        current.invocationId !== snapshot.invocationId ||
        current.mainPid !== snapshot.mainPid ||
        current.executable !== snapshot.executable ||
        current.agentEntry !== snapshot.agentEntry ||
        !read().equals(expected) ||
        current.legacy.enabled !== snapshot.legacy.enabled
      )
        throw new Error("Legacy service changed during migration");
      assertConfigSelection(current.mainPid, config);
      enrollment();
    },
  };
}

/** User-controlled maintenance only. This is not an automatic remote update. */
export function migrateSystemdUserService(
  config: string,
  deviceId: string,
  baseline: StagedReference,
) {
  const path = resolve(config);
  return runSystemdMigration(
    path,
    deviceId,
    baseline,
    createSystemdMigrationDependencies(path, deviceId, baseline),
  );
}
