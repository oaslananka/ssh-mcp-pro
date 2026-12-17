import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const tools = new Set<string>();
const helperCalls: Array<{ file: string; args: string[]; env?: NodeJS.ProcessEnv | undefined }> =
  [];
const spawned: Array<{ file: string; args: string[]; input: string; detached: boolean }> = [];
let helperOutput = "";
let exitCode = 0;
let failSpawn = false;

vi.mock("../../src/remote/agent-desktop-process.js", async () => {
  const { desktopUnavailable } = await import("../../src/remote/agent-desktop.js");
  return {
    findTrustedExecutable: (name: string) => (tools.has(name) ? `/usr/bin/${name}` : undefined),
    requireExecutable: (name: string) => {
      if (!tools.has(name)) throw desktopUnavailable(`${name} is not installed on this device.`);
      return `/usr/bin/${name}`;
    },
    runHelper: (file: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
      helperCalls.push({ file, args, env: options?.env });
      return Promise.resolve(Buffer.from(helperOutput));
    },
  };
});

vi.mock("node:child_process", () => ({
  spawn: (file: string, args: string[], options: { detached?: boolean }) => {
    const record = { file, args, input: "", detached: options.detached === true };
    spawned.push(record);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      unref: vi.fn(),
      kill: vi.fn(),
    });
    child.stdin.on("data", (chunk: Buffer) => {
      record.input += chunk.toString("utf8");
    });
    setImmediate(() => {
      if (failSpawn) child.emit("error", new Error("ENOENT"));
      else if (options.detached) child.emit("spawn");
      else child.emit("exit", exitCode);
    });
    return child;
  },
}));

const { createDesktopSystem, runWithInput } =
  await import("../../src/remote/agent-desktop-system.js");

beforeEach(() => {
  tools.clear();
  helperCalls.length = 0;
  spawned.length = 0;
  helperOutput = "";
  exitCode = 0;
  failSpawn = false;
  vi.stubEnv("XDG_RUNTIME_DIR", "/nonexistent-runtime");
  vi.stubEnv("XAUTHORITY", "");
  vi.stubEnv("DISPLAY", ":1");
  vi.stubEnv("WAYLAND_DISPLAY", "");
  vi.stubEnv("XDG_SESSION_TYPE", "x11");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("desktop system: Windows", () => {
  test("reads and writes the clipboard through PowerShell with UTF-8", async () => {
    const system = createDesktopSystem("win32");
    helperOutput = "çğ ✓";
    expect(await system.readClipboard()).toBe("çğ ✓");
    expect(helperCalls[0]?.file).toMatch(/powershell\.exe$/iu);
    expect(helperCalls[0]?.args).toEqual(expect.arrayContaining(["-NoProfile", "-NonInteractive"]));
    await system.writeClipboard("hello ✓");
    expect(spawned[0]?.input).toBe("hello ✓");
    expect(spawned[0]?.args.at(-1)).toContain("Set-Clipboard");
  });

  test("passes the launch target and arguments through the environment, not the command line", async () => {
    await createDesktopSystem("win32").launch("notepad.exe", ["a b", 'say "hi"']);
    const call = helperCalls[0];
    expect(call?.env?.SSH_MCP_LAUNCH_TARGET).toBe("notepad.exe");
    expect(JSON.parse(call?.env?.SSH_MCP_LAUNCH_ARGS ?? "[]")).toEqual(["a b", 'say "hi"']);
    expect(call?.args.join(" ")).not.toContain("notepad.exe");
    expect(call?.args.join(" ")).not.toContain("say");
  });
});

describe("desktop system: macOS", () => {
  test("uses pbpaste, pbcopy and open", async () => {
    const system = createDesktopSystem("darwin");
    helperOutput = "mac text";
    expect(await system.readClipboard()).toBe("mac text");
    await system.writeClipboard("copied");
    expect(spawned[0]).toMatchObject({ file: "/usr/bin/pbcopy", input: "copied" });
    await system.launch("Safari", ["--private"]);
    await system.launch("https://example.org", []);
    await system.launch("/Applications/Notes.app", []);
    expect(helperCalls.slice(1).map((call) => call.args)).toEqual([
      ["-a", "Safari", "--args", "--private"],
      ["https://example.org"],
      ["/Applications/Notes.app"],
    ]);
  });
});

describe("desktop system: Linux", () => {
  test("uses xclip or xsel on X11 and wl-clipboard on Wayland", async () => {
    const system = createDesktopSystem("linux");
    tools.add("xclip");
    helperOutput = "x text";
    expect(await system.readClipboard()).toBe("x text");
    await system.writeClipboard("to x");
    expect(spawned[0]).toMatchObject({ file: "/usr/bin/xclip", input: "to x" });
    expect(helperCalls[0]?.args).toEqual(["-selection", "clipboard", "-o"]);
    tools.clear();
    tools.add("xsel");
    await system.readClipboard();
    expect(helperCalls[1]?.args).toEqual(["--clipboard", "--output"]);
    tools.clear();
    await expect(system.readClipboard()).rejects.toThrow(/xsel is not installed/u);
    vi.stubEnv("DISPLAY", "");
    vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
    vi.stubEnv("XDG_SESSION_TYPE", "wayland");
    tools.add("wl-paste");
    tools.add("wl-copy");
    await system.readClipboard();
    await system.writeClipboard("to wayland");
    expect(helperCalls.at(-1)?.args).toEqual(["--no-newline"]);
    expect(spawned.at(-1)).toMatchObject({ file: "/usr/bin/wl-copy", input: "to wayland" });
  });

  test("opens URLs with xdg-open and starts programs detached", async () => {
    const system = createDesktopSystem("linux");
    tools.add("xdg-open");
    await system.launch("https://example.org/page", []);
    await system.launch("firefox", ["--private-window"]);
    expect(spawned).toEqual([
      { file: "/usr/bin/xdg-open", args: ["https://example.org/page"], input: "", detached: true },
      { file: "firefox", args: ["--private-window"], input: "", detached: true },
    ]);
    failSpawn = true;
    await expect(system.launch("missing-program", [])).rejects.toThrow(/could not be started/u);
  });
});

describe("runWithInput", () => {
  test("reports a failing helper and an unsupported platform", async () => {
    exitCode = 1;
    await expect(runWithInput("/usr/bin/x", [], "t")).rejects.toThrow(/failed/u);
    failSpawn = true;
    await expect(runWithInput("/usr/bin/x", [], "t")).rejects.toThrow(/could not start/u);
    expect(() => createDesktopSystem("freebsd")).toThrow(/not supported/u);
  });
});
