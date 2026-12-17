import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const helperCalls: Array<{ file: string; args: string[] }> = [];
let helperReply: (file: string, args: string[]) => string = () => "null";

vi.mock("../../src/remote/agent-desktop-process.js", () => ({
  findTrustedExecutable: () => undefined,
  requireExecutable: () => "",
  runHelper: (file: string, args: string[]) => {
    helperCalls.push({ file, args });
    try {
      return Promise.resolve(Buffer.from(helperReply(file, args)));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  },
}));

type HostReply = (request: Record<string, unknown>) => Record<string, unknown> | undefined;
interface FakeChild extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  kill: () => void;
}
const hostRequests: Array<Record<string, unknown>> = [];
let readyLine: string | undefined = '{"ready":true}';
let hostReply: HostReply = (request) => ({ id: request.id, ok: true, result: null });
let children: FakeChild[] = [];

vi.mock("node:child_process", () => ({
  spawn: () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      kill: () => {
        child.exitCode = 1;
        child.emit("exit", 1);
      },
    });
    children.push(child);
    let first = true;
    createInterface({ input: child.stdin }).on("line", (line) => {
      if (first) {
        first = false;
        if (readyLine !== undefined) child.stdout.write(readyLine + "\n");
        return;
      }
      const request = JSON.parse(line) as Record<string, unknown>;
      hostRequests.push(request);
      const reply = hostReply(request);
      if (reply) child.stdout.write(JSON.stringify(reply) + "\n");
    });
    return child;
  },
}));

const { MacDesktopBackend } = await import("../../src/remote/agent-desktop-macos.js");
const { WindowsDesktopBackend, asciiJson, windowsKey } =
  await import("../../src/remote/agent-desktop-windows.js");

const source = { x: 1, y: 2, width: 300, height: 200 };
const size = { width: 150, height: 100 };

beforeEach(() => {
  helperCalls.length = 0;
  helperReply = () => "null";
  hostRequests.length = 0;
  readyLine = '{"ready":true}';
  hostReply = (request) => ({ id: request.id, ok: true, result: null });
  children = [];
});

afterEach(() => {
  vi.useRealTimers();
});

function jxaRequests(): Array<Record<string, unknown>> {
  return helperCalls
    .filter((call) => call.file === "/usr/bin/osascript")
    .map((call) => JSON.parse(call.args.at(-1) ?? "{}") as Record<string, unknown>);
}

