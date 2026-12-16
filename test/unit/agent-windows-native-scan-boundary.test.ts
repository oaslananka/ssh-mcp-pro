import { resolve, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  inspectExternalWindowsAgents,
  assertNoWindowsPrecutoverAgents,
  assertNoExternalWindowsAgents,
} from "../../src/remote/agent-windows-process-scan.js";

const native = vi.hoisted(() => ({ exec: vi.fn(), identity: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFileSync: native.exec,
}));
vi.mock("../../src/remote/agent-windows-containment.js", () => ({
  createWindowsContainment: () => ({ leaseIdentity: native.identity }),
}));
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const root = resolve("fixture", "windows");
const identity = {
  kind: "windows-job",
  jobName: "Local\\ssh-mcp-pro-" + "a".repeat(32),
  session: { sessionId: 1, authenticationId: "b".repeat(16), userSid: "S-1-5-21-100" },
};
const row = (pid: number, name: string, commandLine: string | null, owner: string) => ({
  pid,
  name,
  commandLine,
  owner,
});
beforeEach(() => {
  vi.resetAllMocks();
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  vi.stubEnv("SystemRoot", root);
  native.identity.mockReturnValue(identity);
  native.exec.mockReturnValue("[]");
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.unstubAllEnvs();
});
test("native process evidence bounds the actual query and only returns known or ambiguous relevant candidates", () => {
  native.exec.mockReturnValue(
    JSON.stringify([
      row(123, "node.exe", "node C:/fixture/agent-bin.js run", "same"),
      row(124, "node.exe", "node C:/fixture/worker.js", "same"),
      row(125, "node.exe", "node C:/fixture/agent.mjs", "other"),
      row(126, "powershell.exe", "powershell -EncodedCommand fixture", "unknown"),
      row(127, "node.exe", null, "unknown"),
    ]),
  );
  expect(inspectExternalWindowsAgents()).toEqual([
    { pid: 123, kind: "known", owner: "same" },
    { pid: 126, kind: "ambiguous", owner: "unknown" },
    { pid: 127, kind: "ambiguous", owner: "unknown" },
  ]);
  const [command, args, options] = native.exec.mock.calls[0]!;
  expect(command).toBe(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
  expect(args).toEqual([
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    expect.stringContaining("GetOwnerSid"),
  ]);
  expect(options).toMatchObject({ timeout: 30000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  expect(JSON.parse(options.env.SSH_MCP_RECOVERY_SCAN)).toMatchObject({
    sid: identity.session.userSid,
    pid: process.pid,
    hostPid: process.ppid,
  });
  expect(() => assertNoExternalWindowsAgents()).toThrow(/known agent process exists.*123/);
  native.exec.mockReturnValue(
    JSON.stringify([row(126, "powershell.exe", "powershell -EncodedCommand fixture", "unknown")]),
  );
  expect(() => assertNoExternalWindowsAgents()).toThrow(
    /Ambiguous Windows agent process exists.*126/,
  );
  native.exec.mockReturnValue(JSON.stringify([row(125, "node.exe", "node agent.mjs", "other")]));
  expect(() => assertNoExternalWindowsAgents()).not.toThrow();
});
test("native scan fails closed on malformed, oversized, inaccessible or changed native evidence", () => {
  for (const value of [
    "not json",
    JSON.stringify([row(0, "node.exe", "node agent.mjs", "same")]),
    JSON.stringify([row(123, "node.exe", "node agent.mjs", "unexpected")]),
    JSON.stringify([row(123, "node.exe", "x".repeat(32768), "same")]),
  ]) {
    native.exec.mockReturnValueOnce(value);
    expect(() => inspectExternalWindowsAgents()).toThrow(/scan could not be established/i);
  }
  native.exec.mockImplementationOnce(() => {
    throw Error("native query denied");
  });
  expect(() => inspectExternalWindowsAgents()).toThrow(/scan could not be established/i);
  native.identity.mockReturnValueOnce({ ...identity, session: undefined });
  expect(() => inspectExternalWindowsAgents()).toThrow(/session binding/i);
  native.identity
    .mockReturnValueOnce(identity)
    .mockReturnValueOnce({ ...identity, jobName: "Local\\ssh-mcp-pro-" + "c".repeat(32) });
  expect(() => inspectExternalWindowsAgents()).toThrow(/identity changed/i);
  vi.stubEnv("SystemRoot", "relative");
  expect(() => inspectExternalWindowsAgents()).toThrow(/directory unavailable/i);
  vi.stubEnv("SystemRoot", undefined);
  expect(() => inspectExternalWindowsAgents()).toThrow(/directory unavailable/i);
});

test("standalone precutover scan keeps conservative classification and has no host exception", () => {
  assertNoWindowsPrecutoverAgents();
  expect(native.identity).not.toHaveBeenCalled();
  expect(JSON.parse(native.exec.mock.lastCall![2].env.SSH_MCP_RECOVERY_SCAN)).toMatchObject({
    sid: null,
    pid: process.pid,
    hostPid: 0,
  });
  for (const owner of ["same", "unknown"]) {
    native.exec.mockReturnValueOnce(
      JSON.stringify([row(128, "node.exe", "node agent.mjs", owner)]),
    );
    expect(() => assertNoWindowsPrecutoverAgents()).toThrow(/PID 128/);
  }
  native.exec.mockReturnValueOnce(
    JSON.stringify([row(128, "node.exe", "node agent.mjs", "other")]),
  );
  expect(() => assertNoWindowsPrecutoverAgents()).not.toThrow();
  Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
  expect(() => assertNoWindowsPrecutoverAgents()).toThrow(/directory unavailable/);
});
