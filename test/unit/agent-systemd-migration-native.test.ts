import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  createSystemdMigrationDependencies,
  journalReady,
} from "../../src/remote/agent-systemd-migration-native.js";
import { buildSystemdTrialDefinition } from "../../src/remote/agent-systemd-migration.js";

const native = vi.hoisted(() => ({
  exec: vi.fn(),
  journal: vi.fn(),
  evidence: vi.fn(),
  enrollment: vi.fn(),
  configSelection: vi.fn(),
  verifyStage: vi.fn(),
  inspectStage: vi.fn(),
  trustedGh: vi.fn(),
  verifyBackup: vi.fn(),
  verifySource: vi.fn(),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFileSync: native.exec,
  spawnSync: native.journal,
}));
vi.mock("../../src/remote/agent-systemd-migration-preflight.js", async (original) => ({
  ...(await original<typeof import("../../src/remote/agent-systemd-migration-preflight.js")>()),
  nativeSystemdLegacyEvidence: native.evidence,
}));
vi.mock("../../src/remote/agent-supervisor-enrollment.js", () => ({
  readSupervisorEnrollment: native.enrollment,
}));
vi.mock("../../src/remote/agent-systemd-enrollment-repair.js", () => ({
  assertConfigSelection: native.configSelection,
}));
vi.mock("../../src/remote/agent-supervisor-store.js", () => ({
  verifyStagedReference: native.verifyStage,
}));
vi.mock("../../src/remote/agent-update-stage.js", () => ({
  inspectStagedRuntime: native.inspectStage,
}));
vi.mock("../../src/remote/agent-trusted-linux-tools.js", () => ({
  assertTrustedSystemGh: native.trustedGh,
  systemGhAttestationCommand: vi.fn(),
}));
vi.mock("../../src/remote/agent-legacy-package-backup.js", async (original) => ({
  ...(await original<typeof import("../../src/remote/agent-legacy-package-backup.js")>()),
  verifyLegacyPackage: native.verifyBackup,
  verifyLegacySource: native.verifySource,
}));

