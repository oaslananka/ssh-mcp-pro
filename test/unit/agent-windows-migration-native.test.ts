import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { migrateWindowsLegacyTask } from "../../src/remote/agent-windows-migration-native.js";

const native = vi.hoisted(() => ({
  privatePaths: vi.fn(),
  enrollment: vi.fn(),
  createController: vi.fn(),
  createMaintenance: vi.fn(),
  retained: vi.fn(),
  readLegacy: vi.fn(),
  verifyStage: vi.fn(),
  trial: vi.fn(),
  fallback: vi.fn(),
  record: vi.fn(),
  readRecord: vi.fn(),
  resumeRecord: vi.fn(),
  resumeDisabledRecord: vi.fn(),
  readiness: vi.fn(),
  preference: vi.fn(),
}));
vi.mock("../../src/remote/agent-supervisor-permissions.js", () => ({
  assertPrivateSupervisorPaths: native.privatePaths,
}));
vi.mock("../../src/remote/agent-supervisor-enrollment.js", () => ({
  readSupervisorEnrollment: native.enrollment,
}));
vi.mock("../../src/remote/agent-windows-install.js", () => ({
  createWindowsTaskController: native.createController,
  waitForWindowsReadiness: native.readiness,
}));
vi.mock("../../src/remote/agent-windows-task-maintenance.js", () => ({
  createWindowsTaskMaintenance: native.createMaintenance,
}));
vi.mock("../../src/remote/agent-legacy-reconstruction.js", () => ({
  verifyReconstructedLegacy: native.retained,
}));
vi.mock("../../src/remote/agent-legacy-package-backup.js", () => ({
  readLegacyPrivateFile: native.readLegacy,
}));
vi.mock("../../src/remote/agent-supervisor-store.js", () => ({
  verifyStagedReference: native.verifyStage,
}));
vi.mock("../../src/remote/agent-windows-supervisor.js", () => ({
  buildWindowsTaskHost: native.trial,
  buildWindowsLegacyTaskHost: native.fallback,
}));
vi.mock("../../src/remote/agent-native-migration-record.js", () => ({
  createNativeMigrationRecord: native.record,
  readNativeMigrationRecord: native.readRecord,
  resumeWindowsPrecutoverRecord: native.resumeRecord,
  resumeWindowsDisabledOriginalRecord: native.resumeDisabledRecord,
}));
vi.mock("../../src/remote/agent-auto-update-preference.js", () => ({
  setAutomaticUpdate: native.preference,
}));

