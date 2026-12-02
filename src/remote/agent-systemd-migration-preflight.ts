import { preserveLegacyPackage } from "./agent-legacy-package-backup.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";

const service = "ssh-mcp-pro-agent.service";
const properties = [
  "Id",
  "LoadState",
  "ActiveState",
  "SubState",
  "Type",
  "FragmentPath",
  "DropInPaths",
  "UnitFileState",
  "NeedDaemonReload",
  "MainPID",
  "InvocationID",
  "ControlGroup",
  "KillMode",
  "Delegate",
  "ExitType",
  "SendSIGKILL",
];
type ProcessEvidence = { argv: string[]; executable: string; membership: string; uid: number };
export interface SystemdLegacyEvidence {
  show(scope: "user" | "system"): string;
  readDefinition(path: string): Buffer;
  readProcess(pid: number): ProcessEvidence;
  readGroup(group: string): number[];
  resolveExecutable(path: string): string;
  uid: number;
  expectedFragment: string;
  assertPrivateEnrollment(): void;
}

export function parseSystemdProperties(output: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const line of output.trim().split("\n")) {
    const equals = line.indexOf("=");
    const key = line.slice(0, equals);
    if (equals < 1 || result.has(key)) throw new Error("Invalid native service evidence");
    result.set(key, line.slice(equals + 1));
  }
  return result;
}

function requireProperties(
  actual: Map<string, string>,
  expected: Record<string, string>,
  message: string,
): void {
  if (Object.entries(expected).some(([key, value]) => actual.get(key) !== value))
    throw new Error(message);
}

function isSafeAbsolutePath(path: string): boolean {
  return (
    path.startsWith("/") &&
    path.length <= 4096 &&
    path
      .slice(1)
      .split("/")
      .every((part) => part !== "." && part !== ".." && /^[A-Za-z0-9_.@+-]+$/u.test(part))
  );
}

const allowedLegacyDirectives: Record<string, readonly string[]> = {
  Unit: ["Description", "After", "Wants"],
  Service: ["Type", "ExecStart", "Environment", "Restart", "RestartSec", "WorkingDirectory"],
  Install: ["WantedBy"],
};

function addLegacyDirective(entries: Map<string, string>, section: string, line: string): void {
  const index = line.indexOf("=");
  const key = line.slice(0, index);
  const value = line.slice(index + 1);
  const name = section + "." + key;
  if (
    index < 1 ||
    !allowedLegacyDirectives[section]?.includes(key) ||
    entries.has(name) ||
    value.includes("\\") ||
    value.includes("\0")
  )
    throw new Error("Unsupported legacy service definition");
  entries.set(name, value);
}

function readLegacyEntries(bytes: Buffer): Map<string, string> {
  const text = bytes.toString("utf8");
  if (!bytes.equals(Buffer.from(text)) || bytes.length > 64 * 1024)
    throw new Error("Unsupported legacy service definition");
  let section = "";
  const entries = new Map<string, string>();
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1);
      if (!Object.hasOwn(allowedLegacyDirectives, section))
        throw new Error("Unsupported legacy service definition");
      continue;
    }
    addLegacyDirective(entries, section, line);
  }
  return entries;
}

function parseLegacyDefinition(bytes: Buffer): { node: string; agent: string } {
  const entries = readLegacyEntries(bytes);
  requireProperties(
    entries,
    { "Service.Type": "simple", "Service.Restart": "always", "Install.WantedBy": "default.target" },
    "Unsupported legacy service definition",
  );
  const cwd = entries.get("Service.WorkingDirectory");
  if (cwd && cwd !== "%h" && !isSafeAbsolutePath(cwd))
    throw new Error("Unsupported legacy service definition");
  return parseLegacyCommand(entries.get("Service.ExecStart"));
}

function parseLegacyCommand(value: string | undefined): { node: string; agent: string } {
  const start = value?.split('"');
  if (start?.length !== 5 || start[0] !== "" || start[2] !== " " || start[4] !== " run")
    throw new Error("Unsupported legacy service definition");
  const node = start[1] ?? "",
    agent = start[3] ?? "";
  if (
    !isSafeAbsolutePath(node) ||
    !isSafeAbsolutePath(agent) ||
    basename(node) !== "node" ||
    basename(agent) !== "ssh-mcp-pro-agent"
  )
    throw new Error("Unsupported legacy service definition");
  return { node, agent };
}

