import { RuntimePreparationError } from "../../src/remote/agent-update-supervisor.js";
import { expect, test, vi } from "vitest";
import {
  runSupervisorService,
  checkAutomaticUpdate,
  createAutomaticUpdateCycle,
  type SupervisorService,
} from "../../src/remote/agent-supervisor-service.js";
import { RuntimeTransportExitError } from "../../src/remote/agent-runtime-exit.js";

test("automatically checks a connected runtime and continues observing after an update", async () => {
  const controller = new AbortController();
  const service: SupervisorService = {
    start: vi.fn(async () => {}),
    waitForExit: vi.fn(async () => null),
    stop: vi.fn(async () => "stopped"),
  };
  const update = vi.fn(async () => {
    controller.abort();
  });
  await runSupervisorService(service, controller.signal, () => {}, undefined, {
    check: update,
    intervalMs: 1,
  });
  expect(update).toHaveBeenCalledTimes(1);
  expect(service.start).toHaveBeenCalledTimes(1);
  expect(service.stop).toHaveBeenCalledTimes(1);
});
test("does not check while disconnected, and resumes checking after authenticated reconnect", async () => {
  const controller = new AbortController();
  const service: SupervisorService = {
    start: vi.fn(async () => {}).mockRejectedValueOnce(new RuntimeTransportExitError()),
    waitForExit: vi.fn(async () => null),
    stop: vi.fn(async () => "stopped"),
  };
  const update = vi.fn(async () => {
    controller.abort();
  });
  const requestEarlyCheck = vi.fn();
  await runSupervisorService(
    service,
    controller.signal,
    () => {},
    async () => {},
    {
      requestEarlyCheck,
      check: update,
      intervalMs: 1,
    },
  );
  expect(service.start).toHaveBeenCalledTimes(2);
  expect(requestEarlyCheck).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledTimes(1);
});

test("disabled preference and failed preparation leave the connected runtime alone", async () => {
  const signal = new AbortController().signal;
  const reference = {
    kind: "staged" as const,
    version: "1.20.0",
    sha256: "a".repeat(64),
    sourceSha: "b".repeat(40),
  };
  const read = () => ({
    schema: 1 as const,
    deviceId: "agt_fixture",
    active: { ...reference, version: "1.19.3" },
    previous: null,
    pending: null,
    failure: null,
  });
  const stage = vi.fn(async () => reference);
  const update = vi.fn(async () => {
    throw new RuntimePreparationError("verification unavailable");
  });
  const report = vi.fn();
  await checkAutomaticUpdate({ update }, read, () => false, stage, signal, report);
  expect(stage).not.toHaveBeenCalled();
  await checkAutomaticUpdate({ update }, read, () => true, stage, signal, report);
  expect(report).toHaveBeenCalledWith("Update preparation failed; current runtime retained");
  update.mockRejectedValueOnce(new Error("uncertain rollback"));
  await expect(
    checkAutomaticUpdate({ update }, read, () => true, stage, signal, report),
  ).rejects.toThrow(/uncertain rollback/);
});

test("automatic checks back off after transient failures, cap the delay, and reset after success", async () => {
  const check = vi
    .fn<() => Promise<"normal" | "retry">>()
    .mockResolvedValue("retry")
    .mockResolvedValueOnce("retry")
    .mockResolvedValueOnce("retry")
    .mockResolvedValueOnce("retry")
    .mockResolvedValueOnce("normal");
  const cycle = createAutomaticUpdateCycle("agt_fixture", check, 100);
  const signal = new AbortController().signal;
  expect(cycle.intervalMs).toBe(100);
  for (const expected of [200, 400, 400, 100, 200]) {
    await cycle.check(signal);
    expect(cycle.intervalMs).toBe(expected);
  }
});

test("default check interval is stable per device and spreads fleet requests", () => {
  const check = async () => "normal" as const;
  const intervals = Array.from(
    { length: 32 },
    (_, i) => createAutomaticUpdateCycle("agt_fixture_" + i, check).intervalMs,
  );
  expect(intervals.every((ms) => ms >= 900_000 && ms < 1_200_000)).toBe(true);
  expect(new Set(intervals).size).toBeGreaterThan(20);
  expect(createAutomaticUpdateCycle("agt_fixture_0", check).intervalMs).toBe(intervals[0]);
});

test("failed discovery requests a slower check without interrupting the selected runtime", async () => {
  const active = {
    kind: "staged" as const,
    version: "1.19.3",
    sha256: "a".repeat(64),
    sourceSha: "b".repeat(40),
  };
  const read = () => ({
    schema: 1 as const,
    deviceId: "agt_fixture",
    active,
    previous: null,
    pending: null,
    failure: null,
  });
  const update = vi.fn(async () => "updated" as const);
  const report = vi.fn();
  const signal = new AbortController().signal;
  const stage = vi
    .fn<() => Promise<typeof active | null>>()
    .mockRejectedValueOnce(new Error("network unavailable"))
    .mockResolvedValue(null);
  expect(await checkAutomaticUpdate({ update }, read, () => true, stage, signal, report)).toBe(
    "retry",
  );
  expect(update).not.toHaveBeenCalled();
  expect(await checkAutomaticUpdate({ update }, read, () => true, stage, signal, report)).toBe(
    "normal",
  );
  expect(update).not.toHaveBeenCalled();
});

test("a terminal activation failure is propagated instead of becoming an automatic retry", async () => {
  const cycle = createAutomaticUpdateCycle(
    "agt_fixture",
    async () => {
      throw new Error("uncertain rollback");
    },
    100,
  );
  await expect(cycle.check(new AbortController().signal)).rejects.toThrow(/uncertain rollback/);
  expect(cycle.intervalMs).toBe(100);
});

test("a busy agent checks again within five minutes and retains normal failure backoff", async () => {
  const check = vi
    .fn<() => Promise<"normal" | "retry" | "busy">>()
    .mockResolvedValueOnce("busy")
    .mockResolvedValueOnce("retry")
    .mockResolvedValueOnce("normal");
  const cycle = createAutomaticUpdateCycle("agt_busy", check);
  const base = cycle.intervalMs;
  const signal = new AbortController().signal;
  for (const expected of [300_000, base * 2, base]) {
    await cycle.check(signal);
    expect(cycle.intervalMs).toBe(expected);
  }
});
