import { expect, test, vi } from "vitest";
import {
  runSupervisorService,
  type SupervisorService,
} from "../../src/remote/agent-supervisor-service.js";
import { RuntimeTransportExitError } from "../../src/remote/agent-runtime-exit.js";

function fixture() {
  const controller = new AbortController();
  const service: SupervisorService = {
    start: vi.fn(async () => {}),
    waitForExit: vi.fn(async () => ({ code: 75, signal: null })),
    stop: vi.fn(async () => "stopped"),
  };
  const states: string[] = [];
  const delays: number[] = [];
  const pause = vi.fn(async (ms: number) => {
    delays.push(ms);
    if (delays.length === 3) controller.abort();
  });
  return {
    service,
    controller,
    states,
    delays,
    pause,
    run: () =>
      runSupervisorService(service, controller.signal, (state) => states.push(state), pause),
  };
}

test("retries a confirmed runtime only after observed retryable transport exit, with bounded backoff", async () => {
  const f = fixture();
  await f.run();
  expect(f.service.start).toHaveBeenCalledTimes(3);
  expect(f.service.waitForExit).toHaveBeenCalledTimes(3);
  expect(f.delays).toEqual([1000, 2000, 4000]);
  expect(f.states).toEqual([
    "connecting",
    "ready",
    "retrying",
    "connecting",
    "ready",
    "retrying",
    "connecting",
    "ready",
    "retrying",
    "stopped",
  ]);
});

test("startup transport failure retries without reporting readiness", async () => {
  const f = fixture();
  vi.mocked(f.service.start).mockRejectedValue(new RuntimeTransportExitError());
  await f.run();
  expect(f.service.start).toHaveBeenCalledTimes(3);
  expect(f.service.waitForExit).not.toHaveBeenCalled();
  expect(f.states).not.toContain("ready");
});

test("policy or integrity failure is terminal and never retried", async () => {
  const f = fixture();
  vi.mocked(f.service.start).mockRejectedValue(
    new Error("Runtime readiness proof did not authenticate"),
  );
  await expect(f.run()).rejects.toThrow(/authenticate/i);
  expect(f.service.start).toHaveBeenCalledTimes(1);
  expect(f.pause).not.toHaveBeenCalled();
  expect(f.service.stop).toHaveBeenCalledTimes(1);
});

test("unknown process exit is not a retryable transport failure", async () => {
  const f = fixture();
  vi.mocked(f.service.waitForExit).mockResolvedValue({ code: 1, signal: null });
  await expect(f.run()).rejects.toThrow(/runtime exited/i);
  expect(f.service.start).toHaveBeenCalledTimes(1);
  expect(f.pause).not.toHaveBeenCalled();
});

test("shutdown drains busy work before reporting stopped", async () => {
  const f = fixture();
  vi.mocked(f.service.waitForExit).mockImplementation(async () => {
    f.controller.abort();
    return null;
  });
  vi.mocked(f.service.stop).mockResolvedValueOnce("busy").mockResolvedValueOnce("stopped");
  await f.run();
  expect(f.service.stop).toHaveBeenCalledTimes(2);
  expect(f.states).toContain("draining");
  expect(f.states.at(-1)).toBe("stopped");
  expect(f.service.start).toHaveBeenCalledTimes(1);
});

test("uncertain shutdown fails closed without a stopped report", async () => {
  const f = fixture();
  vi.mocked(f.service.waitForExit).mockImplementation(async () => {
    f.controller.abort();
    return null;
  });
  vi.mocked(f.service.stop).mockRejectedValue(new Error("exit uncertain"));
  await expect(f.run()).rejects.toThrow(/uncertain/i);
  expect(f.states).not.toContain("stopped");
});

test("backoff reaches its ceiling and never grows beyond thirty seconds", async () => {
  const f = fixture();
  f.pause.mockImplementation(async (ms) => {
    f.delays.push(ms);
    if (f.delays.length === 8) f.controller.abort();
  });
  await f.run();
  expect(f.delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  expect(f.service.start).toHaveBeenCalledTimes(8);
});