function checkLegacyProcess(
  evidence: SystemdLegacyEvidence,
  pid: number,
  group: string,
  command: { node: string; agent: string },
) {
  const processInfo = evidence.readProcess(pid);
  const executable = evidence.resolveExecutable(command.node);
  const agentEntry = evidence.resolveExecutable(command.agent);
  if (
    processInfo.uid !== evidence.uid ||
    processInfo.membership !== "0::" + group ||
    processInfo.executable !== executable ||
    JSON.stringify(processInfo.argv) !== JSON.stringify([command.node, command.agent, "run"]) ||
    !agentEntry.endsWith("/ssh-mcp-pro/dist/agent-bin.js")
  )
    throw new Error("Cannot establish legacy agent process identity");
  const pids = evidence.readGroup(group);
  if (pids.length !== 1 || pids[0] !== pid) throw new Error("Legacy unit has additional processes");
  return { executable, agentEntry };
}

/** Read-only, deliberately narrow preflight for the installer-created user unit.
 * A matching snapshot is not proof that no other agent exists outside this cgroup,
 * nor that the legacy package has been backed up. Never stops or edits services.
 */
export function captureSystemdLegacy(evidence: SystemdLegacyEvidence) {
  const initial = parseSystemdProperties(evidence.show("user"));
  requireProperties(
    initial,
    {
      Id: basename(evidence.expectedFragment),
      LoadState: "loaded",
      ActiveState: "active",
      SubState: "running",
      Type: "simple",
      FragmentPath: evidence.expectedFragment,
      DropInPaths: "",
      NeedDaemonReload: "no",
      KillMode: "control-group",
      Delegate: "no",
      ExitType: "main",
      SendSIGKILL: "yes",
    },
    "Unsupported or ambiguous legacy user service",
  );
  requireProperties(
    parseSystemdProperties(evidence.show("system")),
    { LoadState: "not-found", ActiveState: "inactive" },
    "A system agent service exists",
  );
  const enabled = initial.get("UnitFileState");
  if (enabled !== "enabled" && enabled !== "disabled")
    throw new Error("Unsupported legacy service enablement");
  const mainPid = Number(initial.get("MainPID"));
  const invocationId = initial.get("InvocationID") ?? "";
  const controlGroup = initial.get("ControlGroup") ?? "";
  if (
    !Number.isSafeInteger(mainPid) ||
    mainPid < 1 ||
    !/^[a-f0-9]{32}$/u.test(invocationId) ||
    !isSafeAbsolutePath(controlGroup) ||
    !controlGroup.startsWith("/user.slice/") ||
    !controlGroup.endsWith("/" + basename(evidence.expectedFragment))
  )
    throw new Error("Invalid legacy service ownership evidence");
  const definition = evidence.readDefinition(evidence.expectedFragment);
  const command = parseLegacyDefinition(definition);
  evidence.assertPrivateEnrollment();
  const runtime = checkLegacyProcess(evidence, mainPid, controlGroup, command);
  const after = parseSystemdProperties(evidence.show("user"));
  requireProperties(after, Object.fromEntries(initial), "Native service changed during inspection");
  if (!definition.equals(evidence.readDefinition(evidence.expectedFragment)))
    throw new Error("Legacy service definition changed during inspection");
  return {
    legacy: {
      platform: "systemd-user" as const,
      definition: definition.toString("base64"),
      definitionSha256: createHash("sha256").update(definition).digest("hex"),
      enabled: enabled === "enabled",
    },
    mainPid,
    invocationId,
    controlGroup,
    ...runtime,
  };
}

function readOwnerDefinition(path: string, uid: number, observationOnly = false): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    const entry = lstatSync(path);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== uid ||
      (info.mode & (observationOnly ? 0o002 : 0o022)) !== 0 ||
      info.size < 1 ||
      info.size > 64 * 1024 ||
      entry.ino !== info.ino ||
      entry.dev !== info.dev ||
      realpathSync(path) !== path
    )
      throw new Error("Legacy service definition must be owner controlled");
    const buffer = Buffer.alloc(info.size + 1);
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    if (count !== info.size) throw new Error("Legacy service definition changed during inspection");
    return buffer.subarray(0, count);
  } finally {
    closeSync(fd);
  }
}

