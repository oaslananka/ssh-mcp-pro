import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const tools = new Set<string>();
const calls: Array<{ tool: string; args: string[] }> = [];
let respond: (tool: string, args: string[]) => string | Buffer = () => "";
let conversionCode = 0;

vi.mock("../../src/remote/agent-desktop-process.js", async () => {
  const { desktopUnavailable } = await import("../../src/remote/agent-desktop.js");
  return {
    findTrustedExecutable: (name: string) => (tools.has(name) ? `/usr/bin/${name}` : undefined),
    requireExecutable: (name: string) => {
      if (!tools.has(name)) throw desktopUnavailable(`${name} is not installed on this device.`);
      return `/usr/bin/${name}`;
    },
    runHelper: (file: string, args: string[]) => {
      const tool = file.split("/").at(-1) ?? file;
      calls.push({ tool, args });
      try {
        const output = respond(tool, args);
        return Promise.resolve(Buffer.isBuffer(output) ? output : Buffer.from(output));
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
  };
});

vi.mock("node:child_process", () => ({
  spawn: (file: string, args: string[]) => {
    calls.push({ tool: file.split("/").at(-1) ?? file, args });
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stdin: new PassThrough(),
      kill: vi.fn(),
    });
    child.stdin.on("finish", () => {
      child.stdout.end(Buffer.from("converted"));
      setImmediate(() => child.emit("close", conversionCode));
    });
    return child;
  },
}));

const { LinuxDesktopBackend } = await import("../../src/remote/agent-desktop-linux.js");
const { parseWmctrlWindow, parseXrandrMonitor, xKeysym } =
  await import("../../src/remote/agent-desktop-linux-parsing.js");

function png(width: number, height: number): Buffer {
  const data = Buffer.alloc(24);
  data.writeUInt32BE(0x89504e47, 0);
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
}

const source = { x: 10, y: 20, width: 800, height: 600 };
const size = { width: 400, height: 300 };

