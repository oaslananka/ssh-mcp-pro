import { expect, test, vi } from "vitest";
import { createSystemdContainment } from "../../src/remote/agent-systemd-containment.js";

const unit = "ssh-mcp-pro-agent.service";
const group = "/user.slice/user-1000.slice/user@1000.service/app.slice/" + unit;
const invocation = "a".repeat(32);
function fixture() {
  const properties = {
    Id: unit,
    LoadState: "loaded",
    ActiveState: "active",
    MainPID: "123",
    ControlGroup: group,
    InvocationID: invocation,
    KillMode: "mixed",
    Delegate: "no",
    Restart: "no",
    ExitType: "main",
    SendSIGKILL: "yes",
    KillSignal: "15",
  };
  const deps = {
    pid: 123,
    invocation,
    show: vi.fn(() =>
      Object.entries(properties)
        .map(([key, value]) => key + "=" + value)
        .join("\n"),
    ),
    membership: vi.fn(() => "0::" + group + "\n"),
    processes: vi.fn(() => "123\n"),
  };
  return { properties, deps };
}
test("native containment requires the expected unit and its current main process", () => {
  const f = fixture();
  const containment = createSystemdContainment("user", unit, f.deps);
  containment.assertIdle();
  expect(f.deps.show).toHaveBeenCalledWith("user", unit);
  expect(f.deps.processes).toHaveBeenCalledWith(group);
  f.properties.MainPID = "456";
  expect(() => containment.assertIdle()).toThrow(/ownership/i);
});
test("refuses launch or release while another process remains in the unit", () => {
  const f = fixture();
  const containment = createSystemdContainment("user", unit, f.deps);
  f.deps.processes.mockReturnValue("123\n456\n");
  expect(() => containment.assertIdle()).toThrow(/remaining process/i);
});
test("rejects unsafe service lifecycle properties", () => {
  for (const [key, value] of Object.entries({
    KillMode: "process",
    Delegate: "yes",
    Restart: "always",
    ExitType: "cgroup",
    SendSIGKILL: "no",
    KillSignal: "9",
  })) {
    const f = fixture();
    Object.assign(f.properties, { [key]: value });
    expect(() => createSystemdContainment("user", unit, f.deps)).toThrow(/containment/i);
  }
});
test("rejects spoofed invocation and other cgroup membership", () => {
  const f = fixture();
  f.properties.InvocationID = "b".repeat(32);
  expect(() => createSystemdContainment("user", unit, f.deps)).toThrow(/ownership/i);
  f.properties.InvocationID = invocation;
  f.deps.membership.mockReturnValue("0::/other.service\n");
  expect(() => createSystemdContainment("user", unit, f.deps)).toThrow(/ownership/i);
});
test("does not accept a missing, malformed or empty process list as proof of exit", () => {
  const f = fixture();
  const containment = createSystemdContainment("user", unit, f.deps);
  for (const list of ["", "bad", "456\n"]) {
    f.deps.processes.mockReturnValue(list);
    expect(() => containment.assertIdle()).toThrow();
  }
});

test("a stopping native unit can release an empty cgroup but cannot start another child", () => {
  const f = fixture();
  const guard = createSystemdContainment("user", unit, f.deps);
  f.properties.ActiveState = "deactivating";
  expect(() => guard.assertIdle()).toThrow(/ownership/i);
  guard.assertRelease();
  f.deps.processes.mockReturnValue("123\n456\n");
  expect(() => guard.assertRelease()).toThrow(/remaining process/i);
});

test("recovery identity is bound to the freshly verified native invocation and group", () => {
  const f = fixture();
  const guard = createSystemdContainment("user", unit, f.deps);
  expect(guard.leaseIdentity()).toEqual({
    kind: "systemd",
    scope: "user",
    unit,
    group,
    invocation,
  });
  f.deps.processes.mockReturnValue("123\n456\n");
  expect(() => guard.leaseIdentity()).toThrow(/remaining process/i);
});