const device = "agt_fixture";
const version = "1.19.3";
const baseline = {
  kind: "staged" as const,
  version: "1.20.0",
  sha256: "a".repeat(64),
  sourceSha: "b".repeat(40),
};
const legacy = { execute: "cmd.exe", arguments: "legacy" };
const trial = { execute: "powershell.exe", arguments: "trial" };
const fallback = { execute: "powershell.exe", arguments: "verified fallback" };
const jobName = "Local\\ssh-mcp-pro-" + "a".repeat(32);
let root: string | undefined;
beforeEach(() => vi.resetAllMocks());
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
  vi.unstubAllEnvs();
});
function fixture() {
  root = mkdtempSync(join(tmpdir(), "ssh-win-migration-adapter-"));
  const config = join(root, "agent.json");
  const entry = join(root, "legacy", "dist", "agent-bin.js");
  const node = join(root, "node.exe");
  const stage = join(root, "updates", "agent.mjs");
  const identity = { node, entry };
  const retained = {
    version,
    sha256: "c".repeat(64),
    releaseSha256: "d".repeat(64),
    sourceSha: "e".repeat(40),
  };
  let state = {
    action: legacy,
    enabled: true,
    state: "Running",
    enginePid: 123,
    definition: "b2xk",
    definitionSha256: "f".repeat(64),
  };
  const maintenance = {
    capture: vi.fn(() => ({ ...state })),
    assertWriteAccess: vi.fn(),
    assertDisabledOriginal: vi.fn(),
    assertRestartPolicy: vi.fn(),
    stop: vi.fn((_snapshot: unknown, _identity?: unknown) => {
      state = { ...state, enabled: false, state: "Disabled", enginePid: 0 };
    }),
    replace: vi.fn((_snapshot: unknown, action: typeof legacy) => {
      state = { ...state, action };
    }),
    start: vi.fn((_snapshot: unknown) => {
      state = { ...state, enabled: true, state: "Running", enginePid: 456 };
    }),
  };
  const controller = {
    inspect: vi.fn(() => ({ ...state, ...state.action, principalMatches: true })),
    inspectJob: vi.fn(() => ({
      pids: [456, 457, 458],
      consolePids: [458],
      flags: 0x2000,
      assigned: 3,
    })),
    assertNoKnownAgents: vi.fn(),
  };
  const record = { advance: vi.fn(), close: vi.fn() };
  native.enrollment.mockReturnValue({ deviceId: device, fingerprint: "1".repeat(64) });
  native.createController.mockReturnValue(controller);
  native.createMaintenance.mockReturnValue(maintenance);
  native.retained.mockReturnValue(retained);
  native.readLegacy.mockImplementation((path: string) =>
    Buffer.from(
      JSON.stringify(
        basename(path) === "package.json"
          ? { name: "ssh-mcp-pro", version }
          : basename(path) === "windows-legacy-ready.json"
            ? { deviceId: device, hostPid: 456, jobName }
            : { fixture: "attestation" },
      ),
    ),
  );
  native.verifyStage.mockResolvedValue({ runtimePath: stage });
  native.trial.mockReturnValue(trial);
  native.fallback.mockReturnValue(fallback);
  native.record.mockReturnValue(record);
  native.resumeRecord.mockReturnValue(record);
  native.resumeDisabledRecord.mockReturnValue(record);
  native.readiness.mockResolvedValue(undefined);
  vi.stubEnv("SystemRoot", "C:\\Windows");
  const verify = vi.fn();
  const verifyFallbackAttestation = vi.fn();
  const freshEvidence = {
    schema: 1 as const,
    sha256: retained.releaseSha256,
    sourceSha: retained.sourceSha,
    roots: "verified fresh roots",
    bundles: "verified fresh bundles",
  };
  const refreshFallbackAttestation = vi.fn().mockResolvedValue(freshEvidence);
  const options = {
    legacy: { action: legacy, identity },
    verify,
    verifyFallbackAttestation,
    refreshFallbackAttestation,
    timeoutMs: 1000,
  };
  return {
    config,
    stage,
    identity,
    maintenance,
    controller,
    record,
    options,
    retained,
    freshEvidence,
    run: () => migrateWindowsLegacyTask(config, version, baseline, options),
    change: (changes: Partial<typeof state>) => {
      state = { ...state, ...changes };
    },
    fallbackMarker: () =>
      writeFileSync(join(root!, "windows-legacy-ready.json"), "fixture", {
        flag: "wx",
        mode: 0o600,
      }),
  };
}
test("missing task write authority fails before preserving a recovery record or stopping a task", async () => {
  const f = fixture();
  f.maintenance.assertWriteAccess.mockImplementation(() => {
    throw new Error("task maintenance rights");
  });
  await expect(f.run()).rejects.toThrow("task maintenance rights");
  expect(native.record).not.toHaveBeenCalled();
  expect(f.maintenance.stop).not.toHaveBeenCalled();
});