beforeEach(() => {
  tools.clear();
  calls.length = 0;
  respond = () => "";
  conversionCode = 0;
  vi.stubEnv("XDG_RUNTIME_DIR", "/nonexistent-runtime");
  vi.stubEnv("XAUTHORITY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function x11() {
  vi.stubEnv("DISPLAY", ":1");
  vi.stubEnv("WAYLAND_DISPLAY", "");
  vi.stubEnv("XDG_SESSION_TYPE", "x11");
  tools.add("xdotool");
}

function wayland() {
  vi.stubEnv("DISPLAY", "");
  vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
  vi.stubEnv("XDG_SESSION_TYPE", "wayland");
  tools.add("ydotool");
}

describe("Linux desktop parsers", () => {
  test("parse xrandr monitors and skip other lines", () => {
    expect(parseXrandrMonitor(" 0: +*eDP-1 1920/344x1080/193+0+0  eDP-1")).toEqual({
      primary: true,
      width: 1920,
      height: 1080,
      x: 0,
      y: 0,
    });
    expect(parseXrandrMonitor(" 1: +HDMI-1 2560/597x1440/336+-2560+0  HDMI-1")).toMatchObject({
      primary: false,
      x: -2560,
    });
    expect(parseXrandrMonitor("Monitors: 2")).toBeUndefined();
    expect(parseXrandrMonitor(" 0: eDP-1 1920/344x1080/193+0+0")).toBeUndefined();
    expect(parseXrandrMonitor(" 0: +eDP-1 garbage")).toBeUndefined();
  });

  test("parse wmctrl windows with spaced titles and skip sticky or malformed rows", () => {
    expect(
      parseWmctrlWindow("0x03a00007  0 4242   10   20   800  600 host  My  editor\r", "60817415"),
    ).toEqual({
      id: "60817415",
      title: "My  editor",
      app: "",
      pid: 4242,
      bounds: { x: 10, y: 20, width: 800, height: 600 },
      focused: true,
      minimized: false,
    });
    expect(parseWmctrlWindow("0x01 -1 1 0 0 10 10 host Desktop", "")).toBeUndefined();
    expect(parseWmctrlWindow("zz 0 1 0 0 10 10 host Title", "")).toBeUndefined();
    expect(parseWmctrlWindow("0x01 0 x 0 0 10 10 host Title", "")).toBeUndefined();
    expect(parseWmctrlWindow("0x01 0 1", "")).toBeUndefined();
  });

  test("map key names to X keysyms", () => {
    expect(xKeysym("enter")).toBe("Return");
    expect(xKeysym("f5")).toBe("F5");
    expect(xKeysym("a")).toBe("a");
  });
});

describe("Linux desktop backend on X11", () => {
  test("refuses to run without a graphical session", async () => {
    vi.stubEnv("DISPLAY", "");
    vi.stubEnv("WAYLAND_DISPLAY", "");
    await expect(new LinuxDesktopBackend().cursor()).rejects.toThrow("No graphical session");
  });

  test("uses the X authority file to find the first display", async () => {
    vi.stubEnv("DISPLAY", "");
    vi.stubEnv("WAYLAND_DISPLAY", "");
    vi.stubEnv("XAUTHORITY", "/home/user/.Xauthority");
    tools.add("xdotool");
    respond = () => "X=5\nY=6\n";
    await expect(new LinuxDesktopBackend().cursor()).resolves.toEqual({ x: 5, y: 6 });
  });

  test("lists monitors primary first, falling back to the display geometry", async () => {
    x11();
    tools.add("xrandr");
    respond = () =>
      "Monitors: 2\n 0: +HDMI-1 1280/1x1024/1+1920+0  HDMI-1\n 1: +*eDP-1 1920/1x1080/1+0+0  eDP-1\n";
    const backend = new LinuxDesktopBackend();
    expect(await backend.displays()).toEqual([
      { index: 0, primary: true, width: 1920, height: 1080, x: 0, y: 0 },
      { index: 1, primary: false, width: 1280, height: 1024, x: 1920, y: 0 },
    ]);
    respond = (tool) => (tool === "xrandr" ? "Monitors: 0\n" : "1366 768\n");
    expect(await backend.displays()).toEqual([
      { index: 0, x: 0, y: 0, width: 1366, height: 768, primary: true },
    ]);
  });

  test("captures with ImageMagick import, then ffmpeg, else explains what to install", async () => {
    x11();
    const backend = new LinuxDesktopBackend();
    tools.add("import");
    respond = () => "img";
    expect(await backend.capture(source, size, "jpeg", 70)).toEqual({
      data: Buffer.from("img"),
      mimeType: "image/jpeg",
    });
    expect(calls.at(-1)?.args).toEqual(expect.arrayContaining(["800x600+10+20", "400x300!"]));
    tools.delete("import");
    tools.add("ffmpeg");
    expect((await backend.capture(source, size, "png", 95)).mimeType).toBe("image/png");
    expect(calls.at(-1)).toMatchObject({ tool: "ffmpeg" });
    expect(calls.at(-1)?.args).toEqual(expect.arrayContaining([":1+10,20", "png", "2"]));
    tools.delete("ffmpeg");
    await expect(backend.capture(source, size, "png", 90)).rejects.toThrow("Install ImageMagick");
  });

  test("drives the pointer and keyboard with xdotool", async () => {
    x11();
    const backend = new LinuxDesktopBackend();
    respond = () => "nothing";
    expect(await backend.cursor()).toBeUndefined();
    await backend.move(1, 2);
    await backend.click(3, 4, "right", 2, ["ctrl", "shift"]);
    await backend.drag({ x: 0, y: 0 }, { x: 120, y: 24 }, "left", ["alt"]);
    await backend.scroll({ x: 5, y: 6 }, -2, 3, []);
    await backend.scroll(undefined, 1, -1, ["meta"]);
    await backend.typeText("hello");
    await backend.pressKeys({ modifiers: ["ctrl"], key: "f4" }, 2);
    const args = calls.map((call) => call.args.join(" "));
    expect(args).toContain("mousemove 1 2");
    expect(args).toContain(
      "mousemove 3 4 keydown ctrl+shift click --repeat 2 --delay 60 3 keyup ctrl+shift",
    );
    expect(args.find((line) => line.includes("mousedown"))).toMatch(
      /^mousemove 0 0 keydown alt mousedown 1 mousemove 10 2 sleep 0\.015 .* mouseup 1 keyup alt$/u,
    );
    expect(args).toContain(
      "mousemove 5 6 click --repeat 3 --delay 20 5 click --repeat 2 --delay 20 6",
    );
    expect(args).toContain(
      "keydown super click --repeat 1 --delay 20 4 click --repeat 1 --delay 20 7 keyup super",
    );
    expect(args).toContain("type --delay 8 --clearmodifiers -- hello");
    expect(args).toContain("key --clearmodifiers --repeat 2 --delay 25 ctrl+F4");
  });

  test("lists windows with wmctrl or xdotool and focuses only numeric ids", async () => {
    x11();
    const backend = new LinuxDesktopBackend();
    tools.add("wmctrl");
    respond = (tool) =>
      tool === "wmctrl" ? "0x0000002a 0 77 1 2 30 40 host Terminal\n\n" : "42\n";
    expect(await backend.listWindows()).toEqual([
      expect.objectContaining({ id: "42", title: "Terminal", pid: 77, focused: true }),
    ]);
    tools.delete("wmctrl");
    respond = (_tool, args) => {
      if (args[0] === "getactivewindow") return "11\n";
      if (args[0] === "search") return "11 12 13\n";
      if (args[0] === "getwindowname") {
        if (args[1] === "12") return "  ";
        if (args[1] === "13") throw new Error("gone");
        return "Editor\n";
      }
      if (args[0] === "getwindowgeometry") return "WINDOW=11\nX=5\nY=-6\nWIDTH=70\nHEIGHT=80\n";
      return "";
    };
    expect(await backend.listWindows()).toEqual([
      {
        id: "11",
        title: "Editor",
        app: "",
        bounds: { x: 5, y: -6, width: 70, height: 80 },
        focused: true,
        minimized: false,
      },
    ]);
    expect(await backend.focusWindow("not-a-number")).toBe(false);
    respond = () => "11\n";
    expect(await backend.focusWindow("11")).toBe(true);
    backend.dispose();
  });

  test("reports a missing xdotool", async () => {
    x11();
    tools.delete("xdotool");
    await expect(new LinuxDesktopBackend().move(1, 1)).rejects.toThrow("xdotool is not installed");
  });
});

describe("Linux desktop backend on Wayland", () => {
  test("probes the screen size once with grim and captures scaled regions", async () => {
    wayland();
    tools.add("grim");
    respond = () => png(2560, 1440);
    const backend = new LinuxDesktopBackend();
    expect(await backend.displays()).toEqual([
      { index: 0, x: 0, y: 0, width: 2560, height: 1440, primary: true },
    ]);
    await backend.displays();
    expect(calls).toHaveLength(1);
    await backend.capture(source, size, "jpeg", 60);
    expect(calls.at(-1)?.args).toEqual([
      "-g",
      "10,20 800x600",
      "-s",
      "0.5000",
      "-t",
      "jpeg",
      "-q",
      "60",
      "-",
    ]);
    await backend.capture(source, size, "png", 60);
    expect(calls.at(-1)?.args).not.toContain("-q");
    expect(await backend.cursor()).toBeUndefined();
  });

  test("falls back to gnome-screenshot or spectacle, refuses uncropped regions without a converter, and converts with ImageMagick or ffmpeg", async () => {
    wayland();
    tools.add("gnome-screenshot");
    respond = (_tool, args) => {
      writeFileSync(args.at(-1) ?? "", png(1024, 768));
      return "";
    };
    const backend = new LinuxDesktopBackend();
    expect(await backend.displays()).toMatchObject([{ width: 1024, height: 768 }]);
    // Full-screen capture works without ImageMagick/ffmpeg
    expect(
      await backend.capture(
        { x: 0, y: 0, width: 1024, height: 768 },
        { width: 1024, height: 768 },
        "png",
        80,
      ),
    ).toEqual({
      data: png(1024, 768),
      mimeType: "image/png",
    });
    // Subregion capture without grim/ImageMagick/ffmpeg MUST fail closed rather than returning full screen
    await expect(backend.capture(source, size, "png", 80)).rejects.toThrow(
      /Region crop on Wayland requires/u,
    );
    // Subregion capture with ffmpeg succeeds cleanly
    tools.add("ffmpeg");
    expect(await backend.capture(source, size, "png", 80)).toEqual({
      data: Buffer.from("converted"),
      mimeType: "image/png",
    });
    expect(calls.at(-1)?.tool).toBe("ffmpeg");
    tools.delete("ffmpeg");

    tools.delete("gnome-screenshot");
    tools.add("spectacle");
    tools.add("magick");
    expect(await backend.capture(source, size, "jpeg", 80)).toEqual({
      data: Buffer.from("converted"),
      mimeType: "image/jpeg",
    });
    expect(calls.find((call) => call.tool === "spectacle")?.args.slice(0, 3)).toEqual([
      "-b",
      "-n",
      "-f",
    ]);
    conversionCode = 1;
    await expect(backend.capture(source, size, "jpeg", 80)).rejects.toThrow(
      "Image conversion failed",
    );
    tools.clear();
    await expect(new LinuxDesktopBackend().displays()).rejects.toThrow("Install grim");
  });

  test("falls back when grim fails on GNOME Wayland, but never bypasses XDG portal user denial", async () => {
    wayland();
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus");
    tools.add("grim");
    tools.add("gdbus");
    tools.add("gnome-screenshot");
    respond = (tool, args) => {
      if (tool === "grim") throw new Error("compositor doesn't support wlr-screencopy");
      if (tool === "gdbus") return "('request-handle',)";
      writeFileSync(args.at(-1) ?? "", png(1920, 1080));
      return "";
    };
    const backend = new LinuxDesktopBackend();
    expect(await backend.displays()).toEqual([
      { index: 0, x: 0, y: 0, width: 1920, height: 1080, primary: true },
    ]);

    // When the user explicitly cancels/denies in XDG Desktop Portal, DO NOT fall back to gnome-screenshot!
    calls.length = 0;
    respond = (tool) => {
      if (tool === "grim") throw new Error("compositor doesn't support wlr-screencopy");
      if (tool === "gdbus") return "(uint32 1, @a{sv} {})";
      throw new Error("Should not fall back after user denial");
    };
    const deniedBackend = new LinuxDesktopBackend();
    await expect(deniedBackend.displays()).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
    expect(calls.some((c) => c.tool === "gnome-screenshot")).toBe(false);
  });

  test("uses ydotool for input and refuses what Wayland cannot do", async () => {
    wayland();
    const backend = new LinuxDesktopBackend();
    await backend.click(5, 6, "middle", 2, []);
    await backend.drag({ x: 1, y: 1 }, { x: 9, y: 9 }, "right", []);
    await backend.scroll({ x: 3, y: 3 }, 1, 2, []);
    await backend.scroll(undefined, 0, -1, []);
    await backend.typeText("hi");
    await backend.pressKeys({ modifiers: ["ctrl"], key: "c" }, 2);
    const args = calls.map((call) => call.args.join(" "));
    expect(args).toEqual([
      "mousemove --absolute -x 5 -y 6",
      "click -r 2 -D 60 0xc2",
      "mousemove --absolute -x 1 -y 1",
      "click 0x41",
      "mousemove --absolute -x 9 -y 9",
      "click 0x81",
      "mousemove --absolute -x 3 -y 3",
      "mousemove --wheel -x 1 -y -2",
      "mousemove --wheel -x 0 -y 1",
      "type -- hi",
      "key 29:1 46:1 46:0 29:0 29:1 46:1 46:0 29:0",
    ]);
    await expect(backend.click(1, 1, "left", 1, ["shift"])).rejects.toThrow("Wayland");
    await expect(backend.pressKeys({ modifiers: [], key: "f20" }, 1)).rejects.toThrow("not mapped");
    await expect(backend.listWindows()).rejects.toThrow("Wayland does not let");
  });
});

describe("Linux mouse button and window operations", () => {
  test("presses and releases buttons with xdotool and ydotool", async () => {
    x11();
    const backend = new LinuxDesktopBackend();
    await backend.mouseButton("down", { x: 5, y: 6 }, "right");
    await backend.mouseButton("up", undefined, "left");
    expect(calls.map((call) => call.args.join(" "))).toEqual([
      "mousemove 5 6",
      "mousedown 3",
      "mouseup 1",
    ]);
    calls.length = 0;
    tools.clear();
    wayland();
    await new LinuxDesktopBackend().mouseButton("down", undefined, "middle");
    await new LinuxDesktopBackend().mouseButton("up", undefined, "middle");
    expect(calls.map((call) => call.args.join(" "))).toEqual(["click 0x42", "click 0x82"]);
  });

  test("controls windows with xdotool and wmctrl", async () => {
    x11();
    tools.add("wmctrl");
    const backend = new LinuxDesktopBackend();
    expect(await backend.windowAction("123", "minimize")).toBe(true);
    expect(await backend.windowAction("123", "maximize")).toBe(true);
    expect(await backend.windowAction("123", "close")).toBe(true);
    expect(await backend.windowAction("123", "restore")).toBe(true);
    expect(
      await backend.windowAction("123", "set_bounds", { x: 1, y: 2, width: 300, height: 200 }),
    ).toBe(true);
    expect(await backend.windowAction("123", "set_bounds")).toBe(false);
    expect(await backend.windowAction("not-an-id", "close")).toBe(false);
    expect(calls.map((call) => `${call.tool} ${call.args.join(" ")}`)).toEqual([
      "xdotool windowminimize 123",
      "wmctrl -ir 123 -b add,maximized_vert,maximized_horz",
      "wmctrl -ic 123",
      "xdotool windowmap 123",
      "wmctrl -ir 123 -b remove,maximized_vert,maximized_horz",
      "xdotool windowsize 123 300 200 windowmove 123 1 2",
    ]);
  });

  test("explains a missing wmctrl and that Wayland cannot control windows", async () => {
    x11();
    await expect(new LinuxDesktopBackend().windowAction("1", "close")).rejects.toThrow(/wmctrl/u);
    tools.clear();
    wayland();
    await expect(new LinuxDesktopBackend().windowAction("1", "close")).rejects.toThrow(/Wayland/u);
  });
});