describe("macOS desktop backend", () => {
  test("sends each action to JXA and maps the results", async () => {
    const backend = new MacDesktopBackend();
    helperReply = (_file, args) => {
      const op = (JSON.parse(args.at(-1) ?? "{}") as { op: string }).op;
      if (op === "displays") return '[{"index":0,"x":0,"y":0,"width":10,"height":10}]';
      if (op === "cursor") return '{"x":3,"y":4}';
      if (op === "windows")
        return '[{"id":"9","title":"Notes","app":"Notes","pid":5,"x":1,"y":2,"width":3,"height":4,"focused":true,"minimized":false}]';
      if (op === "focus") return "true";
      return "";
    };
    expect(await backend.displays()).toEqual([{ index: 0, x: 0, y: 0, width: 10, height: 10 }]);
    expect(await backend.cursor()).toEqual({ x: 3, y: 4 });
    await backend.move(1, 2);
    await backend.click(1, 2, "left", 2, ["meta"]);
    await backend.drag({ x: 1, y: 2 }, { x: 3, y: 4 }, "right", []);
    await backend.scroll({ x: 5, y: 6 }, 1, -1, ["shift"]);
    await backend.scroll(undefined, 0, 2, []);
    await backend.typeText("hello");
    await backend.pressKeys({ modifiers: ["meta"], key: "enter" }, 1);
    await backend.pressKeys({ modifiers: [], key: "é" }, 2);
    expect(await backend.listWindows()).toEqual([
      {
        id: "9",
        title: "Notes",
        app: "Notes",
        pid: 5,
        bounds: { x: 1, y: 2, width: 3, height: 4 },
        focused: true,
        minimized: false,
      },
    ]);
    expect(await backend.focusWindow("9")).toBe(true);
    expect(jxaRequests()).toEqual(
      expect.arrayContaining([
        { op: "click", x: 1, y: 2, button: "left", clicks: 2, mods: ["meta"] },
        { op: "drag", fx: 1, fy: 2, tx: 3, ty: 4, button: "right", mods: [] },
        { op: "scroll", x: 5, y: 6, dx: 1, dy: -1, mods: ["shift"] },
        { op: "scroll", dx: 0, dy: 2, mods: [] },
        { op: "type", text: "hello" },
        { op: "keys", mods: ["meta"], repeat: 1, code: 36 },
        { op: "keys", mods: [], repeat: 2, char: "é" },
      ]),
    );
    await expect(backend.pressKeys({ modifiers: [], key: "printscreen" }, 1)).rejects.toThrow(
      "does not exist on macOS",
    );
    backend.dispose();
  });

  test("sends mouse button and window operations to JXA", async () => {
    const backend = new MacDesktopBackend();
    helperReply = () => "true";
    await backend.mouseButton("down", { x: 1, y: 2 }, "middle");
    await backend.windowAction("9", "maximize");
    await backend.windowAction("9", "set_bounds", { x: 1, y: 2, width: 3, height: 4 });
    expect(jxaRequests()).toEqual([
      { op: "mousebutton", action: "down", button: "middle", x: 1, y: 2 },
      { op: "winctl", id: "9", action: "maximize" },
      { op: "winctl", id: "9", action: "set_bounds", x: 1, y: 2, width: 3, height: 4 },
    ]);
  });

  test("explains missing privacy permissions", async () => {
    helperReply = () => {
      throw new Error("not authorized");
    };
    await expect(new MacDesktopBackend().cursor()).rejects.toThrow(
      /Accessibility and Screen Recording\. not authorized/u,
    );
  });

  test("captures with screencapture and resizes with sips", async () => {
    helperReply = (file, args) => {
      if (file.endsWith("sips")) writeFileSync(args.at(-1) ?? "", "jpeg-bytes");
      return "";
    };
    const backend = new MacDesktopBackend();
    expect(await backend.capture(source, size, "jpeg", 70)).toEqual({
      data: Buffer.from("jpeg-bytes"),
      mimeType: "image/jpeg",
    });
    expect(helperCalls[0]?.args.slice(0, 3)).toEqual(["-x", "-R", "1,2,300,200"]);
    expect(helperCalls[1]?.args).toEqual(
      expect.arrayContaining(["formatOptions", "70", "-z", "100", "150"]),
    );
    expect((await backend.capture(source, size, "png", 70)).mimeType).toBe("image/png");
    expect(helperCalls[3]?.args).not.toContain("formatOptions");
  });
});

