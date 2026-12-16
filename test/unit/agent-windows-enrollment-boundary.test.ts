import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  prepareAgentEnrollmentKey,
  assertWindowsEnrollmentStorage,
} from "../../src/remote/agent-enrollment-storage.js";
import { ensureManagedBaseDirs } from "../../src/remote/agent-browser-host-fs.js";
import { assertPrivateSupervisorPaths } from "../../src/remote/agent-supervisor-permissions.js";

const native = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFileSync: native.exec,
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
let root: string;
let config: string;
let key: string;
beforeEach(() => {
  root = mkdtempSync(join(realpathSync.native(tmpdir()), "ssh-native-enrollment-boundary-"));
  config = join(root, "agent", "agent.json");
  key = join(root, "agent", "agent-ed25519.json");
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  vi.stubEnv("SystemRoot", root);
  native.exec.mockReset();
  native.exec.mockImplementation((_command, _args, options) => {
    if (options.env.SSH_MCP_ENROLLMENT_DIRECTORY) {
      mkdirSync(options.env.SSH_MCP_ENROLLMENT_DIRECTORY, { mode: 0o700 });
    }
    return Buffer.alloc(0);
  });
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

test("checks the new directory and files using noninteractive native processes with no stdin", () => {
  prepareAgentEnrollmentKey(config, key);
  writeFileSync(config, "fixture", { mode: 0o600 });
  assertWindowsEnrollmentStorage(config, key);
  expect(native.exec).toHaveBeenCalledTimes(4);
  for (const [command, args, options] of native.exec.mock.calls) {
    expect(command).toBe(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
    expect(args.slice(0, 4)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
    expect(options).toMatchObject({
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10000,
      windowsHide: true,
    });
  }
  expect(native.exec.mock.calls[1]![2].env.SSH_MCP_PRIVATE_PATHS.split("\n")).toEqual([
    join(root, "agent"),
  ]);
  expect(native.exec.mock.calls[3]![2].env.SSH_MCP_PRIVATE_PATHS.split("\n")).toEqual([
    join(root, "agent"),
    key,
    config,
  ]);
});

test.each([
  [
    Object.assign(new Error("private native stderr"), { code: "ETIMEDOUT" }),
    "Windows private ACL verification timed out",
  ],
  [
    new Error("private native stderr"),
    "Windows supervisor path must have a private owner-controlled ACL",
  ],
  [null, "Windows supervisor path must have a private owner-controlled ACL"],
])("fails closed before writing credentials when native verification fails", (failure, message) => {
  mkdirSync(join(root, "agent"), { mode: 0o700 });
  native.exec.mockImplementationOnce(() => {
    throw failure;
  });
  expect(() => prepareAgentEnrollmentKey(config, key)).toThrow(message);
  expect(existsSync(key)).toBe(false);
  expect(existsSync(config)).toBe(false);
});

test.each([
  [
    Object.assign(new Error("private native stderr"), { code: "ETIMEDOUT" }),
    "Windows enrollment directory creation timed out",
  ],
  [new Error("private native stderr"), "Could not create a private Windows enrollment directory"],
  [null, "Could not create a private Windows enrollment directory"],
])("fails closed on native creation failure", (failure, message) => {
  native.exec.mockImplementationOnce(() => {
    throw failure;
  });
  expect(() => prepareAgentEnrollmentKey(config, key)).toThrow(message);
  expect(existsSync(key)).toBe(false);
  expect(existsSync(config)).toBe(false);
});

test.each([undefined, "relative"])(
  "rejects an unavailable or relative Windows system directory",
  (systemRoot) => {
    vi.stubEnv("SystemRoot", systemRoot);
    expect(() => prepareAgentEnrollmentKey(config, key)).toThrow(
      "Windows system directory unavailable",
    );
    expect(() => assertPrivateSupervisorPaths([{ path: root, kind: "directory" }])).toThrow(
      "Windows system directory unavailable",
    );
    expect(native.exec).not.toHaveBeenCalled();
  },
);

test("passes literal Unicode paths as data without loading PowerShell utility modules", () => {
  const file = join(root, "Türkçe & [fixture] ' file.json");
  writeFileSync(file, "fixture", { mode: 0o600 });
  assertPrivateSupervisorPaths([
    { path: root, kind: "directory" },
    { path: file, kind: "file" },
  ]);
  const [, args, options] = native.exec.mock.calls[0]!;
  expect(args[4]).toContain("$PSModuleAutoLoadingPreference='None'");
  expect(args[4]).not.toContain("ConvertFrom-Json");
  expect(args[4]).not.toContain(file);
  expect(options.env.SSH_MCP_PRIVATE_PATHS.split("\n")).toEqual([root, file]);
});

test.skipIf(process.platform === "win32")(
  "rejects ambiguous path delimiters before invoking native verification",
  () => {
    const file = join(root, "invalid\npath");
    writeFileSync(file, "fixture", { mode: 0o600 });
    expect(() => assertPrivateSupervisorPaths([{ path: file, kind: "file" }])).toThrow(
      "Invalid Windows ACL path",
    );
    expect(native.exec).not.toHaveBeenCalled();
  },
);

test("Windows browser host creates only missing product directories with the shared private ACL helper", () => {
  const product = join(root, "ssh-mcp-pro");
  const host = join(product, "browser-host");
  ensureManagedBaseDirs("win32", root, root);
  expect(
    native.exec.mock.calls.map((c) => c[2].env.SSH_MCP_ENROLLMENT_DIRECTORY).filter(Boolean),
  ).toEqual([product, host]);
  expect(existsSync(host)).toBe(true);
  const create = native.exec.mock.calls[0]![1][4];
  expect(create).toContain("SetAccessRuleProtection($true,$false)");
  expect(create).toContain("Directory]::CreateDirectory($path,$acl)");
  expect(create).not.toContain("SetAccessControl");
  native.exec.mockClear();
  ensureManagedBaseDirs("win32", root, root);
  expect(native.exec).toHaveBeenCalledTimes(2);
  expect(native.exec.mock.calls.every((c) => !c[2].env.SSH_MCP_ENROLLMENT_DIRECTORY)).toBe(true);
});
test("Windows browser host does not create a child if existing product root ACL fails", () => {
  const product = join(root, "ssh-mcp-pro");
  mkdirSync(product);
  native.exec.mockImplementationOnce(() => {
    throw new Error("private ACL failure");
  });
  expect(() => ensureManagedBaseDirs("win32", root, root)).toThrow(/private owner-controlled ACL/);
  expect(existsSync(join(product, "browser-host"))).toBe(false);
  expect(native.exec).toHaveBeenCalledTimes(1);
  expect(native.exec.mock.calls[0]![2].env.SSH_MCP_ENROLLMENT_DIRECTORY).toBeUndefined();
});

test.skipIf(process.platform === "win32")(
  "refuses a redirected Windows creation parent before any native process runs",
  () => {
    const real = join(root, "real");
    const redirected = join(root, "redirected");
    mkdirSync(real);
    symlinkSync(real, redirected);
    expect(() => ensureManagedBaseDirs("win32", redirected, redirected)).toThrow(
      /non-redirected parent/,
    );
    expect(existsSync(join(real, "ssh-mcp-pro"))).toBe(false);
    expect(native.exec).not.toHaveBeenCalled();
  },
);