const device = "agt_fixture";
const unit = "ssh-mcp-pro-agent.service";
const baseline = {
  kind: "staged" as const,
  version: "1.20.0",
  sha256: "a".repeat(64),
  sourceSha: "b".repeat(40),
};
const oldNode = "/opt/node/bin/node";
const oldAgent = "/opt/node/bin/ssh-mcp-pro-agent";
const oldEntry = "/opt/node/lib/node_modules/ssh-mcp-pro/dist/agent-bin.js";
const original = Buffer.from(
  '[Service]\nType=simple\nExecStart="' +
    oldNode +
    '" "' +
    oldAgent +
    '" run\nRestart=always\n[Install]\nWantedBy=default.target\n',
);
let root: string | undefined;
beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});
function fixture() {
  root = mkdtempSync(join(tmpdir(), "ssh-native-adapter-"));
  const config = join(root, "agent.json");
  const fragment = join(root, unit);
  const group = "/user.slice/" + root.split("/").at(-1) + "/" + unit;
  const stage = join(root, "updates", baseline.version, "agent.mjs");
  const node = join(root, "legacy-backup", "node");
  writeFileSync(config, "{}", { mode: 0o600 });
  writeFileSync(fragment, original, { mode: 0o600 });
  mkdirSync(dirname(stage), { recursive: true, mode: 0o700 });
  writeFileSync(stage, "fixture", { mode: 0o600 });
  const props = {
    Id: unit,
    LoadState: "loaded",
    ActiveState: "active",
    SubState: "running",
    Type: "simple",
    FragmentPath: fragment,
    DropInPaths: "",
    UnitFileState: "enabled",
    NeedDaemonReload: "no",
    MainPID: "123",
    InvocationID: "c".repeat(32),
    ControlGroup: group,
    KillMode: "control-group",
    Delegate: "no",
    ExitType: "main",
    SendSIGKILL: "yes",
  };
  const opposite = { LoadState: "not-found", ActiveState: "inactive" };
  const evidence = {
    uid: 1000,
    expectedFragment: fragment,
    show: vi.fn((scope: string) =>
      Object.entries(scope === "user" ? props : opposite)
        .map(([key, value]) => key + "=" + value)
        .join("\n"),
    ),
    readDefinition: vi.fn((path: string) => readFileSync(path)),
    readProcess: vi.fn((_pid: number) => ({
      uid: 1000,
      executable: oldNode,
      membership: "0::" + group,
      argv: [oldNode, oldAgent, "run"],
    })),
    readGroup: vi.fn(() => [123]),
    resolveExecutable: vi.fn((path: string) => (path === oldAgent ? oldEntry : oldNode)),
    assertPrivateEnrollment: vi.fn(),
  };
  native.evidence.mockReturnValue(evidence);
  native.enrollment.mockReturnValue({ deviceId: device, fingerprint: "d".repeat(64) });
  native.verifyStage.mockResolvedValue({ runtimePath: stage });
  native.inspectStage.mockResolvedValue({ ...baseline, runtimePath: stage });
  native.verifyBackup.mockReturnValue({ version: "1.19.3", sha256: "e".repeat(64) });
  native.exec.mockReturnValue("");
  const scan = vi.fn();
  const deps = createSystemdMigrationDependencies(config, device, baseline, unit, vi.fn(), scan);
  const trial = buildSystemdTrialDefinition(config, node, stage, device, baseline);
  const snapshot = deps.inspect();
  function stopped() {
    Object.assign(props, { ActiveState: "inactive", MainPID: "0", ControlGroup: "" });
  }
  function runningTrial() {
    Object.assign(props, {
      ActiveState: "active",
      MainPID: "456",
      InvocationID: "f".repeat(32),
      ControlGroup: group,
    });
    evidence.readProcess.mockReturnValue({
      uid: 1000,
      executable: node,
      membership: "0::" + group,
      argv: [
        node,
        stage,
        "supervise-systemd",
        device,
        baseline.version,
        baseline.sha256,
        baseline.sourceSha,
      ],
    });
    native.journal.mockReturnValue({
      status: 0,
      stderr: "",
      stdout: JSON.stringify({
        _SYSTEMD_USER_UNIT: unit,
        _SYSTEMD_INVOCATION_ID: props.InvocationID,
        _PID: "456",
        _UID: "1000",
        MESSAGE: "Supervisor: ready",
      }),
    });
  }
  return {
    config,
    fragment,
    group,
    props,
    opposite,
    evidence,
    stage,
    trial,
    snapshot,
    deps,
    scan,
    stopped,
    runningTrial,
  };
}

test.skipIf(process.platform !== "linux")(
  "native adapter keeps definition and enrollment bound through stop, replace, start and journal readiness",
  async () => {
    const f = fixture();
    f.deps.assertFresh();
    f.deps.assertOtherAgentsAbsent(123);
    expect(f.scan).toHaveBeenCalledWith(1000, 123);
    const backup = await f.deps.verifyBackup(f.snapshot);
    expect(backup.version).toBe("1.19.3");
    await f.deps.verifyOriginal(f.snapshot, backup.sha256);
    expect(native.verifySource).toHaveBeenCalledWith(
      expect.stringContaining("legacy-backup"),
      oldNode,
      oldEntry,
      {
        deviceId: device,
        enrollmentFingerprint: "d".repeat(64),
        definitionSha256: f.snapshot.legacy.definitionSha256,
      },
      backup.sha256,
    );
    await f.deps.verifyTarget(baseline);
    await f.deps.assertTargetUnchanged(baseline, f.stage);
    f.deps.assertUnchanged(f.snapshot, original);
    f.deps.stop("legacy", f.snapshot, original);
    expect(native.exec).toHaveBeenLastCalledWith(
      "/usr/bin/systemctl",
      ["--user", "--no-pager", "stop", "--", unit],
      expect.anything(),
    );
    f.stopped();
    f.deps.assertStopped(f.snapshot);
    f.deps.replace(original, f.trial);
    expect(readFileSync(f.fragment)).toEqual(f.trial);
    f.deps.replace(original, f.trial);
    f.deps.start();
    expect(native.exec).toHaveBeenLastCalledWith(
      "/usr/bin/systemctl",
      ["--user", "--no-pager", "start", "--", unit],
      expect.anything(),
    );
    f.runningTrial();
    await f.deps.confirm("trial", f.snapshot);
    expect(native.journal).toHaveBeenCalledWith(
      "/usr/bin/journalctl",
      expect.arrayContaining(["_SYSTEMD_INVOCATION_ID=" + "f".repeat(32), "_PID=456", "_UID=1000"]),
      expect.anything(),
    );
    f.deps.stop("trial", f.snapshot, f.trial);
    f.stopped();
    f.deps.replace(f.trial, original);
    expect(readFileSync(f.fragment)).toEqual(original);
  },
);