test("recovery proof requires a different verified invocation of the exact same user unit and cgroup", () => {
  const f = fixture();
  const guard = createSystemdContainment("user", unit, f.deps);
  const previous = {
    kind: "systemd" as const,
    scope: "user" as const,
    unit,
    group,
    invocation: "b".repeat(32),
  };
  const scan = vi.fn();
  expect(guard.assertRecoveryOwnership(previous, scan)).toEqual(guard.leaseIdentity());
  expect(scan).toHaveBeenCalledTimes(1);
  for (const old of [
    { ...previous, invocation },
    { ...previous, invocation: "b".repeat(31) },
    { ...previous, invocation: "B".repeat(32) },
    { ...previous, invocation: "b".repeat(32) + "\n" },
    { ...previous, invocation: { toString: () => "b".repeat(32) } as unknown as string },
    { ...previous, scope: "system" as const },
    { ...previous, unit: "other.service" },
    { ...previous, group: "/other/" + unit },
    { kind: "windows-job" as const, jobName: "Local\\ssh-mcp-pro-" + "c".repeat(32) },
  ]) {
    expect(() => guard.assertRecoveryOwnership(old, scan)).toThrow(/recovery/i);
  }
  expect(scan).toHaveBeenCalledTimes(1);
});

test("recovery refuses other known agent processes and rechecks native membership after scanning", () => {
  const f = fixture();
  const guard = createSystemdContainment("user", unit, f.deps);
  const previous = {
    kind: "systemd" as const,
    scope: "user" as const,
    unit,
    group,
    invocation: "b".repeat(32),
  };
  expect(() =>
    guard.assertRecoveryOwnership(previous, () => {
      throw new Error("Another known agent process exists");
    }),
  ).toThrow(/another known agent/i);
  expect(() =>
    guard.assertRecoveryOwnership(previous, () => {
      f.deps.processes.mockReturnValue("123\n456\n");
    }),
  ).toThrow(/remaining process/i);
});

test("recovery cannot use a different invocation or group appearing during the external process scan", () => {
  const f = fixture();
  const guard = createSystemdContainment("user", unit, f.deps);
  const previous = {
    kind: "systemd" as const,
    scope: "user" as const,
    unit,
    group,
    invocation: "b".repeat(32),
  };
  expect(() =>
    guard.assertRecoveryOwnership(previous, () => {
      const nextGroup = "/different/" + unit;
      f.properties.ControlGroup = nextGroup;
      f.deps.membership.mockReturnValue("0::" + nextGroup + "\n");
    }),
  ).toThrow("Native recovery ownership changed during scan");
});

function reaper(alive: Set<number>, onSignal: (pid: number, signal: string) => void = () => {}) {
  const f = fixture();
  f.deps.processes.mockImplementation(() => [123, ...alive].join("\n") + "\n");
  const signal = vi.fn((pid: number, name: "SIGTERM" | "SIGKILL") => onSignal(pid, name));
  const pause = vi.fn(async () => {});
  return { ...f, signal, pause, deps: { ...f.deps, signal, pause, report: vi.fn() } };
}

test("settle lets a finishing leftover exit without signalling it", async () => {
  const alive = new Set<number>();
  const f = reaper(alive);
  const containment = createSystemdContainment("user", unit, f.deps);
  alive.add(456);
  f.pause.mockImplementation(async () => {
    alive.delete(456);
  });
  await containment.settle();
  expect(f.signal).not.toHaveBeenCalled();
  containment.assertIdle();
});

test("settle terminates only leftover processes of this unit, escalating to SIGKILL", async () => {
  const alive = new Set<number>();
  const f = reaper(alive, (pid, name) => {
    if (name === "SIGKILL" || pid === 456) alive.delete(pid);
  });
  const containment = createSystemdContainment("user", unit, f.deps);
  alive.add(456).add(789);
  await containment.settle();
  expect(f.signal.mock.calls).toEqual([
    [456, "SIGTERM"],
    [789, "SIGTERM"],
    [789, "SIGKILL"],
  ]);
  expect(f.deps.report).toHaveBeenCalledWith(expect.stringMatching(/2 leftover/));
});

test("settle fails closed when a leftover cannot be proven gone", async () => {
  const alive = new Set<number>();
  const f = reaper(alive);
  const containment = createSystemdContainment("user", unit, f.deps);
  alive.add(456);
  await expect(containment.settle()).rejects.toThrow(/remaining process/i);
});

test("settle signals nothing without proven ownership of the unit", async () => {
  const alive = new Set<number>();
  const f = reaper(alive);
  const containment = createSystemdContainment("user", unit, f.deps);
  alive.add(456);
  f.properties.MainPID = "999";
  await expect(containment.settle()).rejects.toThrow(/ownership/i);
  expect(f.signal).not.toHaveBeenCalled();
});
