import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { installFreshSystemdSupervisor } from "../../src/remote/agent-systemd-install.js";
import {
  installFreshWindowsSupervisor,
  waitForWindowsReadiness,
} from "../../src/remote/agent-windows-install.js";
import { buildSystemdTrialDefinition } from "../../src/remote/agent-systemd-migration.js";

const native = vi.hoisted(() => ({
  exec: vi.fn(),
  evidence: vi.fn(),
  enrollment: vi.fn(),
  trusted: vi.fn(),
  stage: vi.fn(),
  journal: vi.fn(),
  privatePaths: vi.fn(),
  status: vi.fn(),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFileSync: native.exec,
}));
vi.mock("../../src/remote/agent-systemd-migration-preflight.js", async (original) => ({
  ...(await original<typeof import("../../src/remote/agent-systemd-migration-preflight.js")>()),
  nativeSystemdLegacyEvidence: native.evidence,
}));
vi.mock("../../src/remote/agent-supervisor-enrollment.js", () => ({
  readSupervisorEnrollment: native.enrollment,
}));
vi.mock("../../src/remote/agent-trusted-linux-tools.js", () => ({
  assertTrustedSystemGh: native.trusted,
  systemGhAttestationCommand: vi.fn(),
}));
vi.mock("../../src/remote/agent-supervisor-store.js", () => ({
  verifyStagedReference: native.stage,
}));
vi.mock("../../src/remote/agent-systemd-migration-native.js", async (original) => ({
  ...(await original<typeof import("../../src/remote/agent-systemd-migration-native.js")>()),
  journalReady: native.journal,
}));
vi.mock("../../src/remote/agent-supervisor-permissions.js", () => ({
  assertPrivateSupervisorPaths: native.privatePaths,
}));
vi.mock("../../src/remote/agent-windows-status.js", async (original) => ({
  ...(await original<typeof import("../../src/remote/agent-windows-status.js")>()),
  readWindowsSupervisorState: native.status,
}));
const baseline = {
  kind: "staged" as const,
  version: "1.20.0",
  sha256: "a".repeat(64),
  sourceSha: "b".repeat(40),
};
const device = "agt_fixture";
const unit = "ssh-mcp-pro-agent.service";
let root: string | undefined;
beforeEach(() => vi.resetAllMocks());
afterEach(() => {
  vi.useRealTimers();
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});
function linuxFixture() {
  root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-native-install-"));
  const config = join(root, "agent.json");
  const fragment = join(root, "systemd", unit);
  const node = "/fixture/node";
  const stage = "/fixture/agent.mjs";
  const group = "/user.slice/fixture/" + unit;
  const props = {
    LoadState: "not-found",
    ActiveState: "inactive",
    MainPID: "0",
    InvocationID: "",
    ControlGroup: "",
    FragmentPath: "",
    DropInPaths: "",
    UnitFileState: "",
  };
  const opposite = { LoadState: "not-found", ActiveState: "inactive" };
  const uid = process.getuid?.() ?? 1000;
  writeFileSync(config, "fixture", { mode: 0o600 });
  const evidence = {
    uid,
    expectedFragment: fragment,
    show: vi.fn((scope: string) =>
      Object.entries(scope === "user" ? props : opposite)
        .map(([k, v]) => k + "=" + v)
        .join("\n"),
    ),
    assertPrivateEnrollment: vi.fn(),
    resolveExecutable: vi.fn(() => node),
    readProcess: vi.fn(() => ({
      uid,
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
    })),
  };
  native.evidence.mockReturnValue(evidence);
  native.enrollment.mockReturnValue({ deviceId: device, fingerprint: "c".repeat(64) });
  native.stage.mockResolvedValue({ runtimePath: stage });
  native.journal.mockReturnValue(true);
  native.exec.mockImplementation((_command, args: string[]) => {
    if (args[2] === "start")
      Object.assign(props, {
        LoadState: "loaded",
        ActiveState: "active",
        MainPID: "123",
        InvocationID: "d".repeat(32),
        ControlGroup: group,
        FragmentPath: fragment,
        UnitFileState: "enabled",
      });
    return "";
  });
  const auto = vi.fn(),
    scan = vi.fn(),
    verify = vi.fn();
  return {
    config,
    fragment,
    node,
    stage,
    props,
    opposite,
    evidence,
    auto,
    scan,
    run: () => installFreshSystemdSupervisor(config, device, baseline, auto, unit, verify, scan),
  };
}
test.skipIf(process.platform !== "linux")(
  "fresh Linux installation writes the exact verified unit and waits for matching process and journal readiness",
  async () => {
    const f = linuxFixture();
    expect(await f.run()).toEqual({
      service: "connected",
      version: baseline.version,
      automaticUpdates: true,
    });
    expect(readFileSync(f.fragment)).toEqual(
      buildSystemdTrialDefinition(f.config, f.node, f.stage, device, baseline),
    );
    expect(f.scan).toHaveBeenCalledTimes(2);
    expect(f.auto).toHaveBeenCalledBefore(native.exec);
    expect(native.exec.mock.calls.map((call) => call[1][2])).toEqual([
      "daemon-reload",
      "enable",
      "start",
    ]);
    expect(native.journal).toHaveBeenCalledWith(
      unit,
      expect.objectContaining({ pid: 123, id: "d".repeat(32) }),
      f.evidence.uid,
      "trial",
      device,
    );
    expect(readFileSync(f.config, "utf8")).toBe("fixture");
  },
);
test.skipIf(process.platform !== "linux")(
  "fresh Linux installation refuses existing unit, foreign definition, unsafe directory or changed enrollment without starting",
  async () => {
    const f = linuxFixture();
    f.opposite.LoadState = "loaded";
    await expect(f.run()).rejects.toThrow("existing agent service");
    f.opposite.LoadState = "not-found";
    mkdirSync(dirname(f.fragment), { mode: 0o700 });
    writeFileSync(f.fragment, "foreign", { mode: 0o600 });
    await expect(f.run()).rejects.toThrow("Existing native service definition");
    expect(readFileSync(f.fragment, "utf8")).toBe("foreign");
    rmSync(f.fragment);
    chmodSync(dirname(f.fragment), 0o777);
    await expect(f.run()).rejects.toThrow("owner controlled");
    chmodSync(dirname(f.fragment), 0o700);
    native.enrollment
      .mockReturnValueOnce({ deviceId: device, fingerprint: "c".repeat(64) })
      .mockReturnValueOnce({ deviceId: device, fingerprint: "e".repeat(64) });
    await expect(f.run()).rejects.toThrow("Enrollment changed");
    expect(native.exec).not.toHaveBeenCalled();
    expect(f.auto).not.toHaveBeenCalled();
    expect(existsSync(f.fragment)).toBe(false);
  },
);
test.skipIf(process.platform !== "linux")(
  "failed native readiness retains enrollment and unit for explicit local recovery",
  async () => {
    const f = linuxFixture();
    f.evidence.readProcess.mockReturnValueOnce({
      uid: f.evidence.uid,
      executable: "/foreign",
      membership: "wrong",
      argv: [],
    });
    await expect(f.run()).rejects.toThrow(
      "Supervisor installation not confirmed; use local service recovery",
    );
    expect(readFileSync(f.config, "utf8")).toBe("fixture");
    expect(readFileSync(f.fragment)).toEqual(
      buildSystemdTrialDefinition(f.config, f.node, f.stage, device, baseline),
    );
    expect(native.exec.mock.calls.map((call) => call[1][2])).toEqual([
      "daemon-reload",
      "enable",
      "start",
    ]);
  },
);
function windowsFixture() {
  root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-win-install-fixture-"));
  const config = join(root, "agent.json");
  const action = { execute: "powershell.exe", arguments: "fixture" };
  const task = { ...action, principalMatches: true, state: "Running", enginePid: 456 };
  const job = { flags: 0x2000, assigned: 3, pids: [456, 123, 789], consolePids: [] };
  const state = {
    schema: 1,
    deviceId: device,
    baseline,
    jobName: "Local\\ssh-mcp-pro-" + "c".repeat(32),
    phase: "ready",
    pid: 123,
    hostPid: 456,
  };
  const controller = {
    inspect: vi.fn(() => task as typeof task | null),
    assertNoKnownAgents: vi.fn(),
    register: vi.fn(),
    start: vi.fn(),
    inspectJob: vi.fn(() => job),
  };
  native.status.mockReturnValue(state);
  const auto = vi.fn();
  return {
    config,
    action,
    task,
    job,
    state,
    controller,
    auto,
    run: () =>
      installFreshWindowsSupervisor(config, device, baseline, action, auto, controller, 1000),
  };
}
test("fresh Windows setup checks absence twice and confirms exact native job before reporting connected", async () => {
  const f = windowsFixture();
  f.controller.inspect.mockReturnValueOnce(null).mockReturnValueOnce(null);
  expect(await f.run()).toEqual({
    service: "connected",
    version: baseline.version,
    automaticUpdates: true,
  });
  expect(f.controller.assertNoKnownAgents).toHaveBeenCalledTimes(2);
  expect(f.controller.register).toHaveBeenCalledWith(f.action);
  expect(f.controller.register).toHaveBeenCalledBefore(f.controller.start);
  expect(f.controller.inspectJob).toHaveBeenCalledWith(f.state.jobName);
  expect(f.controller.inspect).toHaveBeenCalledTimes(4);
});
test("Windows setup does not replace an existing or newly appeared task", async () => {
  const f = windowsFixture();
  await expect(f.run()).rejects.toThrow("Existing agent task");
  expect(f.auto).not.toHaveBeenCalled();
  f.controller.inspect.mockReturnValueOnce(null);
  await expect(f.run()).rejects.toThrow("Existing agent task");
  expect(f.controller.register).not.toHaveBeenCalled();
  expect(f.controller.start).not.toHaveBeenCalled();
});
test("Windows readiness refuses changed ownership and never treats stale or missing job evidence as a connection", async () => {
  const f = windowsFixture();
  f.controller.inspect.mockReturnValueOnce({ ...f.task, principalMatches: false });
  await expect(
    waitForWindowsReadiness(f.config, device, baseline, f.action, f.controller, 1000),
  ).rejects.toThrow("Native task identity changed");
  vi.useFakeTimers();
  native.status.mockReturnValue({ ...f.state, hostPid: 999 });
  const pending = waitForWindowsReadiness(f.config, device, baseline, f.action, f.controller, 1000);
  const check = expect(pending).rejects.toThrow("enrollment and task are preserved");
  await vi.advanceTimersByTimeAsync(1000);
  await check;
  expect(f.controller.inspectJob).not.toHaveBeenCalled();
  native.status.mockReturnValue(f.state);
  f.controller.inspect
    .mockReturnValueOnce(f.task)
    .mockReturnValueOnce({ ...f.task, enginePid: 999 })
    .mockReturnValue({ ...f.task, enginePid: 999 });
  const changed = waitForWindowsReadiness(f.config, device, baseline, f.action, f.controller, 1000);
  const changedCheck = expect(changed).rejects.toThrow("enrollment and task are preserved");
  await vi.advanceTimersByTimeAsync(1000);
  await changedCheck;
});
