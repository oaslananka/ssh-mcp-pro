import { expect, test, vi } from "vitest";
import {
  runWindowsMaintenance,
  type WindowsMaintenance,
} from "../../src/remote/agent-windows-migration.js";

function fixture() {
  const calls: string[] = [];
  const legacy = { execute: "cmd.exe", arguments: "legacy" };
  const trial = { execute: "powershell.exe", arguments: "trial" };
  const fallback = { execute: "powershell.exe", arguments: "verified fallback" };
  const step = (name: string) =>
    vi.fn(async () => {
      calls.push(name);
    });
  const driver: WindowsMaintenance = {
    preflight: step("preflight"),
    preserve: step("preserve"),
    advance: vi.fn(async (phase) => {
      calls.push(phase);
    }),
    stop: vi.fn(async (action) => {
      calls.push("stop " + action.arguments);
    }),
    assertStopped: step("stopped"),
    select: vi.fn(async (expected, action) => {
      calls.push("select " + expected.arguments + " to " + action.arguments);
    }),
    start: vi.fn(async (action) => {
      calls.push("start " + action.arguments);
    }),
    confirmTrial: step("confirm trial"),
    confirmFallback: step("confirm fallback"),
    verifyTrial: step("verify trial"),
    verifyFallback: step("verify fallback"),
    commit: step("commit"),
    selected: () => trial,
  };
  return { driver, calls, legacy, trial, fallback };
}
test("a native Windows maintenance cutover retains the old definition before stopping and commits only confirmed trial", async () => {
  const f = fixture();
  expect(await runWindowsMaintenance(f.driver, f.legacy, f.trial, f.fallback)).toBe("migrated");
  expect(f.calls.indexOf("preserve")).toBeLessThan(f.calls.indexOf("stop legacy"));
  expect(f.calls.indexOf("confirm trial")).toBeLessThan(f.calls.indexOf("commit"));
  expect(f.calls).not.toContain("start verified fallback");
});
test("a failed trial is stopped and verified absent before starting the reconstructed fallback", async () => {
  const f = fixture();
  vi.mocked(f.driver.confirmTrial).mockRejectedValueOnce(new Error("failed proof"));
  expect(await runWindowsMaintenance(f.driver, f.legacy, f.trial, f.fallback)).toBe("rolled_back");
  expect(f.calls).toContain("select trial to verified fallback");
  expect(f.calls.indexOf("stop trial")).toBeLessThan(f.calls.indexOf("start verified fallback"));
  expect(f.calls.at(-1)).toBe("rolled_back");
});
test("uncertain legacy stop refuses both trial and fallback and records recovery", async () => {
  const f = fixture();
  vi.mocked(f.driver.stop).mockRejectedValueOnce(new Error("unconfirmed exit"));
  await expect(runWindowsMaintenance(f.driver, f.legacy, f.trial, f.fallback)).rejects.toThrow(
    /explicit recovery/,
  );
  expect(f.calls.at(-1)).toBe("recovery_required");
  expect(f.driver.start).not.toHaveBeenCalled();
});
test("unexpected selected task after failed trial cannot be overwritten", async () => {
  const f = fixture();
  vi.mocked(f.driver.confirmTrial).mockRejectedValueOnce(new Error("failed proof"));
  f.driver.selected = () => ({ execute: "other.exe", arguments: "unexpected" });
  await expect(runWindowsMaintenance(f.driver, f.legacy, f.trial, f.fallback)).rejects.toThrow(
    /explicit recovery/,
  );
  expect(f.driver.select).toHaveBeenCalledTimes(1);
  expect(f.calls).not.toContain("start verified fallback");
});

test("reports both failed task selections without exposing native exception text", async () => {
  const f = fixture();
  vi.mocked(f.driver.select)
    .mockRejectedValueOnce(new Error("private command arguments"))
    .mockRejectedValueOnce(new Error("private rollback environment"));
  await expect(runWindowsMaintenance(f.driver, f.legacy, f.trial, f.fallback)).rejects.toThrow(
    "Native migration requires explicit recovery; failed operation: restore-legacy/select-fallback-task; initial trial failure: start-trial/select-trial-task",
  );
  expect(f.driver.start).not.toHaveBeenCalled();
  expect(f.calls.at(-1)).toBe("recovery_required");
});