test("Windows native cutover preserves original selection and only enables automatic updates after verified readiness", async () => {
  const f = fixture();
  expect(await f.run()).toMatchObject({
    migration: "migrated",
    automaticUpdates: true,
    deviceId: device,
  });
  expect(native.record).toHaveBeenCalledWith(
    f.config,
    expect.objectContaining({
      deviceId: device,
      baseline,
      legacy: expect.objectContaining({
        platform: "windows-task",
        definition: "b2xk",
        backupSha256: "c".repeat(64),
      }),
    }),
  );
  expect(native.record).toHaveBeenCalledBefore(f.maintenance.stop);
  expect(f.options.verifyFallbackAttestation).toHaveBeenCalledBefore(f.maintenance.stop);
  expect(f.maintenance.stop).toHaveBeenCalledWith(
    expect.objectContaining({ action: legacy }),
    f.identity,
  );
  expect(f.maintenance.replace).toHaveBeenCalledWith(
    expect.objectContaining({ action: legacy, state: "Disabled" }),
    trial,
  );
  expect(native.readiness).toHaveBeenCalledTimes(2);
  expect(native.readiness).toHaveBeenCalledBefore(native.preference);
  expect(native.preference).toHaveBeenCalledWith(f.config, true);
  expect(f.record.advance.mock.calls.flat()).toContain("committed");
  expect(f.record.close).toHaveBeenCalledTimes(1);
});
test("a failed trial restores only the verified reconstructed fallback, not the old arbitrary action", async () => {
  const f = fixture();
  native.readiness.mockRejectedValueOnce(Error("signed readiness rejected"));
  f.maintenance.start
    .mockImplementationOnce(() => {
      f.change({ enabled: true, state: "Running", enginePid: 456 });
    })
    .mockImplementationOnce(() => {
      f.change({ enabled: true, state: "Running", enginePid: 456 });
      f.fallbackMarker();
    });
  expect(await f.run()).toMatchObject({
    migration: "rolled_back",
    automaticUpdates: false,
    legacyReadiness: "legacy_acknowledgement",
  });
  expect(f.maintenance.stop).toHaveBeenLastCalledWith(
    expect.objectContaining({ action: trial }),
    undefined,
  );
  expect(f.maintenance.replace).toHaveBeenLastCalledWith(
    expect.objectContaining({ action: trial, state: "Disabled" }),
    fallback,
  );
  expect(f.controller.inspectJob).toHaveBeenCalledWith(jobName);
  expect(f.options.verifyFallbackAttestation).toHaveBeenCalledTimes(3);
  expect(f.options.refreshFallbackAttestation).not.toHaveBeenCalled();
  expect(native.preference).not.toHaveBeenCalled();
  expect(f.record.advance.mock.calls.at(-1)).toEqual(["rolled_back"]);
  expect(f.record.close).toHaveBeenCalledTimes(1);
});
test("unverified stage, wrong legacy version and changed enrollment cannot begin cutover", async () => {
  const f = fixture();
  native.verifyStage.mockRejectedValueOnce(Error("unverified staged artifact"));
  await expect(f.run()).rejects.toThrow("unverified staged artifact");
  native.readLegacy.mockReturnValueOnce(
    Buffer.from(JSON.stringify({ name: "ssh-mcp-pro", version: "1.18.0" })),
  );
  await expect(f.run()).rejects.toThrow("Requested legacy version does not match");
  native.enrollment
    .mockReturnValueOnce({ deviceId: device, fingerprint: "1".repeat(64) })
    .mockReturnValueOnce({ deviceId: device, fingerprint: "2".repeat(64) });
  await expect(f.run()).rejects.toThrow("Enrollment changed");
  expect(native.record).not.toHaveBeenCalled();
  expect(f.maintenance.stop).not.toHaveBeenCalled();
  expect(f.maintenance.start).not.toHaveBeenCalled();
});
test("ambiguous native stop leaves durable recovery evidence and never starts a second agent", async () => {
  const f = fixture();
  f.maintenance.stop.mockImplementationOnce(() => {});
  await expect(f.run()).rejects.toThrow("Native migration requires explicit recovery");
  expect(f.record.advance.mock.calls.at(-1)).toEqual(["recovery_required"]);
  expect(f.maintenance.replace).not.toHaveBeenCalled();
  expect(f.maintenance.start).not.toHaveBeenCalled();
  expect(native.preference).not.toHaveBeenCalled();
  expect(f.record.close).toHaveBeenCalledTimes(1);
});

