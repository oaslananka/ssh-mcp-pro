import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, vi } from "vitest";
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
  verifyReconstructed: vi.fn(),
  readPrivate: vi.fn(),
  verifyAttestation: vi.fn(),
  delay: vi.fn(),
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
  readLegacyPrivateFile: native.readPrivate,
}));

vi.mock("../../src/remote/agent-legacy-reconstruction.js", () => ({
  verifyReconstructedLegacy: native.verifyReconstructed,
}));
vi.mock("../../src/remote/agent-update-attestation.js", async (original) => ({
  ...(await original<typeof import("../../src/remote/agent-update-attestation.js")>()),
  verifyRetainedReleaseAttestation: native.verifyAttestation,
}));
vi.mock("node:timers/promises", async (original) => ({
  ...(await original<typeof import("node:timers/promises")>()),
  setTimeout: native.delay,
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
function fixture(reconstruction = false) {
  root = mkdtempSync(join(tmpdir(), "ssh-native-adapter-"));
  const config = join(root, "agent.json");
  const fragment = join(root, unit);
  const group = "/user.slice/" + root.split("/").at(-1) + "/" + unit;
  const stage = join(root, "updates", baseline.version, "agent.mjs");
  const backup = join(root, reconstruction ? "legacy-reconstruction" : "legacy-backup");
  const node = join(backup, "node");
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
  const verify = vi.fn(async () => {});
  native.verifyReconstructed.mockReturnValue({
    version: "1.19.3",
    sha256: "e".repeat(64),
    releaseSha256: "1".repeat(64),
    sourceSha: "2".repeat(40),
  });
  native.readPrivate.mockReturnValue(Buffer.from(JSON.stringify({ fixture: "attestation" })));
  native.verifyAttestation.mockResolvedValue(undefined);
  native.delay.mockResolvedValue(undefined);
  const deps = createSystemdMigrationDependencies(
    config,
    device,
    baseline,
    unit,
    verify,
    scan,
    reconstruction,
  );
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
    node,
    backup,
    verify,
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

export { native, device, unit, baseline, oldNode, oldEntry, original, fixture, journalReady };
