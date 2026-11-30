import { expect, test, vi } from "vitest";
import { runSystemdSupervisor } from "../../src/remote/agent-systemd-supervisor.js";

const args = ["agt_fixture", "1.20.0", "a".repeat(64), "b".repeat(40)];
function fixture() {
  const containment = { assertIdle: vi.fn(), assertRelease: vi.fn() };
  const createContainment = vi.fn(() => containment);
  const assertNoSystemService = vi.fn();
  const run = vi.fn(async () => {});
  const report = vi.fn();
  const deps = { createContainment, assertNoSystemService, run, report };
  return { deps, containment, createContainment, assertNoSystemService, run, report };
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
