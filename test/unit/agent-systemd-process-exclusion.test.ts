import { beforeEach, expect, test, vi } from "vitest";
import { assertNoKnownAgents } from "../../src/remote/agent-systemd-process-scan.js";
const proc = vi.hoisted(() => ({ list: vi.fn(), stat: vi.fn(), read: vi.fn() }));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  readdirSync: proc.list,
  lstatSync: proc.stat,
  readFileSync: proc.read,
}));
const uid = 1000;
const allowed = process.pid + 100000;
const candidate = allowed + 1;
beforeEach(() => {
  vi.resetAllMocks();
  proc.list.mockReturnValue(["self", String(process.pid), String(allowed), String(candidate)]);
  proc.stat.mockReturnValue({ uid });
  proc.read.mockReturnValue(Buffer.from("/usr/bin/node\0/fixture/worker.mjs\0"));
});
test("native scanner excludes only self, authorized process and verified other users", () => {
  expect(() => assertNoKnownAgents(uid, allowed)).not.toThrow();
  expect(proc.stat).toHaveBeenCalledTimes(1);
  expect(proc.stat).toHaveBeenCalledWith("/proc/" + candidate);
  proc.stat.mockReturnValueOnce({ uid: 1001 });
  proc.read.mockClear();
  expect(() => assertNoKnownAgents(uid, allowed)).not.toThrow();
  expect(proc.read).not.toHaveBeenCalled();
});
test("native scanner rejects same-owner known and ambiguous launches", () => {
  proc.read.mockReturnValueOnce(Buffer.from("/usr/bin/node\0/fixture/agent-bin.js\0run\0"));
  expect(() => assertNoKnownAgents(uid, allowed)).toThrow(
    "Another known agent process exists (PID " + candidate + ")",
  );
  proc.read.mockReturnValueOnce(Buffer.from("/usr/bin/node\0/fixture/agent.mjs\0"));
  expect(() => assertNoKnownAgents(uid, allowed)).toThrow(
    "Ambiguous agent.mjs process exists (PID " + candidate + ")",
  );
});
test("native scanner tolerates vanished processes but refuses unavailable evidence", () => {
  for (const code of ["ENOENT", "ESRCH"]) {
    proc.stat.mockImplementationOnce(() => {
      throw Object.assign(Error("vanished"), { code });
    });
    expect(() => assertNoKnownAgents(uid, allowed)).not.toThrow();
    proc.read.mockImplementationOnce(() => {
      throw Object.assign(Error("vanished"), { code });
    });
    expect(() => assertNoKnownAgents(uid, allowed)).not.toThrow();
  }
  proc.read.mockImplementationOnce(() => {
    throw Object.assign(Error("denied"), { code: "EACCES" });
  });
  expect(() => assertNoKnownAgents(uid, allowed)).toThrow("denied");
  proc.read.mockImplementationOnce(() => {
    throw Error("unexpected process failure");
  });
  expect(() => assertNoKnownAgents(uid, allowed)).toThrow("unexpected process failure");
});
