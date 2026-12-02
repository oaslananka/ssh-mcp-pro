import { mkdtempSync, rmSync, writeFileSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  publishWindowsSupervisorState,
  readWindowsSupervisorState,
  matchesWindowsReadiness,
} from "../../src/remote/agent-windows-status.js";

const baseline = {
  kind: "staged" as const,
  version: "1.20.0",
  sha256: "a".repeat(64),
  sourceSha: "b".repeat(40),
};
const state = {
  schema: 1 as const,
  deviceId: "agt_fixture",
  jobName: "Local\\ssh-mcp-pro-" + "c".repeat(32),
  pid: 123,
  hostPid: 456,
  baseline,
  phase: "ready" as const,
};
test("stores only the current native invocation and rejects stale or mismatched readiness", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-windows-state-"));
  try {
    const config = join(root, "agent.json");
    writeFileSync(config, "fixture", { mode: 0o600 });
    expect(readWindowsSupervisorState(config)).toBeNull();
    publishWindowsSupervisorState(config, state);
    expect(readWindowsSupervisorState(config)).toEqual(state);
    const job = { flags: 8192, assigned: 3, pids: [456, 123, 789], consolePids: [] };
    expect(matchesWindowsReadiness(state, state.deviceId, baseline, 456, job)).toBe(true);
    expect(matchesWindowsReadiness(state, state.deviceId, baseline, 457, job)).toBe(false);
    expect(matchesWindowsReadiness(state, "agt_other", baseline, 456, job)).toBe(false);
    expect(
      matchesWindowsReadiness(state, state.deviceId, { ...baseline, version: "1.21.0" }, 456, job),
    ).toBe(false);
    expect(
      matchesWindowsReadiness(state, state.deviceId, baseline, 456, {
        ...job,
        pids: [456, 789, 999],
      }),
    ).toBe(false);
    expect(
      matchesWindowsReadiness(state, state.deviceId, baseline, 456, {
        ...job,
        pids: [456, 123, 789],
        consolePids: [789],
      }),
    ).toBe(false);
    publishWindowsSupervisorState(config, { ...state, phase: "retrying" });
    const retry = readWindowsSupervisorState(config)!;
    expect(matchesWindowsReadiness(retry, state.deviceId, baseline, 456, job)).toBe(false);
    expect(readFileSync(config, "utf8")).toBe("fixture");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
