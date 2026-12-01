import { join, dirname, resolve } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  assertTrustedSystemGh,
  createLinuxReconstructionTools,
  systemGhAttestationCommand,
} from "../../src/remote/agent-trusted-linux-tools.js";
import {
  createWindowsReconstructionTools,
  windowsGhAttestationCommand,
} from "../../src/remote/agent-trusted-windows-tools.js";

const mocked = vi.hoisted(() => ({
  stat: vi.fn(),
  realpath: vi.fn(),
  readdir: vi.fn(),
  read: vi.fn(),
  exec: vi.fn(),
  tree: vi.fn(),
  canonical: vi.fn(),
  windowsRoot: vi.fn(),
}));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  lstatSync: mocked.stat,
  realpathSync: mocked.realpath,
  readdirSync: mocked.readdir,
  readFileSync: mocked.read,
}));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  Object.defineProperty(mocked.exec, promisify.custom, {
    configurable: true,
    value: (file: unknown, args: unknown, options: unknown) =>
      new Promise((resolve, reject) =>
        mocked.exec(file, args, options, (error: unknown, stdout: unknown, stderr: unknown) =>
          error ? reject(error) : resolve({ stdout, stderr }),
        ),
      ),
  });
  return { ...actual, execFile: mocked.exec };
});
vi.mock("../../src/remote/agent-windows-tree-permissions.js", () => ({
  assertWindowsOwnedTree: mocked.tree,
  canonical: mocked.canonical,
  windowsRoot: mocked.windowsRoot,
}));
const node = resolve("/fixture/node/bin/node");
const npmRoot = join(dirname(dirname(node)), "lib", "node_modules", "npm");
const cli = join(npmRoot, "bin", "npm-cli.js");
const tools = resolve("/fixture/program-files");
const windowsNode = join(tools, "nodejs", "node.exe");
const windowsNpm = join(dirname(windowsNode), "node_modules", "npm");
const windowsCli = join(windowsNpm, "bin", "npm-cli.js");
const gh = join(tools, "GitHub CLI", "gh.exe");
const system = resolve("/fixture/windows");
const uid = process.getuid?.() ?? 1000;
const execPath = process.execPath;
function file(mode = 0o755, nlink = 1, owner = uid) {
  return { uid: owner, mode, nlink, isFile: () => true, isDirectory: () => false };
}
function dir(mode = 0o755, owner = uid) {
  return { uid: owner, mode, nlink: 1, isFile: () => false, isDirectory: () => true };
}
function linuxStats(path: string) {
  if (path === "/usr/bin/gh") return file(0o755, 1, 0);
  if (path === "/usr" || path === "/usr/bin" || path === "/") return dir(0o755, 0);
  if ([node, cli, join(npmRoot, "package.json")].includes(path)) return file();
  return dir();
}
function success() {
  mocked.exec.mockImplementation((_file, _args, _options, callback) =>
    callback(null, "fixture output", ""),
  );
}
beforeEach(() => {
  vi.resetAllMocks();
  mocked.realpath.mockImplementation((path) => path);
  mocked.canonical.mockImplementation((path) => path);
  mocked.windowsRoot.mockReturnValue(system);
  mocked.stat.mockImplementation(linuxStats);
  mocked.readdir.mockImplementation((path) =>
    path === npmRoot
      ? ["package.json", "bin"]
      : path === join(npmRoot, "bin")
        ? ["npm-cli.js"]
        : [],
  );
  mocked.read.mockReturnValue(JSON.stringify({ name: "npm", version: "11.16.0" }));
  success();
});
afterEach(() => {
  process.execPath = execPath;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
function linuxFixture() {
  process.execPath = node;
}

test.skipIf(process.platform !== "linux" || uid === 0)(
  "Linux tools bind exact local executables and recheck owner-controlled npm tree on every run",
  async () => {
    linuxFixture();
    const runner = createLinuxReconstructionTools();
    expect(runner.node).toBe(node);
    const env = { HOME: "/isolated/home", PATH: "/usr/bin:/bin" };
    expect(await runner.npm(["ci", "--ignore-scripts"], "/isolated", env)).toBe("fixture output");
    expect(mocked.exec).toHaveBeenLastCalledWith(
      node,
      [cli, "ci", "--ignore-scripts"],
      expect.objectContaining({ cwd: "/isolated", env, timeout: 180000 }),
      expect.any(Function),
    );
    mocked.stat.mockImplementation((path) => (path === cli ? file(0o777) : linuxStats(path)));
    await expect(runner.npm(["ci"], "/isolated", env)).rejects.toThrow("not owner controlled");
    expect(mocked.exec).toHaveBeenCalledTimes(1);
  },
);
test.skipIf(process.platform !== "linux" || uid === 0)(
  "Linux reconstruction rejects redirected, nonexecutable, linked and obsolete tool files before execution",
  () => {
    linuxFixture();
    mocked.realpath.mockImplementation((path) =>
      path === node ? node : path === "/usr/bin/gh" ? "/tmp/untrusted-gh" : path,
    );
    expect(() => assertTrustedSystemGh()).toThrow("Trusted system GitHub CLI");
    mocked.realpath.mockImplementation((path) => path);
    mocked.stat.mockImplementation((path) => (path === node ? file(0o644) : linuxStats(path)));
    expect(() => createLinuxReconstructionTools()).toThrow(
      "Invalid local reconstruction tool path",
    );
    mocked.stat.mockImplementation((path) => (path === cli ? file(0o755, 2) : linuxStats(path)));
    expect(() => createLinuxReconstructionTools()).toThrow("Unsupported redirected or linked");
    mocked.stat.mockImplementation(linuxStats);
    mocked.read.mockReturnValueOnce(JSON.stringify({ name: "npm", version: "11.15.0" }));
    expect(() => createLinuxReconstructionTools()).toThrow("11.16.0 or later");
    expect(mocked.exec).not.toHaveBeenCalled();
  },
);
test.skipIf(process.platform !== "linux" || uid === 0)(
  "Linux tool commands strip caller certificate overrides and report failed npm without executing a shell",
  async () => {
    linuxFixture();
    mocked.stat.mockImplementation((path) =>
      path === "/usr/bin/gh"
        ? file(0o755, 1, 0)
        : path.startsWith("/usr") || path === "/"
          ? dir(0o755, 0)
          : linuxStats(path),
    );
    expect(
      await systemGhAttestationCommand(["attestation", "verify"], {
        PATH: "/untrusted",
        SSL_CERT_FILE: "/untrusted",
        SSL_CERT_DIR: "/untrusted",
      }),
    ).toBe("fixture output");
    expect(mocked.exec).toHaveBeenCalledWith(
      "/usr/bin/gh",
      ["attestation", "verify"],
      expect.objectContaining({ env: { PATH: "/usr/bin:/bin" } }),
      expect.any(Function),
    );
    const runner = createLinuxReconstructionTools();
    mocked.exec.mockImplementation((_file, _args, _options, callback) =>
      callback(Error("fixture error")),
    );
    await expect(runner.npm(["ci"], "/isolated", { HOME: "/isolated" })).rejects.toThrow(
      "Trusted npm reconstruction step failed: ci",
    );
  },
);
function windowsFixture() {
  vi.stubEnv("ProgramFiles", tools);
  process.execPath = windowsNode;
  mocked.stat.mockImplementation((path) =>
    [windowsNode, windowsCli, gh].includes(path) ? file() : dir(),
  );
}
test("Windows tools require the installed Node, isolated user environment and trusted tool tree", async () => {
  windowsFixture();
  const runner = createWindowsReconstructionTools();
  expect(runner.node).toBe(windowsNode);
  await expect(runner.npm(["ci"], "/isolated", {})).rejects.toThrow(
    "Missing isolated reconstruction environment",
  );
  const env = { HOME: "isolated-home", TMPDIR: "isolated-temp", PATH: "untrusted" };
  expect(await runner.npm(["ci"], "/isolated", env)).toBe("fixture output");
  expect(mocked.tree).toHaveBeenCalledWith(windowsNpm, "tool");
  expect(mocked.exec).toHaveBeenCalledWith(
    windowsNode,
    [windowsCli, "ci"],
    expect.objectContaining({
      cwd: "/isolated",
      env: expect.objectContaining({
        HOME: env.HOME,
        PATH: join(system, "System32"),
        USERPROFILE: env.HOME,
        APPDATA: env.HOME,
        LOCALAPPDATA: env.HOME,
        TEMP: env.TMPDIR,
        TMP: env.TMPDIR,
        ComSpec: join(system, "System32", "cmd.exe"),
      }),
      windowsHide: true,
    }),
    expect.any(Function),
  );
  mocked.exec.mockImplementation((_file, _args, _options, callback) =>
    callback(Error("fixture failure")),
  );
  await expect(runner.npm(["ci"], "/isolated", env)).rejects.toThrow(
    "Trusted npm reconstruction step failed: ci",
  );
});
test("Windows reconstruction refuses a missing Program Files, wrong running Node, linked executables and obsolete npm", () => {
  windowsFixture();
  vi.stubEnv("ProgramFiles", undefined);
  expect(() => createWindowsReconstructionTools()).toThrow("Program Files directory unavailable");
  vi.stubEnv("ProgramFiles", tools);
  process.execPath = resolve("/fixture/other/node.exe");
  expect(() => createWindowsReconstructionTools()).toThrow("Use the trusted Program Files Node");
  process.execPath = windowsNode;
  mocked.stat.mockReturnValueOnce(file(0o755, 2));
  expect(() => createWindowsReconstructionTools()).toThrow("Invalid Windows reconstruction tool");
  mocked.read.mockReturnValueOnce(JSON.stringify({ name: "npm", version: "11.15.0" }));
  expect(() => createWindowsReconstructionTools()).toThrow("11.16.0 or later");
  expect(mocked.exec).not.toHaveBeenCalled();
});
test("Windows GitHub attestation uses exact trusted executable and system PATH", async () => {
  windowsFixture();
  expect(
    await windowsGhAttestationCommand(["attestation", "verify"], {
      PATH: "untrusted",
      SSL_CERT_FILE: "untrusted",
      SSL_CERT_DIR: "untrusted",
    }),
  ).toBe("fixture output");
  expect(mocked.tree).toHaveBeenCalledWith(gh, "tool", false);
  expect(mocked.exec).toHaveBeenCalledWith(
    gh,
    ["attestation", "verify"],
    expect.objectContaining({ env: { PATH: join(system, "System32") }, windowsHide: true }),
    expect.any(Function),
  );
});
