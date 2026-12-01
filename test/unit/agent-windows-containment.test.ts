import { expect, test, vi } from "vitest";
import { createWindowsContainment } from "../../src/remote/agent-windows-containment.js";

function fixture() {
  const snapshot = {
    flags: 8192,
    assigned: 3,
    pids: [100, 200, 300],
    probePid: 300,
    consolePids: [] as number[],
  };
  const evidence = {
    pid: 200,
    parentPid: 100,
    hostPid: "100",
    jobName: "Local\\ssh-mcp-pro-" + "a".repeat(32),
    inspect: vi.fn(() => ({ ...snapshot })),
  };
  return { snapshot, evidence };
}
test("accepts only a kill-on-close job with the exact host, supervisor and transient query process", () => {
  const f = fixture();
  const guard = createWindowsContainment(f.evidence);
  guard.assertIdle();
  guard.assertRelease();
  expect(f.evidence.inspect).toHaveBeenCalledTimes(3);
});
test("rejects another remaining process before launch or lease release", () => {
  const f = fixture();
  const guard = createWindowsContainment(f.evidence);
  f.snapshot.pids = [100, 200, 300, 400];
  f.snapshot.assigned = 4;
  expect(() => guard.assertIdle()).toThrow(/remaining process/i);
  expect(() => guard.assertRelease()).toThrow(/remaining process/i);
});
test("rejects breakaway limits and missing kill-on-close", () => {
  const f = fixture();
  for (const flags of [0, 8192 | 2048, 8192 | 4096]) {
    f.snapshot.flags = flags;
    expect(() => createWindowsContainment(f.evidence)).toThrow(/containment/i);
  }
});
test("rejects incomplete membership and incorrect host identity", () => {
  const f = fixture();
  f.snapshot.assigned = 4;
  expect(() => createWindowsContainment(f.evidence)).toThrow(/membership/i);
  f.snapshot.assigned = 3;
  f.snapshot.pids = [100, 200, 999];
  expect(() => createWindowsContainment(f.evidence)).toThrow(/membership/i);
  f.snapshot.pids = [100, 200, 300];
  f.evidence.hostPid = "999";
  expect(() => createWindowsContainment(f.evidence)).toThrow(/ownership/i);
});

test("allows only native-probe-identified operating system console infrastructure", () => {
  const f = fixture();
  f.snapshot.pids = [100, 200, 300, 400];
  f.snapshot.assigned = 4;
  f.snapshot.consolePids = [400];
  const guard = createWindowsContainment(f.evidence);
  f.snapshot.pids.push(500);
  f.snapshot.assigned = 5;
  expect(() => guard.assertRelease()).toThrow(/remaining process/i);
  f.snapshot.consolePids = [999];
  expect(() => guard.assertIdle()).toThrow(/membership/i);
});

test("recovery identity is bound to the freshly verified native job", () => {
  const f = fixture();
  const guard = createWindowsContainment(f.evidence);
  expect(guard.leaseIdentity()).toEqual({ kind: "windows-job", jobName: f.evidence.jobName });
  f.snapshot.pids.push(400);
  f.snapshot.assigned = 4;
  expect(() => guard.leaseIdentity()).toThrow(/remaining process/i);
});
