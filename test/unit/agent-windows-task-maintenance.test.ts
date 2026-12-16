import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createWindowsTaskMaintenance } from "../../src/remote/agent-windows-task-maintenance.js";
const native = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFileSync: native.exec,
}));
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const root = resolve("fixture", "windows");
const definition = Buffer.from("fixture native task XML");
const state = {
  action: { execute: "fixture.exe", arguments: "fixture" },
  state: "Running",
  enabled: true,
  enginePid: 123,
  definition: definition.toString("base64"),
};
beforeEach(() => {
  vi.resetAllMocks();
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  vi.stubEnv("SystemRoot", root);
  native.exec.mockReturnValue(JSON.stringify(state));
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.unstubAllEnvs();
});
test("task maintenance binds every action to exact captured XML digest and current engine", () => {
  const task = createWindowsTaskMaintenance();
  const snapshot = task.capture();
  const digest = createHash("sha256").update(definition).digest("hex");
  expect(snapshot).toEqual({ ...state, definitionSha256: digest });
  const legacy = { node: "fixture-node", entry: "fixture-entry" };
  task.stop(snapshot, legacy);
  task.replace(snapshot, { execute: "new.exe", arguments: "new" });
  task.start(snapshot);
  const requests = native.exec.mock.calls.map(([shell, args, options]) => {
    expect(shell).toBe(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
    expect(args).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      expect.stringContaining("Require-Expected"),
    ]);
    expect(options).toMatchObject({
      timeout: 60000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    return [JSON.parse(options.env.SSH_MCP_TASK_MAINTENANCE), options.env.SSH_MCP_TASK_REPLACEMENT];
  });
  expect(requests).toEqual([
    [{ name: "ssh-mcp-pro-agent", operation: "capture" }, ""],
    [{ name: "ssh-mcp-pro-agent", operation: "stop", digest, legacy, enginePid: 123 }, ""],
    [
      { name: "ssh-mcp-pro-agent", operation: "replace", digest },
      JSON.stringify({ execute: "new.exe", arguments: "new" }),
    ],
    [{ name: "ssh-mcp-pro-agent", operation: "start", digest }, ""],
  ]);
});
test("task maintenance refuses invalid native platform, arbitrary task names, and malformed or oversized XML", () => {
  expect(() => createWindowsTaskMaintenance("other-task")).toThrow(/unsupported native task name/i);
  const fixture = createWindowsTaskMaintenance(
    "ssh-mcp-pro-fixture-12345678-1234-4234-8234-123456789abc",
  );
  for (const altered of [
    { definition: "!" },
    { definition: Buffer.alloc(1048577, 65).toString("base64") },
    { enginePid: -1 },
    { state: "Unknown" },
    { action: { execute: "", arguments: "" } },
  ]) {
    native.exec.mockReturnValueOnce(JSON.stringify({ ...state, ...altered }));
    expect(() => fixture.capture()).toThrow();
  }
  vi.stubEnv("SystemRoot", undefined);
  expect(() => createWindowsTaskMaintenance()).toThrow(/requires Windows/i);
  Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
  expect(() => createWindowsTaskMaintenance()).toThrow(/requires Windows/i);
});

test("write authority preflight binds to captured definition and fails closed", () => {
  const task = createWindowsTaskMaintenance();
  const snapshot = task.capture();
  native.exec.mockReturnValueOnce("allowed");
  task.assertWriteAccess(snapshot);
  expect(JSON.parse(native.exec.mock.lastCall![2].env.SSH_MCP_TASK_MAINTENANCE)).toEqual({
    name: "ssh-mcp-pro-agent",
    operation: "check-write",
    digest: snapshot.definitionSha256,
  });
  native.exec.mockReturnValueOnce("denied");
  expect(() => task.assertWriteAccess(snapshot)).toThrow(/maintenance rights/);
  native.exec.mockReturnValueOnce("unexpected");
  expect(() => task.assertWriteAccess(snapshot)).toThrow(/maintenance rights/);
  native.exec.mockImplementationOnce(() => {
    throw new Error("fixture failure");
  });
  expect(() => task.assertWriteAccess(snapshot)).toThrow(/authority could not be established/);
});