test("explicit recovery requires exact unchanged stopped task and verifies before recording retry", async () => {
  const f = fixture();
  const prior = {
    deviceId: device,
    baseline,
    phase: "recovery_required",
    recoveryFrom: "legacy_stopping",
    legacy: {
      platform: "windows-task",
      enabled: true,
      definition: "b2xk",
      definitionSha256: "f".repeat(64),
      backupSha256: "c".repeat(64),
    },
  };
  native.readRecord.mockReturnValue(prior);
  f.change({ state: "Ready", enginePid: 0 });
  const scan = vi.fn();
  await expect(
    migrateWindowsLegacyTask(f.config, version, baseline, {
      ...f.options,
      recoverPrecutover: true,
      scan,
    }),
  ).resolves.toMatchObject({ migration: "migrated" });
  expect(native.record).not.toHaveBeenCalled();
  expect(native.resumeRecord).toHaveBeenCalledWith(
    f.config,
    prior,
    expect.objectContaining({ deviceId: device, baseline }),
  );
  expect(f.options.verifyFallbackAttestation).toHaveBeenCalledBefore(native.resumeRecord);
  expect(scan).toHaveBeenCalledBefore(native.resumeRecord);
  expect(native.resumeRecord).toHaveBeenCalledBefore(f.maintenance.stop);
});

test.each([
  { state: "Running", enginePid: 123 },
  { state: "Ready", enginePid: 0, definitionSha256: "9".repeat(64) },
])("pre-cutover recovery refuses changed or active original task", async (changes) => {
  const f = fixture();
  native.readRecord.mockReturnValue({
    deviceId: device,
    baseline,
    phase: "recovery_required",
    recoveryFrom: "legacy_stopping",
    legacy: {
      platform: "windows-task",
      enabled: true,
      definition: "b2xk",
      definitionSha256: "f".repeat(64),
      backupSha256: "c".repeat(64),
    },
  });
  f.change(changes);
  await expect(
    migrateWindowsLegacyTask(f.config, version, baseline, {
      ...f.options,
      recoverPrecutover: true,
      scan: vi.fn(),
    }),
  ).rejects.toThrow(/exact unchanged/);
  expect(native.resumeRecord).not.toHaveBeenCalled();
  expect(f.maintenance.stop).not.toHaveBeenCalled();
});

