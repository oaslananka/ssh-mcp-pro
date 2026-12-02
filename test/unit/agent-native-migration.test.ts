import { expect, test, vi } from "vitest";
import {
  migrateNativeService,
  type NativeMigration,
} from "../../src/remote/agent-native-migration.js";

function fixture() {
  const events: string[] = [];
  const phases: string[] = [];
  const operation = (name: string) =>
    vi.fn(async () => {
      events.push(name);
    });
  const driver: NativeMigration = {
    preflight: operation("preflight"),
    recordPhase: vi.fn(async (phase) => {
      phases.push(phase);
    }),
    preserveLegacy: operation("preserve"),
    stopLegacy: operation("stop-legacy"),
    assertLegacyStopped: operation("legacy-exited"),
    startTrial: operation("start-trial"),
    confirmTrial: operation("signed-ready"),
    commit: operation("commit"),
    stopTrial: operation("stop-trial"),
    assertTrialStopped: operation("trial-exited"),
    restoreLegacy: operation("restore"),
    confirmLegacy: operation("legacy-ready"),
    recordRecoveryRequired: operation("recovery-required"),
  };
  return { events, phases, driver };
}
test("persists recovery material before stopping the legacy service and commits only after signed readiness", async () => {
  const f = fixture();
  expect(await migrateNativeService(f.driver)).toBe("migrated");
  expect(f.events).toEqual([
    "preflight",
    "preserve",
    "stop-legacy",
    "legacy-exited",
    "start-trial",
    "signed-ready",
    "commit",
  ]);
});
test("failed preflight or preservation does not change the service", async () => {
  for (const key of ["preflight", "preserveLegacy"] as const) {
    const f = fixture();
    vi.mocked(f.driver[key]).mockRejectedValue(new Error("preflight rejected"));
    await expect(migrateNativeService(f.driver)).rejects.toThrow("preflight rejected");
    expect(f.driver.stopLegacy).not.toHaveBeenCalled();
    expect(f.driver.startTrial).not.toHaveBeenCalled();
    expect(f.driver.restoreLegacy).not.toHaveBeenCalled();
  }
});
test("uncertain legacy exit blocks trial and automatic restore", async () => {
  const f = fixture();
  vi.mocked(f.driver.assertLegacyStopped).mockRejectedValue(new Error("legacy exit uncertain"));
  await expect(migrateNativeService(f.driver)).rejects.toThrow(/recovery/i);
  expect(f.driver.startTrial).not.toHaveBeenCalled();
  expect(f.driver.restoreLegacy).not.toHaveBeenCalled();
  expect(f.driver.recordRecoveryRequired).toHaveBeenCalled();
});
test("failed or partially started trial is stopped and observed before restoring legacy", async () => {
  for (const key of ["startTrial", "confirmTrial"] as const) {
    const f = fixture();
    vi.mocked(f.driver[key]).mockRejectedValue(new Error("trial failed"));
    expect(await migrateNativeService(f.driver)).toBe("rolled_back");
    expect(f.events.slice(-4)).toEqual(["stop-trial", "trial-exited", "restore", "legacy-ready"]);
    expect(f.driver.commit).not.toHaveBeenCalled();
  }
});
test("uncertain trial exit never starts legacy", async () => {
  const f = fixture();
  vi.mocked(f.driver.confirmTrial).mockRejectedValue(new Error("invalid proof"));
  vi.mocked(f.driver.assertTrialStopped).mockRejectedValue(new Error("trial exit uncertain"));
  await expect(migrateNativeService(f.driver)).rejects.toThrow(/recovery/i);
  expect(f.driver.restoreLegacy).not.toHaveBeenCalled();
  expect(f.driver.recordRecoveryRequired).toHaveBeenCalled();
});
test("failed restored legacy readiness is not reported as successful rollback", async () => {
  const f = fixture();
  vi.mocked(f.driver.confirmTrial).mockRejectedValue(new Error("trial failed"));
  vi.mocked(f.driver.confirmLegacy).mockRejectedValue(new Error("legacy not ready"));
  await expect(migrateNativeService(f.driver)).rejects.toThrow(/recovery/i);
  expect(f.driver.recordRecoveryRequired).toHaveBeenCalled();
});
test("uncertain commit does not automatically undo a possibly committed migration", async () => {
  const f = fixture();
  vi.mocked(f.driver.commit).mockRejectedValue(new Error("uncertain commit"));
  await expect(migrateNativeService(f.driver)).rejects.toThrow(/recovery/i);
  expect(f.driver.stopTrial).not.toHaveBeenCalled();
  expect(f.driver.restoreLegacy).not.toHaveBeenCalled();
  expect(f.driver.recordRecoveryRequired).toHaveBeenCalled();
});

