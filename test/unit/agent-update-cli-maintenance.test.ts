import { createHash } from "node:crypto";
import { resolve, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { runAgentUpdateCommand } from "../../src/remote/agent-update-release.js";

const deps = vi.hoisted(() => ({
  inspect: vi.fn(),
  backup: vi.fn(),
  recover: vi.fn(),
  refresh: vi.fn(),
  recoverWindows: vi.fn(),
  recoverPrecutover: vi.fn(),
  recoverDisabledOriginal: vi.fn(),
  migrateLinux: vi.fn(),
  migrateWindows: vi.fn(),
  inspectWindows: vi.fn(),
  record: vi.fn(),
  status: vi.fn(),
  auto: vi.fn(),
  setAuto: vi.fn(),
  retained: vi.fn(),
  reconstruct: vi.fn(),
  linuxTools: vi.fn(),
  windowsTools: vi.fn(),
  secure: vi.fn(),
  exists: vi.fn(),
  discover: vi.fn(),
  fetchAsset: vi.fn(),
  retain: vi.fn(),
  inspectStage: vi.fn(),
  enrollment: vi.fn(),
  privatePaths: vi.fn(),
  installLinux: vi.fn(),
  installWindows: vi.fn(),
  controller: vi.fn(),
  buildTask: vi.fn(),
  verifyAttestation: vi.fn(),
  attestationSupport: vi.fn(),
}));
vi.mock("../../src/remote/agent-windows-owner-recovery.js", () => ({
  prepareWindowsOwnerRecovery: deps.recoverWindows,
}));
vi.mock("../../src/remote/agent-systemd-owner-recovery.js", () => ({
  prepareSystemdOwnerRecovery: deps.recover,
}));
vi.mock("../../src/remote/agent-systemd-refresh.js", () => ({
  refreshSystemdSupervisor: deps.refresh,
}));
vi.mock("../../src/remote/agent-systemd-migration-preflight.js", () => ({
  inspectSystemdMigration: deps.inspect,
  backupSystemdMigration: deps.backup,
}));
vi.mock("../../src/remote/agent-systemd-migration-native.js", () => ({
  migrateSystemdUserService: deps.migrateLinux,
}));
vi.mock("../../src/remote/agent-windows-migration-native.js", () => ({
  inspectWindowsLegacyMigration: deps.inspectWindows,
  migrateWindowsLegacyTask: deps.migrateWindows,
  recoverWindowsPrecutoverMigration: deps.recoverPrecutover,
  recoverWindowsDisabledOriginalMigration: deps.recoverDisabledOriginal,
}));
vi.mock("../../src/remote/agent-native-migration-record.js", () => ({
  readNativeMigrationRecord: deps.record,
}));
vi.mock("../../src/remote/agent-update-status.js", () => ({ readAgentUpdateStatus: deps.status }));
vi.mock("../../src/remote/agent-auto-update-preference.js", () => ({
  automaticUpdateEnabled: deps.auto,
  setAutomaticUpdate: deps.setAuto,
}));
vi.mock("../../src/remote/agent-legacy-reconstruction.js", () => ({
  verifyReconstructedLegacy: deps.retained,
  prepareReconstructedLegacy: deps.reconstruct,
}));
vi.mock("../../src/remote/agent-trusted-linux-tools.js", () => ({
  createLinuxReconstructionTools: deps.linuxTools,
  systemGhAttestationCommand: vi.fn(),
}));
vi.mock("../../src/remote/agent-trusted-windows-tools.js", () => ({
  createWindowsReconstructionTools: deps.windowsTools,
  windowsGhAttestationCommand: vi.fn(),
}));
vi.mock("../../src/remote/agent-systemd-enrollment-repair.js", () => ({
  secureExistingSystemdEnrollment: deps.secure,
}));
vi.mock("../../src/remote/agent-runtime-release.js", () => ({
  pathExists: deps.exists,
  discoverRelease: deps.discover,
  stageAgentRuntimeUpdate: vi.fn(),
}));
vi.mock("../../src/remote/agent-update-http.js", () => ({
  fetchGitHubReleaseAsset: deps.fetchAsset,
  fetchMetadata: vi.fn(),
  fetchBounded: vi.fn(),
}));
vi.mock("../../src/remote/agent-update-stage.js", () => ({
  retainVerifiedRuntime: deps.retain,
  inspectStagedRuntime: deps.inspectStage,
}));
vi.mock("../../src/remote/agent-supervisor-enrollment.js", () => ({
  readSupervisorEnrollment: deps.enrollment,
}));
vi.mock("../../src/remote/agent-supervisor-permissions.js", () => ({
  assertPrivateSupervisorPaths: deps.privatePaths,
}));
vi.mock("../../src/remote/agent-systemd-install.js", () => ({
  installFreshSystemdSupervisor: deps.installLinux,
}));
vi.mock("../../src/remote/agent-windows-install.js", () => ({
  createWindowsTaskController: deps.controller,
  installFreshWindowsSupervisor: deps.installWindows,
}));
vi.mock("../../src/remote/agent-windows-supervisor.js", () => ({
  buildWindowsTaskHost: deps.buildTask,
}));
vi.mock("../../src/remote/agent-update-attestation.js", () => ({
  verifyPublicReleaseAttestation: deps.verifyAttestation,
  captureVerifiedReleaseAttestation: vi.fn(),
  assertAttestationSupport: deps.attestationSupport,
}));

const config = resolve("fixture", "agent.json");
const version = "1.19.3";
const device = "agt_fixture";
const lease = "12345678-1234-4234-8234-123456789abc";
const baseline = {
  kind: "staged" as const,
  version: "1.20.0",
  sha256: "a".repeat(64),
  sourceSha: "b".repeat(40),
};
const stage = { ...baseline, runtimePath: join(dirname(config), "updates", "agent.mjs") };
const installed = { service: "connected", version: baseline.version, automaticUpdates: true };
const run = (...argv: string[]) => runAgentUpdateCommand(["update", ...argv], version, config);
const enrollment = { deviceId: device, fingerprint: "c".repeat(64) };
beforeEach(() => {
  vi.resetAllMocks();
  deps.enrollment.mockReturnValue(enrollment);
  deps.exists.mockImplementation((path: string) => path.endsWith("legacy-reconstruction"));
  deps.retained.mockReturnValue({ version, sha256: "d".repeat(64) });
  deps.discover.mockResolvedValue({
    ...baseline,
    offeredVersion: baseline.version,
    tag: "fixture",
    filename: "agent.mjs",
    size: 7,
  });
  deps.fetchAsset.mockResolvedValue(Buffer.from("fixture"));
  deps.retain.mockResolvedValue(stage);
  deps.inspectStage.mockResolvedValue(stage);
  deps.auto.mockReturnValue(false);
  deps.setAuto.mockImplementation((_path, automaticUpdates) => ({
    automaticUpdates,
    activation: "not_performed",
  }));
  deps.migrateLinux.mockResolvedValue({ migration: "migrated" });
  deps.migrateWindows.mockResolvedValue({ migration: "migrated", automaticUpdates: true });
  deps.installLinux.mockImplementation(async (_path, _id, _baseline, enable) => {
    enable();
    return installed;
  });
  deps.installWindows.mockResolvedValue(installed);
  deps.controller.mockReturnValue({ inspect: vi.fn(() => null), assertNoKnownAgents: vi.fn() });
  deps.buildTask.mockReturnValue({ execute: "powershell.exe", arguments: "fixture" });
  vi.stubEnv("SystemRoot", "C:\\Windows");
});
afterEach(() => vi.unstubAllEnvs());
test("auto-preflight proves releases can be verified here without enabling or staging", async () => {
  deps.discover.mockResolvedValue({
    ...baseline,
    offeredVersion: baseline.version,
    tag: "fixture",
    filename: "agent.mjs",
    size: 7,
    sha256: createHash("sha256").update("fixture").digest("hex"),
  });
  expect(await run("auto-preflight")).toMatchObject({
    runtimeProvenance: "verified",
    activation: "not_performed",
  });
  expect(deps.verifyAttestation).toHaveBeenCalledTimes(1);
  expect(deps.setAuto).not.toHaveBeenCalled();
  expect(deps.retain).not.toHaveBeenCalled();
});
test("auto-preflight downloads nothing when the GitHub CLI cannot verify attestations", async () => {
  deps.attestationSupport.mockRejectedValue(new Error("gh missing"));
  await expect(run("auto-preflight")).rejects.toThrow("gh missing");
  expect(deps.discover).not.toHaveBeenCalled();
  expect(deps.fetchAsset).not.toHaveBeenCalled();
});
test("local status and opt-in preferences never imply a connection or activation", async () => {
  deps.status.mockReturnValue({ connection: "not_verified", deviceId: device });
  expect(await run("status")).toEqual({ connection: "not_verified", deviceId: device });
  expect(deps.status).toHaveBeenCalledWith(config, version);
  expect(await run("auto-status")).toEqual({ automaticUpdates: false, channel: "stable" });
  expect(await run("auto-enable")).toEqual({ automaticUpdates: true, activation: "not_performed" });
  expect(await run("auto-disable")).toEqual({
    automaticUpdates: false,
    activation: "not_performed",
  });
  expect(deps.setAuto.mock.calls).toEqual([
    [config, true],
    [config, false],
  ]);
  deps.record.mockReturnValue({
    deviceId: device,
    phase: "recovery_required",
    recoveryFrom: "trial_stopping",
    legacy: { platform: "windows-task" },
    baseline,
  });
  expect(await run("migration-status")).toEqual({
    deviceId: device,
    phase: "recovery_required",
    recoveryFrom: "trial_stopping",
    platform: "windows-task",
    baseline,
    serviceState: "not_verified",
  });
});
test("maintenance commands require explicit exact arguments before touching native services", async () => {
  for (const args of [
    ["recover-systemd", "--force", lease],
    ["upgrade-systemd", version],
    ["upgrade-windows", "--maintenance", "latest"],
    ["migrate-systemd", "--maintenance", device],
    ["auto-enable", "extra"],
    ["unknown"],
  ]) {
    await expect(run(...args)).rejects.toThrow(/Usage:/);
  }
  expect(deps.recover).not.toHaveBeenCalled();
  expect(deps.migrateLinux).not.toHaveBeenCalled();
  expect(deps.migrateWindows).not.toHaveBeenCalled();
  expect(deps.setAuto).not.toHaveBeenCalled();
  await run("recover-systemd", "--maintenance", lease);
  expect(deps.recover).toHaveBeenCalledWith(config, lease);
  await run(
    "migrate-systemd",
    "--maintenance",
    device,
    baseline.version,
    baseline.sha256,
    baseline.sourceSha,
  );
  expect(deps.migrateLinux).toHaveBeenCalledWith(config, device, baseline);
  await run("inspect-systemd");
  await run("backup-systemd");
  await run("reconstruction-status");
  expect(deps.inspect).toHaveBeenCalledWith(config);
  expect(deps.backup).toHaveBeenCalledWith(config);
  expect(deps.retained).toHaveBeenCalledWith(config);
});
test("migration preparation verifies staged identity without activating and refuses changed enrollment or existing state", async () => {
  expect(await run("prepare-migration")).toEqual({
    deviceId: device,
    baseline,
    runtimeProvenance: "verified",
    migration: "not_performed",
    nativeOwnership: "not_verified",
  });
  expect(deps.retain).toHaveBeenCalledWith(
    config,
    expect.anything(),
    Buffer.from("fixture"),
    expect.any(Function),
    true,
  );
  expect(deps.setAuto).not.toHaveBeenCalled();
  deps.exists.mockImplementation((path: string) => path.endsWith("migration"));
  await expect(run("prepare-migration")).rejects.toThrow("Existing native migration record");
  deps.exists.mockImplementation((path: string) => path.endsWith("supervisor"));
  await expect(run("prepare-migration")).rejects.toThrow("Existing supervisor state");
  deps.exists.mockReturnValue(false);
  deps.enrollment
    .mockReturnValueOnce(enrollment)
    .mockReturnValueOnce({ ...enrollment, fingerprint: "0".repeat(64) });
  await expect(run("prepare-migration")).rejects.toThrow("Enrollment identity changed");
  deps.retain.mockImplementationOnce(async () => {
    deps.exists.mockImplementation((path: string) => path.endsWith("supervisor"));
    return stage;
  });
  await expect(run("prepare-migration")).rejects.toThrow("appeared during migration preparation");
});
test("owner Linux upgrade verifies tools first and never opts in after a rolled-back migration", async () => {
  deps.migrateLinux.mockResolvedValueOnce({ migration: "rolled_back" });
  expect(await run("upgrade-systemd", "--maintenance", version)).toEqual({
    migration: "rolled_back",
    automaticUpdates: false,
    fallback: "reconstructed",
  });
  expect(deps.linuxTools).toHaveBeenCalledBefore(deps.secure);
  expect(deps.migrateLinux).toHaveBeenCalledWith(config, device, baseline, true);
  expect(deps.setAuto).not.toHaveBeenCalled();
  expect(await run("upgrade-systemd", "--maintenance", version)).toMatchObject({
    migration: "migrated",
    automaticUpdates: true,
  });
  expect(deps.setAuto).toHaveBeenCalledWith(config, true);
  deps.retained.mockReturnValueOnce({ version: "1.18.0" });
  await expect(run("upgrade-systemd", "--maintenance", version)).rejects.toThrow(
    "Retained fallback version",
  );
});
test("owner Windows upgrade inspects native task before choosing the verified fallback", async () => {
  expect(await run("upgrade-windows", "--maintenance", version)).toEqual({
    migration: "migrated",
    automaticUpdates: true,
  });
  expect(deps.inspectWindows).toHaveBeenCalledBefore(deps.retained);
  expect(deps.migrateWindows).toHaveBeenCalledWith(config, version, baseline);
  deps.retained.mockReturnValueOnce({ version: "1.18.0" });
  await expect(run("upgrade-windows", "--maintenance", version)).rejects.toThrow(
    "Retained fallback version",
  );
  expect(deps.migrateWindows).toHaveBeenCalledTimes(1);
});
test.skipIf(process.platform !== "linux")(
  "fresh Linux CLI reports the installer result, not staged verification alone",
  async () => {
    expect(await run("install-systemd")).toEqual(installed);
    expect(deps.installLinux).toHaveBeenCalledWith(config, device, baseline, expect.any(Function));
    expect(deps.setAuto).toHaveBeenCalledWith(config, true);
    await expect(run("prepare-windows-task")).rejects.toThrow("requires Windows");
  },
);
test("fresh Windows installation refuses existing tasks before staging", async () => {
  deps.controller.mockReturnValueOnce({
    inspect: () => ({ state: "Running" }),
    assertNoKnownAgents: vi.fn(),
  });
  await expect(run("install-windows")).rejects.toThrow("Existing agent task");
  expect(deps.discover).not.toHaveBeenCalled();
  expect(deps.installWindows).not.toHaveBeenCalled();
});

test("Windows maintenance requires explicit lease confirmation and reports authorization rather than readiness", async () => {
  for (const args of [
    ["recover-windows"],
    ["recover-windows", "--force", lease],
    ["recover-windows", "--maintenance", ""],
    ["recover-windows", "--maintenance", lease, "extra"],
  ]) {
    await expect(run(...args)).rejects.toThrow(/Usage:/);
  }
  expect(deps.recoverWindows).not.toHaveBeenCalled();
  deps.recoverWindows.mockResolvedValue({
    recovery: "authorized",
    leaseId: lease,
    connection: "not_verified",
  });
  expect(await run("recover-windows", "--maintenance", lease)).toEqual({
    recovery: "authorized",
    leaseId: lease,
    connection: "not_verified",
  });
  expect(deps.recoverWindows).toHaveBeenCalledWith(config, lease);
  expect(deps.setAuto).not.toHaveBeenCalled();
});
test("historical reconstruction does not accept nonstable versions or unnecessary arguments", async () => {
  for (const args of [
    ["verify-legacy"],
    ["reconstruct-legacy", version, "extra"],
    ["reconstruct-legacy", "latest"],
    ["upgrade-systemd", "--maintenance", ""],
  ]) {
    await expect(run(...args)).rejects.toThrow(/Usage:|non-stable/);
  }
  expect(deps.reconstruct).not.toHaveBeenCalled();
  const tools = { node: "fixture-node", npm: vi.fn() };
  deps.linuxTools.mockReturnValue(tools);
  deps.windowsTools.mockReturnValue(tools);
  deps.reconstruct.mockResolvedValue({ version, fallback: "verified" });
  expect(await run("reconstruct-legacy", version)).toEqual({ version, fallback: "verified" });
  expect(deps.reconstruct).toHaveBeenCalledWith(
    config,
    version,
    expect.objectContaining({ ...tools, acquire: expect.any(Function) }),
  );
  expect(deps.setAuto).not.toHaveBeenCalled();
});
test("migration preparation checks existing updates and a native journal appearing during verification", async () => {
  deps.exists.mockImplementation((path: string) => path.endsWith("updates"));
  await run("prepare-migration");
  expect(deps.privatePaths).toHaveBeenCalledWith([
    { path: join(dirname(config), "updates"), kind: "directory" },
  ]);
  deps.exists.mockReturnValue(false);
  deps.retain.mockImplementationOnce(async () => {
    deps.exists.mockImplementation((path: string) => path.endsWith("migration"));
    return stage;
  });
  await expect(run("prepare-migration")).rejects.toThrow("appeared during migration preparation");
});
test("Windows task preparation rechecks the exact staged artifact before setting preferences", async () => {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  try {
    for (const altered of [{ sha256: "0".repeat(64) }, { sourceSha: "0".repeat(40) }]) {
      deps.inspectStage.mockResolvedValueOnce({ ...stage, ...altered });
      await expect(run("prepare-windows-task")).rejects.toThrow(
        "Prepared runtime identity changed",
      );
    }
    expect(deps.setAuto).not.toHaveBeenCalled();
    expect(await run("prepare-windows-task")).toMatchObject({
      deviceId: device,
      version: baseline.version,
      baseline,
      automaticUpdates: true,
      activation: "not_performed",
    });
    expect(await run("install-windows")).toEqual(installed);
    expect(deps.installWindows).toHaveBeenCalledWith(
      config,
      device,
      baseline,
      expect.objectContaining({ execute: "powershell.exe", arguments: "fixture" }),
      expect.any(Function),
      expect.anything(),
    );
    vi.stubEnv("SystemRoot", undefined);
    await expect(run("prepare-windows-task")).rejects.toThrow("requires Windows");
  } finally {
    Object.defineProperty(process, "platform", original);
  }
});

test("early Windows migration retry requires explicit maintenance and the original installed version", async () => {
  deps.recoverPrecutover.mockResolvedValue({ migration: "migrated" });
  await expect(
    runAgentUpdateCommand(
      ["update", "recover-windows-migration", "--maintenance", "1.20.1"],
      "1.27.0",
      config,
    ),
  ).resolves.toEqual({ migration: "migrated" });
  expect(deps.recoverPrecutover).toHaveBeenCalledWith(config, "1.20.1");
  for (const argv of [
    ["update", "recover-windows-migration"],
    ["update", "recover-windows-migration", "1.20.1"],
    ["update", "recover-windows-migration", "--maintenance", "bad"],
    ["update", "recover-windows-migration", "--maintenance", "1.20.1", "extra"],
  ])
    await expect(runAgentUpdateCommand(argv, "1.27.0", config)).rejects.toThrow(/usage/i);
  expect(deps.recoverPrecutover).toHaveBeenCalledTimes(1);
});

test("later Windows recovery has a separate explicit maintenance command", async () => {
  deps.recoverDisabledOriginal.mockResolvedValue({ migration: "migrated" });
  const command = "recover-windows-disabled-migration";
  await expect(
    runAgentUpdateCommand(["update", command, "--maintenance", "1.20.1"], "1.28.1", config),
  ).resolves.toEqual({ migration: "migrated" });
  expect(deps.recoverDisabledOriginal).toHaveBeenCalledWith(config, "1.20.1");
  expect(deps.recoverPrecutover).not.toHaveBeenCalled();
  for (const argv of [
    ["update", command],
    ["update", command, "1.20.1"],
    ["update", command, "--maintenance", "bad"],
    ["update", command, "--maintenance", "1.20.1", "extra"],
  ]) {
    await expect(runAgentUpdateCommand(argv, "1.28.1", config)).rejects.toThrow(/usage/i);
  }
  expect(deps.recoverDisabledOriginal).toHaveBeenCalledTimes(1);
  await runAgentUpdateCommand(
    ["update", "recover-windows-restart-policy", "--maintenance", "1.20.1"],
    "1.34.3",
    config,
  );
  expect(deps.recoverDisabledOriginal).toHaveBeenLastCalledWith(config, "1.20.1", true);
});

test("routes supervisor refresh to one exact maintenance version", async () => {
  await runAgentUpdateCommand(
    ["update", "refresh-systemd", "--maintenance", "1.40.8"],
    "1.40.8",
    "agent.json",
  );
  expect(deps.refresh).toHaveBeenCalledWith("agent.json", "1.40.8");
  await expect(
    runAgentUpdateCommand(["update", "refresh-systemd", "--maintenance"], "1.40.8", "agent.json"),
  ).rejects.toThrow(/Usage/);
});