test.skipIf(process.platform !== "linux")(
  "native adapter refuses changed stage, enrollment, service invocation and competing system unit",
  async () => {
    const f = fixture();
    await expect(f.deps.confirm("trial", f.snapshot)).rejects.toThrow(
      "Missing selected definition",
    );
    await f.deps.verifyTarget(baseline);
    native.inspectStage.mockResolvedValueOnce({
      ...baseline,
      sha256: "0".repeat(64),
      runtimePath: f.stage,
    });
    await expect(f.deps.assertTargetUnchanged(baseline, f.stage)).rejects.toThrow(
      "Staged migration target changed",
    );
    f.deps.enrollment();
    native.enrollment.mockReturnValueOnce({ deviceId: device, fingerprint: "0".repeat(64) });
    expect(() => f.deps.enrollment()).toThrow("Migration enrollment changed");
    f.props.InvocationID = "0".repeat(32);
    expect(() => f.deps.stop("legacy", f.snapshot, original)).toThrow(
      "Legacy invocation changed before stop",
    );
    expect(() => f.deps.assertStopped(f.snapshot)).toThrow("Native service exit is uncertain");
    expect(native.exec).not.toHaveBeenCalled();
    f.stopped();
    writeFileSync(f.fragment, "foreign definition");
    expect(() => f.deps.replace(original, f.trial)).toThrow("Native service definition changed");
    expect(() => f.deps.start()).toThrow("Unrecognized native service definition");
    writeFileSync(f.fragment, f.trial);
    f.opposite.LoadState = "loaded";
    expect(() => f.deps.start()).toThrow("A system agent service exists");
    expect(native.exec).not.toHaveBeenCalled();
    f.runningTrial();
    f.evidence.readProcess.mockReturnValueOnce({
      uid: 999,
      executable: oldNode,
      membership: "wrong",
      argv: [],
    });
    await expect(f.deps.confirm("trial", f.snapshot)).rejects.toThrow(
      "Trial service process identity mismatch",
    );
    f.stopped();
    await expect(f.deps.confirm("trial", f.snapshot)).rejects.toThrow(
      "Native service stopped before readiness",
    );
  },
);

test("journal proof requires exact current invocation, process, user and ready message", () => {
  const current = { pid: 456, id: "f".repeat(32), group: "/fixture" };
  const ready = {
    _SYSTEMD_USER_UNIT: unit,
    _SYSTEMD_INVOCATION_ID: current.id,
    _PID: "456",
    _UID: "1000",
    MESSAGE: "Supervisor: ready",
  };
  for (const change of [
    { _SYSTEMD_USER_UNIT: "other" },
    { _SYSTEMD_INVOCATION_ID: "old" },
    { _PID: "123" },
    { _UID: "999" },
    { MESSAGE: "Supervisor: connecting" },
  ]) {
    native.journal.mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify({ ...ready, ...change }),
      stderr: "",
    });
    expect(journalReady(unit, current, 1000, "trial", device)).toBe(false);
  }
  native.journal.mockReturnValueOnce({ status: 1, stdout: "", stderr: "" });
  expect(journalReady(unit, current, 1000, "trial", device)).toBe(false);
  native.journal.mockReturnValueOnce({ status: 0, stdout: "", stderr: "" });
  expect(journalReady(unit, current, 1000, "trial", device)).toBe(false);
  native.journal.mockReturnValueOnce({ status: 1, stdout: "", stderr: "permission refused" });
  expect(() => journalReady(unit, current, 1000, "trial", device)).toThrow(
    "Native journal query failed",
  );
  native.journal.mockReturnValueOnce({ error: Error("timeout") });
  expect(() => journalReady(unit, current, 1000, "trial", device)).toThrow("timeout");
  native.journal.mockReturnValueOnce({
    status: 0,
    stdout: JSON.stringify({ ...ready, MESSAGE: "Agent connected: " + device }),
    stderr: "",
  });
  expect(journalReady(unit, current, 1000, "legacy", device)).toBe(true);
});