function disabledRecoveryFixture(restartRepair = false) {
  const f = fixture();
  const prior = {
    deviceId: device,
    baseline,
    phase: "recovery_required",
    recoveryFrom: "legacy_restoring",
    legacy: {
      platform: "windows-task",
      enabled: true,
      definition: "b2xk",
      definitionSha256: "f".repeat(64),
      backupSha256: "c".repeat(64),
    },
  };
  native.readRecord.mockReturnValue(prior);
  f.change({
    enabled: false,
    state: "Disabled",
    enginePid: 0,
    definition: "bmV3",
    definitionSha256: "9".repeat(64),
  });
  const scan = vi.fn();
  return {
    ...f,
    prior,
    scan,
    recover: () =>
      migrateWindowsLegacyTask(f.config, version, baseline, {
        ...f.options,
        recoverDisabledOriginal: true,
        restartRepair,
        scan,
      }),
  };
}
test("restart repair checks the installer policy before preserving or selecting a task", async () => {
  const f = disabledRecoveryFixture(true);
  await expect(f.recover()).resolves.toMatchObject({ migration: "migrated" });
  expect(f.maintenance.assertRestartPolicy).toHaveBeenCalledBefore(native.resumeDisabledRecord);
  expect(native.resumeDisabledRecord).toHaveBeenCalledWith(
    f.config,
    f.prior,
    expect.anything(),
    "9".repeat(64),
    true,
  );
});
test("restart repair refuses a changed policy before preserving or selecting a task", async () => {
  const f = disabledRecoveryFixture(true);
  f.maintenance.assertRestartPolicy.mockImplementation(() => {
    throw new Error("policy mismatch");
  });
  await expect(f.recover()).rejects.toThrow(/policy mismatch/);
  expect(native.resumeDisabledRecord).not.toHaveBeenCalled();
  expect(f.maintenance.replace).not.toHaveBeenCalled();
});
test("archives an exactly restored stopped task before disabling and rechecking it", async () => {
  const f = disabledRecoveryFixture();
  f.change({
    enabled: true,
    state: "Ready",
    enginePid: 0,
    definition: "b2xk",
    definitionSha256: "f".repeat(64),
  });
  await expect(f.recover()).resolves.toMatchObject({ migration: "migrated" });
  expect(native.resumeDisabledRecord).toHaveBeenCalledWith(
    f.config,
    f.prior,
    expect.anything(),
    {
      restoredDefinition: "b2xk",
    },
    false,
  );
  expect(native.resumeDisabledRecord).toHaveBeenCalledBefore(f.maintenance.stop);
  expect(f.maintenance.stop).toHaveBeenCalledBefore(f.maintenance.assertDisabledOriginal);
  expect(f.maintenance.assertDisabledOriginal).toHaveBeenCalledBefore(f.maintenance.replace);
});
test("refuses changed enabled XML before consuming the continuation", async () => {
  const f = disabledRecoveryFixture();
  f.change({
    enabled: true,
    state: "Ready",
    enginePid: 0,
    definition: "bmV3",
    definitionSha256: "f".repeat(64),
  });
  await expect(f.recover()).rejects.toThrow(/exact unchanged/);
  expect(native.resumeDisabledRecord).not.toHaveBeenCalled();
  expect(f.maintenance.stop).not.toHaveBeenCalled();
});
test("disabled-original recovery archives the previous enabled definition, not the current disabled XML", async () => {
  const f = disabledRecoveryFixture();
  await expect(f.recover()).resolves.toMatchObject({ migration: "migrated" });
  expect(f.maintenance.assertDisabledOriginal).toHaveBeenCalledTimes(5);
  expect(f.scan).toHaveBeenCalledBefore(native.resumeDisabledRecord);
  expect(f.options.verifyFallbackAttestation).toHaveBeenCalledBefore(native.resumeDisabledRecord);
  expect(native.resumeDisabledRecord).toHaveBeenCalledWith(
    f.config,
    f.prior,
    expect.objectContaining({
      legacy: expect.objectContaining({
        definition: "b2xk",
        definitionSha256: "f".repeat(64),
        enabled: true,
      }),
    }),
    "9".repeat(64),
    false,
  );
  expect(native.resumeRecord).not.toHaveBeenCalled();
  expect(native.record).not.toHaveBeenCalled();
  expect(f.maintenance.stop).not.toHaveBeenCalled();
  expect(native.resumeDisabledRecord).toHaveBeenCalledBefore(f.maintenance.replace);
  expect(native.readiness).toHaveBeenCalledBefore(native.preference);
});
test("disabled-original proof failure never consumes continuation or changes task", async () => {
  const f = disabledRecoveryFixture();
  f.maintenance.assertDisabledOriginal.mockImplementation(() => {
    throw Error("XML mismatch");
  });
  await expect(f.recover()).rejects.toThrow("XML mismatch");
  expect(native.resumeDisabledRecord).not.toHaveBeenCalled();
  expect(f.maintenance.replace).not.toHaveBeenCalled();
  expect(f.maintenance.start).not.toHaveBeenCalled();
});
test("disabled-original continuation refuses different recovery phase and live task", async () => {
  const f = disabledRecoveryFixture();
  native.readRecord.mockReturnValue({ ...f.prior, recoveryFrom: "trial_starting" });
  await expect(f.recover()).rejects.toThrow(/exact unchanged/);
  native.readRecord.mockReturnValue(f.prior);
  f.change({ state: "Running", enginePid: 123, enabled: true });
  await expect(f.recover()).rejects.toThrow(/exact unchanged/);
  expect(native.resumeDisabledRecord).not.toHaveBeenCalled();
  expect(f.maintenance.start).not.toHaveBeenCalled();
});
test("archive failure does not permit disabled-original selection", async () => {
  const f = disabledRecoveryFixture();
  native.resumeDisabledRecord.mockImplementation(() => {
    throw Error("history mismatch");
  });
  await expect(f.recover()).rejects.toThrow("history mismatch");
  expect(f.maintenance.replace).not.toHaveBeenCalled();
  expect(f.maintenance.start).not.toHaveBeenCalled();
});

