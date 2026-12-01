import { expect, test, vi } from "vitest";
import { runSystemdSupervisor } from "../../src/remote/agent-systemd-supervisor.js";

const args = ["agt_fixture", "1.20.0", "a".repeat(64), "b".repeat(40)];
function fixture() {
  const native = {
    kind: "systemd" as const,
    scope: "user" as const,
    unit: "ssh-mcp-pro-agent.service",
    group: "/user.slice/ssh-mcp-pro-agent.service",
    invocation: "a".repeat(32),
  };
  const containment = {
    assertIdle: vi.fn(),
    assertRelease: vi.fn(),
    leaseIdentity: vi.fn(() => native),
    assertRecoveryOwnership: vi.fn((_previous: unknown, scan: () => void) => {
      scan();
      return native;
    }),
  };
  const createContainment = vi.fn(() => containment);
  const assertNoSystemService = vi.fn();
  const run = vi.fn(async (_options: unknown) => {});
  const report = vi.fn();
  const assertNoOtherAgents = vi.fn();
  const consumeRecovery = vi.fn<() => string | undefined>(() => undefined);
  const deps = {
    createContainment,
    assertNoSystemService,
    assertNoOtherAgents,
    consumeRecovery,
    run,
    report,
  };
  return {
    deps,
    containment,
    createContainment,
    assertNoSystemService,
    assertNoOtherAgents,
    consumeRecovery,
    run,
    report,
    native,
  };
}
test("starts only the fixed user service with an exact staged reference", async () => {
  const f = fixture();
  await runSystemdSupervisor(args, f.deps);
  expect(f.createContainment).toHaveBeenCalledExactlyOnceWith("user", "ssh-mcp-pro-agent.service");
  expect(f.assertNoSystemService).toHaveBeenCalledTimes(1);
  expect(f.run).toHaveBeenCalledWith(
    expect.objectContaining({
      deviceId: args[0],
      baseline: { kind: "staged", version: args[1], sha256: args[2], sourceSha: args[3] },
      containment: f.containment,
      verification: { mode: "online" },
    }),
  );
});
test("offline selection is explicit and invalid args fail before native checks", async () => {
  const f = fixture();
  await runSystemdSupervisor([...args, "--offline"], f.deps);
  expect(f.run).toHaveBeenCalledWith(
    expect.objectContaining({ verification: { mode: "offline" } }),
  );
  f.run.mockClear();
  f.createContainment.mockClear();
  for (const invalid of [
    [],
    [...args, "--force"],
    [args[0], "../escape", args[2], args[3]],
    ["", ...args.slice(1)],
    [...args.slice(0, 2), "wrong", args[3]],
  ]) {
    await expect(runSystemdSupervisor(invalid, f.deps)).rejects.toThrow(/usage/i);
  }
  expect(f.createContainment).not.toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
});
test("an existing system service or unproven native ownership blocks the launcher", async () => {
  const f = fixture();
  f.assertNoSystemService.mockImplementationOnce(() => {
    throw new Error("system service exists");
  });
  await expect(runSystemdSupervisor(args, f.deps)).rejects.toThrow("system service exists");
  f.createContainment.mockImplementationOnce(() => {
    throw new Error("no ownership");
  });
  await expect(runSystemdSupervisor(args, f.deps)).rejects.toThrow("no ownership");
  expect(f.run).not.toHaveBeenCalled();
});

test("explicit exact lease confirmation routes only through native Linux recovery proof", async () => {
  const f = fixture();
  const id = "12345678-1234-4234-8234-123456789abc";
  await runSystemdSupervisor([...args, "--recover-lease=" + id], f.deps);
  const options = f.run.mock.calls[0]![0] as {
    recovery: { expectedId: string; proveOwnership(previous: unknown): unknown };
  };
  expect(options.recovery.expectedId).toBe(id);
  const previous = { ...f.native, invocation: "b".repeat(32) };
  expect(options.recovery.proveOwnership(previous)).toEqual(f.native);
  expect(f.containment.assertRecoveryOwnership).toHaveBeenCalledWith(
    previous,
    expect.any(Function),
  );
  expect(f.assertNoOtherAgents).toHaveBeenCalledTimes(1);
  expect(f.assertNoSystemService).toHaveBeenCalledTimes(2);
});

test("invalid recovery confirmation fails before checking native ownership", async () => {
  const f = fixture();
  await expect(runSystemdSupervisor([...args, "--recover-lease=all"], f.deps)).rejects.toThrow(
    /usage/i,
  );
  expect(f.createContainment).not.toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
});

test("a one-time owner recovery request is consumed only after native ownership checks", async () => {
  const f = fixture();
  const id = "12345678-1234-4234-8234-123456789abc";
  f.consumeRecovery.mockReturnValueOnce(id);
  await runSystemdSupervisor(args, f.deps);
  expect(f.consumeRecovery).toHaveBeenCalledTimes(1);
  expect(f.run).toHaveBeenCalledWith(
    expect.objectContaining({ recovery: expect.objectContaining({ expectedId: id }) }),
  );
  f.run.mockClear();
  await runSystemdSupervisor(args, f.deps);
  expect(f.run.mock.calls[0]![0]).not.toHaveProperty("recovery");
  f.consumeRecovery.mockClear();
  f.assertNoSystemService.mockImplementationOnce(() => {
    throw Error("system service exists");
  });
  await expect(runSystemdSupervisor(args, f.deps)).rejects.toThrow("system service exists");
  expect(f.consumeRecovery).not.toHaveBeenCalled();
});

test("two simultaneous recovery authorization sources fail closed", async () => {
  const f = fixture();
  const id = "12345678-1234-4234-8234-123456789abc";
  f.consumeRecovery.mockReturnValueOnce(id);
  await expect(runSystemdSupervisor([...args, "--recover-lease=" + id], f.deps)).rejects.toThrow(
    /conflicting/i,
  );
  expect(f.run).not.toHaveBeenCalled();
});
