import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  authorizeSystemdRecoveryRequest,
  authorizeWindowsRecoveryRequest,
  consumeSystemdRecoveryRequest,
  consumeWindowsRecoveryRequest,
} from "../../src/remote/agent-supervisor-recovery-request.js";
const io = vi.hoisted(() => ({
  record: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  sync: vi.fn(),
  unchanged: vi.fn(),
  stat: vi.fn(),
  unlink: vi.fn(),
}));
vi.mock("../../src/remote/agent-supervisor-lease.js", () => ({
  readSupervisorLeaseRecord: io.record,
}));
vi.mock("../../src/remote/agent-supervisor-lease-io.js", () => ({
  readLeaseSnapshot: io.read,
  writeExclusive: io.write,
  syncLeaseDirectory: io.sync,
  assertUnchangedLease: io.unchanged,
  isExisting: (e: unknown) => e instanceof Error && "code" in e && e.code === "EEXIST",
}));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  lstatSync: io.stat,
  unlinkSync: io.unlink,
}));
const id = "12345678-1234-4234-8234-123456789abc";
const identity = { deviceId: "agt_fixture", fingerprint: "a".repeat(64) };
const task = "b".repeat(64);
const windows = {
  kind: "windows-job",
  jobName: "Local\\ssh-mcp-pro-" + "c".repeat(32),
  session: { sessionId: 1, authenticationId: "d".repeat(16), userSid: "S-1-5-21-100" },
  logonProof: { ciphertext: "e".repeat(64), digest: "f".repeat(64) },
};
const linux = { kind: "systemd", scope: "user", unit: "ssh-mcp-pro-agent.service" };
const record = (native: unknown) => ({ id, binding: { native } });
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const on = (value: string) =>
  Object.defineProperty(process, "platform", { configurable: true, value });
const dir = "synthetic-owner-controlled-directory";
const request = (overrides: Record<string, unknown> = {}) => ({
  schema: 1,
  expectedId: id,
  ...identity,
  issuedAt: 1000,
  ...overrides,
});
function bytes(value: unknown) {
  return { bytes: Buffer.from(JSON.stringify(value) + "\n"), info: { ino: 1, dev: 1, ctimeMs: 1 } };
}
beforeEach(() => {
  vi.resetAllMocks();
  io.stat.mockReturnValue({});
  io.record.mockReturnValue(record(windows));
  io.read.mockReturnValue(
    bytes({ schema: 1, expectedId: id, ...identity, taskDigest: task, issuedAt: 1000 }),
  );
});
afterEach(() => Object.defineProperty(process, "platform", platform));
test("Windows authorization binds the exact sealed lease and confirms durable bytes", () => {
  on("win32");
  expect(authorizeWindowsRecoveryRequest(dir, identity, id, task, 1000)).toBe(301000);
  expect(io.write.mock.calls[0]![1]).toBe(
    JSON.stringify({ schema: 1, expectedId: id, ...identity, taskDigest: task, issuedAt: 1000 }) +
      "\n",
  );
  expect(io.sync).not.toHaveBeenCalled();
  for (const old of [
    { id: "wrong", binding: { native: windows } },
    { id },
    record(linux),
    record({ ...windows, session: undefined }),
    record({ ...windows, logonProof: undefined }),
  ]) {
    io.record.mockReturnValueOnce(old);
    expect(() => authorizeWindowsRecoveryRequest(dir, identity, id, task, 1000)).toThrow(
      /confirmation|sealed/i,
    );
  }
  expect(io.write).toHaveBeenCalledTimes(1);
  io.read.mockReturnValueOnce(bytes(request({ taskDigest: "0".repeat(64) })));
  expect(() => authorizeWindowsRecoveryRequest(dir, identity, id, task, 1000)).toThrow(
    /write could not be verified/i,
  );
  io.write.mockImplementationOnce(() => {
    throw Object.assign(Error("exists"), { code: "EEXIST" });
  });
  expect(() => authorizeWindowsRecoveryRequest(dir, identity, id, task, 1000)).toThrow(
    /already exists/i,
  );
  io.write.mockImplementationOnce(() => {
    throw Error("write failed");
  });
  expect(() => authorizeWindowsRecoveryRequest(dir, identity, id, task, 1000)).toThrow(
    "write failed",
  );
});
test("Windows consumption refuses missing, unreadable, changed or mismatched requests without unlinking", () => {
  on("win32");
  io.stat.mockImplementationOnce(() => {
    throw Object.assign(Error("missing"), { code: "ENOENT" });
  });
  expect(
    consumeWindowsRecoveryRequest(
      dir,
      () => identity,
      () => task,
      2000,
    ),
  ).toBeUndefined();
  io.stat.mockImplementationOnce(() => {
    throw Error("access refused");
  });
  expect(() =>
    consumeWindowsRecoveryRequest(
      dir,
      () => identity,
      () => task,
      2000,
    ),
  ).toThrow("access refused");
  for (const altered of [
    { deviceId: "other" },
    { fingerprint: "0".repeat(64) },
    { taskDigest: "0".repeat(64) },
    { taskDigest: undefined },
  ]) {
    io.read.mockReturnValueOnce(bytes(request({ taskDigest: task, ...altered })));
    expect(() =>
      consumeWindowsRecoveryRequest(
        dir,
        () => identity,
        () => task,
        2000,
      ),
    ).toThrow(/identity changed/i);
  }
  io.unchanged.mockImplementationOnce(() => {
    throw Error("request changed");
  });
  expect(() =>
    consumeWindowsRecoveryRequest(
      dir,
      () => identity,
      () => task,
      2000,
    ),
  ).toThrow("request changed");
  expect(io.unlink).not.toHaveBeenCalled();
  expect(
    consumeWindowsRecoveryRequest(
      dir,
      () => identity,
      () => task,
      2000,
    ),
  ).toBe(id);
  expect(io.unlink).toHaveBeenCalledTimes(1);
  expect(io.sync).not.toHaveBeenCalled();
});
test("Linux authorization accepts only the fixed user unit and rejects Windows requests", () => {
  on("linux");
  for (const old of [
    { id },
    record(windows),
    record({ ...linux, scope: "system" }),
    record({ ...linux, unit: "foreign.service" }),
  ]) {
    io.record.mockReturnValueOnce(old);
    expect(() => authorizeSystemdRecoveryRequest(dir, identity, id, 1000)).toThrow(/bound Linux/i);
  }
  io.record.mockReturnValue(record(linux));
  expect(authorizeSystemdRecoveryRequest(dir, identity, id, 1000)).toBe(301000);
  expect(io.sync).toHaveBeenCalledWith(dir);
  expect(() => consumeSystemdRecoveryRequest(dir, () => identity, 2000)).toThrow(
    /native task identity/i,
  );
  io.read.mockReturnValue(bytes(request()));
  expect(consumeSystemdRecoveryRequest(dir, () => identity, 2000)).toBe(id);
  expect(consumeSystemdRecoveryRequest(dir, () => identity, 999)).toBeUndefined();
  expect(consumeSystemdRecoveryRequest(dir, () => identity, 301000)).toBeUndefined();
  expect(io.unlink).toHaveBeenCalledTimes(3);
  on("win32");
  expect(() => authorizeSystemdRecoveryRequest(dir, identity, id)).toThrow(/Linux/i);
  expect(() => consumeSystemdRecoveryRequest(dir, () => identity)).toThrow(/Linux/i);
});