describe("Windows desktop backend", () => {
  test("encodes keys and escapes non-ASCII JSON including astral characters", () => {
    expect(windowsKey("enter")).toEqual({ vk: 0x0d });
    expect(windowsKey("f12")).toEqual({ vk: 0x7b });
    expect(windowsKey("b")).toEqual({ vk: 0x42 });
    expect(windowsKey("7")).toEqual({ vk: 0x37 });
    expect(windowsKey("é")).toEqual({ char: "é" });
    const encoded = asciiJson({ text: "aé😀" });
    expect([...encoded].every((char) => (char.codePointAt(0) ?? 0) < 0x7f)).toBe(true);
    for (const unit of ["u00e9", "ud83d", "ude00"]) expect(encoded).toContain(unit);
    expect(JSON.parse(encoded)).toEqual({ text: "aé😀" });
  });

  test("starts one helper and routes every action through it", async () => {
    hostReply = (request) => {
      const results: Record<string, unknown> = {
        displays: [{ index: 0, x: 0, y: 0, width: 5, height: 5, primary: true }],
        capture: Buffer.from("png").toString("base64"),
        cursor: { x: 1, y: 1 },
        windows: [
          {
            id: "7",
            title: "Notepad",
            app: "notepad",
            pid: 3,
            x: 0,
            y: 0,
            width: 9,
            height: 9,
            focused: false,
            minimized: true,
          },
        ],
        focus: true,
      };
      return { id: request.id, ok: true, result: results[request.op as string] ?? null };
    };
    const backend = new WindowsDesktopBackend();
    expect(await backend.displays()).toHaveLength(1);
    expect(await backend.capture(source, size, "png", 80)).toEqual({
      data: Buffer.from("png"),
      mimeType: "image/png",
    });
    expect((await backend.capture(source, size, "jpeg", 80)).mimeType).toBe("image/jpeg");
    expect(await backend.cursor()).toEqual({ x: 1, y: 1 });
    await backend.move(2, 3);
    await backend.click(2, 3, "left", 1, ["ctrl"]);
    await backend.drag({ x: 0, y: 0 }, { x: 1, y: 1 }, "middle", ["shift"]);
    await backend.scroll({ x: 4, y: 4 }, 0, 1, ["alt"]);
    await backend.scroll(undefined, 1, 0, []);
    await backend.typeText("héllo");
    await backend.pressKeys({ modifiers: ["meta"], key: "r" }, 1);
    expect(await backend.listWindows()).toEqual([
      expect.objectContaining({ id: "7", bounds: { x: 0, y: 0, width: 9, height: 9 } }),
    ]);
    expect(await backend.focusWindow("7")).toBe(true);
    expect(children).toHaveLength(1);
    expect(hostRequests.map((request) => request.op)).toEqual([
      "displays",
      "capture",
      "capture",
      "cursor",
      "move",
      "click",
      "drag",
      "scroll",
      "scroll",
      "type",
      "keys",
      "windows",
      "focus",
    ]);
    expect(hostRequests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ op: "click", mods: [0x11] }),
        expect.objectContaining({ op: "scroll", x: 4, y: 4, mods: [0x12] }),
        expect.objectContaining({ op: "type", text: "héllo" }),
        expect.objectContaining({ op: "keys", mods: [0x5b], vk: 0x52, repeat: 1 }),
      ]),
    );
    backend.dispose();
    expect(children[0]?.exitCode).toBe(1);
  });

  test("sends mouse buttons and window operations; the window id never reuses the request id", async () => {
    hostReply = (request) => ({ id: request.id, ok: true, result: true });
    const backend = new WindowsDesktopBackend();
    await backend.mouseButton("down", { x: 5, y: 6 }, "right");
    await backend.mouseButton("up", undefined, "left");
    await backend.windowAction("42", "close");
    await backend.windowAction("42", "set_bounds", { x: 1, y: 2, width: 300, height: 200 });
    await backend.focusWindow("42");
    expect(hostRequests).toEqual([
      expect.objectContaining({ op: "mousebutton", action: "down", button: "right", x: 5, y: 6 }),
      expect.objectContaining({ op: "mousebutton", action: "up", button: "left" }),
      expect.objectContaining({ op: "winctl", window: "42", action: "close" }),
      expect.objectContaining({
        op: "winctl",
        window: "42",
        action: "set_bounds",
        x: 1,
        y: 2,
        width: 300,
        height: 200,
      }),
      expect.objectContaining({ op: "focus", window: "42" }),
    ]);
    backend.dispose();
  });

  test("turns helper errors into desktop errors and policy denials", async () => {
    hostReply = (request) =>
      request.op === "keys"
        ? { id: request.id, ok: false, code: "key_unavailable", message: "No such key" }
        : { id: request.id, ok: false };
    const backend = new WindowsDesktopBackend();
    await expect(backend.cursor()).rejects.toThrow("Desktop operation failed");
    await expect(backend.pressKeys({ modifiers: [], key: "é" }, 1)).rejects.toMatchObject({
      code: "POLICY_DENIED",
      message: "No such key",
    });
    backend.dispose();
  });

  test("ignores noise on stdout and reports a helper that stops", async () => {
    hostReply = (request) => {
      const child = children[0];
      child?.stdout.write("not json\n" + JSON.stringify({ ok: true }) + "\n");
      child?.stdout.write(JSON.stringify({ id: 999, ok: true }) + "\n");
      setImmediate(() => {
        if (child) {
          child.exitCode = 1;
          child.emit("exit", 1);
        }
      });
      return request.op === "never" ? { id: request.id, ok: true } : undefined;
    };
    const backend = new WindowsDesktopBackend();
    await expect(backend.cursor()).rejects.toThrow("stopped unexpectedly");
  });

  test("reports a helper that fails to start", async () => {
    readyLine = '{"ready":false}';
    await expect(new WindowsDesktopBackend().cursor()).rejects.toThrow("failed to start");
    readyLine = undefined;
    hostReply = () => undefined;
    const backend = new WindowsDesktopBackend();
    const pending = backend.cursor();
    await new Promise((resolve) => setImmediate(resolve));
    children
      .at(-1)
      ?.stderr.write(
        "Cannot invoke method. Method invocation is supported only on core types in this language mode.",
      );
    await new Promise((resolve) => setImmediate(resolve));
    children.at(-1)?.emit("exit", 1);
    await expect(pending).rejects.toThrow(/exited.*Constrained Language Mode/u);
  });

  test("times out a request that never answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    hostReply = () => undefined;
    const backend = new WindowsDesktopBackend();
    const pending = backend.focusWindow("1");
    const assertion = expect(pending).rejects.toThrow("timed out");
    await vi.waitFor(() => expect(hostRequests).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(20_001);
    await assertion;
  });
});