test("partially failed stop commands leave recovery explicit, without another launch", async () => {
  const f = fixture();
  vi.mocked(f.driver.stopLegacy).mockRejectedValue(new Error("stop interrupted"));
  await expect(migrateNativeService(f.driver)).rejects.toThrow(/recovery/i);
  expect(f.driver.startTrial).not.toHaveBeenCalled();
  expect(f.driver.restoreLegacy).not.toHaveBeenCalled();

  const second = fixture();
  vi.mocked(second.driver.confirmTrial).mockRejectedValue(new Error("trial rejected"));
  vi.mocked(second.driver.stopTrial).mockRejectedValue(new Error("stop interrupted"));
  await expect(migrateNativeService(second.driver)).rejects.toThrow(/recovery/i);
  expect(second.driver.restoreLegacy).not.toHaveBeenCalled();
});

test("failure to persist the recovery outcome is explicit, not a rollback success", async () => {
  const f = fixture();
  vi.mocked(f.driver.stopLegacy).mockRejectedValue(new Error("stop uncertain"));
  vi.mocked(f.driver.recordRecoveryRequired).mockRejectedValue(new Error("storage unavailable"));
  await expect(migrateNativeService(f.driver)).rejects.toThrow(
    /recovery record could not be confirmed/i,
  );
  expect(f.driver.startTrial).not.toHaveBeenCalled();
});

test("records transition intent before every native mutation", async () => {
  const f = fixture();
  for (const [operation, phase] of [
    ["stopLegacy", "legacy_stopping"],
    ["startTrial", "trial_starting"],
    ["commit", "committing"],
  ] as const) {
    vi.mocked(f.driver[operation]).mockImplementation(async () => {
      expect(f.phases.at(-1)).toBe(phase);
    });
  }
  expect(await migrateNativeService(f.driver)).toBe("migrated");
  expect(f.phases).toEqual([
    "legacy_stopping",
    "legacy_stopped",
    "trial_starting",
    "trial_ready",
    "committing",
    "committed",
  ]);
});
test("failed durable intent blocks the next native mutation", async () => {
  const f = fixture();
  vi.mocked(f.driver.recordPhase).mockImplementation(async (phase) => {
    if (phase === "trial_starting") throw new Error("disk unavailable");
  });
  await expect(migrateNativeService(f.driver)).rejects.toThrow(/recovery/i);
  expect(f.driver.startTrial).not.toHaveBeenCalled();
  expect(f.driver.restoreLegacy).not.toHaveBeenCalled();
});
test("failed trial records rollback intent before starting the legacy service", async () => {
  const f = fixture();
  vi.mocked(f.driver.confirmTrial).mockRejectedValue(new Error("trial failed"));
  vi.mocked(f.driver.stopTrial).mockImplementation(async () =>
    expect(f.phases.at(-1)).toBe("trial_stopping"),
  );
  vi.mocked(f.driver.restoreLegacy).mockImplementation(async () =>
    expect(f.phases.at(-1)).toBe("legacy_restoring"),
  );
  expect(await migrateNativeService(f.driver)).toBe("rolled_back");
  expect(f.phases).toEqual([
    "legacy_stopping",
    "legacy_stopped",
    "trial_starting",
    "trial_stopping",
    "trial_stopped",
    "legacy_restoring",
    "rolled_back",
  ]);
});