test("explicit recovery refreshes exact historical proof once before consuming continuation", async () => {
  const f = disabledRecoveryFixture();
  // The old transparency evidence is no longer accepted by the verifier.
  // The independently verified replacement is accepted; rollback uses only it.
  f.options.verifyFallbackAttestation.mockImplementation(async (_file, _sha, _source, evidence) => {
    if (evidence !== f.freshEvidence) throw Error("stale offline proof");
  });
  native.readiness.mockRejectedValueOnce(Error("trial readiness refused"));
  f.maintenance.start
    .mockImplementationOnce(() => {
      f.change({ enabled: true, state: "Running", enginePid: 456 });
    })
    .mockImplementationOnce(() => {
      f.change({ enabled: true, state: "Running", enginePid: 456 });
      f.fallbackMarker();
    });
  await expect(f.recover()).resolves.toMatchObject({ migration: "rolled_back" });
  expect(f.options.refreshFallbackAttestation).toHaveBeenCalledTimes(1);
  expect(f.options.refreshFallbackAttestation).toHaveBeenCalledWith(
    expect.stringContaining("release.tgz"),
    f.retained.releaseSha256,
    f.retained.sourceSha,
    { fixture: "attestation" },
    undefined,
    expect.any(Function),
  );
  expect(f.options.refreshFallbackAttestation).toHaveBeenCalledBefore(native.resumeDisabledRecord);
  expect(f.options.verifyFallbackAttestation).toHaveBeenCalledBefore(native.resumeDisabledRecord);
  expect(f.options.verifyFallbackAttestation).toHaveBeenCalledTimes(3);
  expect(
    f.options.verifyFallbackAttestation.mock.calls.every((call) => call[3] === f.freshEvidence),
  ).toBe(true);
});
test("rejected fresh attestation does not consume recovery or change the native task", async () => {
  const f = disabledRecoveryFixture();
  f.options.refreshFallbackAttestation.mockRejectedValueOnce(Error("fresh signature rejected"));
  await expect(f.recover()).rejects.toThrow("fresh signature rejected");
  expect(native.resumeDisabledRecord).not.toHaveBeenCalled();
  expect(f.maintenance.stop).not.toHaveBeenCalled();
  expect(f.maintenance.replace).not.toHaveBeenCalled();
  expect(f.maintenance.start).not.toHaveBeenCalled();
});
test("fresh evidence must also pass offline replay before recovery preservation", async () => {
  const f = disabledRecoveryFixture();
  f.options.verifyFallbackAttestation.mockRejectedValueOnce(Error("offline replay refused"));
  await expect(f.recover()).rejects.toThrow("offline replay refused");
  expect(native.resumeDisabledRecord).not.toHaveBeenCalled();
  expect(f.maintenance.replace).not.toHaveBeenCalled();
});
test("recovery refuses a reconstructed backup not bound to its original record", async () => {
  const f = disabledRecoveryFixture();
  native.readRecord.mockReturnValue({
    ...f.prior,
    legacy: { ...f.prior.legacy, backupSha256: "0".repeat(64) },
  });
  await expect(f.recover()).rejects.toThrow("Retained fallback does not match");
  expect(f.options.refreshFallbackAttestation).not.toHaveBeenCalled();
  expect(native.resumeDisabledRecord).not.toHaveBeenCalled();
});
test("backup identity must remain unchanged after online proof acquisition", async () => {
  const f = disabledRecoveryFixture();
  f.options.refreshFallbackAttestation.mockImplementationOnce(async () => {
    native.retained.mockReturnValue({ ...f.retained, sourceSha: "9".repeat(40) });
    return f.freshEvidence;
  });
  await expect(f.recover()).rejects.toThrow("Verified Windows fallback changed");
  expect(native.resumeDisabledRecord).not.toHaveBeenCalled();
  expect(f.maintenance.replace).not.toHaveBeenCalled();
});
test("ordinary migration refuses stale proof before writing a recovery record", async () => {
  const f = fixture();
  f.options.verifyFallbackAttestation.mockRejectedValueOnce(Error("offline proof rejected"));
  await expect(f.run()).rejects.toThrow("offline proof rejected");
  expect(native.record).not.toHaveBeenCalled();
  expect(f.options.refreshFallbackAttestation).not.toHaveBeenCalled();
  expect(f.maintenance.stop).not.toHaveBeenCalled();
});