export function nativeSystemdLegacyEvidence(
  configPath: string,
  unit = service,
  observationOnly = false,
): SystemdLegacyEvidence {
  if (process.platform !== "linux" || !/^[A-Za-z0-9_.-]+\.service$/u.test(unit))
    throw new Error("Linux user systemd preflight is unavailable");
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0) throw new Error("Expected an unprivileged Linux device user");
  const expectedFragment = join(homedir(), ".config", "systemd", "user", unit);
  return {
    uid,
    expectedFragment,
    show(scope) {
      return execFileSync(
        "/usr/bin/systemctl",
        [
          "--" + scope,
          "show",
          "--no-pager",
          ...properties.map((key) => "--property=" + key),
          "--",
          unit,
        ],
        {
          encoding: "utf8",
          timeout: 5000,
          maxBuffer: 64 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    },
    readDefinition: (path) => readOwnerDefinition(path, uid, observationOnly),
    readProcess(pid) {
      const root = "/proc/" + pid;
      const argv = readFileSync(join(root, "cmdline")).toString("utf8").split("\0");
      if (argv.at(-1) === "") argv.pop();
      return {
        argv,
        executable: realpathSync(join(root, "exe")),
        membership: readFileSync(join(root, "cgroup"), "utf8").trim(),
        uid: lstatSync(root).uid,
      };
    },
    readGroup(group) {
      const root = join("/sys/fs/cgroup", group);
      if (readdirSync(root, { withFileTypes: true }).some((entry) => entry.isDirectory()))
        throw new Error("Nested legacy cgroup");
      return readFileSync(join(root, "cgroup.procs"), "utf8").trim().split(/\s+/u).map(Number);
    },
    resolveExecutable(path) {
      const target = realpathSync(path);
      const info = lstatSync(target);
      if (
        !info.isFile() ||
        ![0, uid].includes(info.uid) ||
        (info.mode & (observationOnly ? 0o002 : 0o022)) !== 0
      )
        throw new Error("Legacy executable is not owner controlled");
      return target;
    },
    assertPrivateEnrollment() {
      const config = resolve(configPath);
      assertPrivateSupervisorPaths([
        ...(!observationOnly ? [{ path: dirname(config), kind: "directory" as const }] : []),
        { path: config, kind: "file" },
      ]);
    },
  };
}

/** Does not expose native service contents or local executable paths. */
export function inspectSystemdMigration(configPath: string) {
  const snapshot = captureSystemdLegacy(nativeSystemdLegacyEvidence(configPath));
  return {
    platform: "systemd-user",
    service: "loaded_and_running",
    enabled: snapshot.legacy.enabled,
    definitionSha256: snapshot.legacy.definitionSha256,
    legacyOwnership: "current_cgroup_only",
    legacyPackageBackup: "not_verified",
    migration: "not_performed",
  };
}

/** Explicit local preservation step; never changes the installed package or unit. */
export function backupSystemdMigration(configPath: string) {
  const config = resolve(configPath);
  const evidence = nativeSystemdLegacyEvidence(config);
  const snapshot = captureSystemdLegacy(evidence);
  const enrollment = readSupervisorEnrollment(config);
  const binding = {
    deviceId: enrollment.deviceId,
    enrollmentFingerprint: enrollment.fingerprint,
    definitionSha256: snapshot.legacy.definitionSha256,
  };
  const result = preserveLegacyPackage(
    join(dirname(config), "legacy-backup"),
    snapshot.executable,
    snapshot.agentEntry,
    binding,
  );
  const after = captureSystemdLegacy(evidence);
  if (
    after.invocationId !== snapshot.invocationId ||
    after.legacy.definitionSha256 !== binding.definitionSha256 ||
    after.executable !== snapshot.executable ||
    after.agentEntry !== snapshot.agentEntry ||
    readSupervisorEnrollment(config, enrollment.deviceId).fingerprint !==
      binding.enrollmentFingerprint
  )
    throw new Error("Legacy service or enrollment changed during package preservation");
  return {
    platform: "systemd-user",
    deviceId: enrollment.deviceId,
    version: result.version,
    sha256: result.sha256,
    files: result.files,
    bytes: result.bytes,
    legacyPackageBackup: "verified",
    legacyOwnership: "current_cgroup_only",
    migration: "not_performed",
  };
}
