import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { imageDimensions, type DisplayBounds, type Rect } from "./agent-desktop-geometry.js";
import type { KeyChord, ModifierKey } from "./agent-desktop-keys.js";
import {
  desktopUnavailable,
  type DesktopBackend,
  type DesktopCapture,
  type DesktopWindow,
  type ImageFormat,
  type MouseButton,
} from "./agent-desktop.js";
import { findTrustedExecutable, requireExecutable, runHelper } from "./agent-desktop-process.js";

/**
 * Linux integration. X11 sessions use xdotool (input, windows) and ImageMagick
 * or ffmpeg (capture). Wayland sessions use grim or gnome-screenshot for
 * capture and ydotool (uinput) for input; Wayland exposes no portable window
 * list. A systemd service without the user's DISPLAY gets ':0' and the
 * standard Xauthority locations.
 */

const X_KEYSYM: Readonly<Record<string, string>> = {
  enter: "Return",
  tab: "Tab",
  escape: "Escape",
  backspace: "BackSpace",
  delete: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "Page_Up",
  pagedown: "Page_Down",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  space: "space",
  capslock: "Caps_Lock",
  printscreen: "Print",
  menu: "Menu",
  ctrl: "ctrl",
  alt: "alt",
  shift: "shift",
  meta: "super",
  "+": "plus",
  "-": "minus",
  "=": "equal",
  ",": "comma",
  ".": "period",
  "/": "slash",
  "\\": "backslash",
  ";": "semicolon",
  "'": "apostrophe",
  "[": "bracketleft",
  "]": "bracketright",
  "`": "grave",
};

const EVDEV: Readonly<Record<string, number>> = {
  escape: 1,
  "1": 2,
  "2": 3,
  "3": 4,
  "4": 5,
  "5": 6,
  "6": 7,
  "7": 8,
  "8": 9,
  "9": 10,
  "0": 11,
  "-": 12,
  "=": 13,
  backspace: 14,
  tab: 15,
  q: 16,
  w: 17,
  e: 18,
  r: 19,
  t: 20,
  y: 21,
  u: 22,
  i: 23,
  o: 24,
  p: 25,
  "[": 26,
  "]": 27,
  enter: 28,
  ctrl: 29,
  a: 30,
  s: 31,
  d: 32,
  f: 33,
  g: 34,
  h: 35,
  j: 36,
  k: 37,
  l: 38,
  ";": 39,
  "'": 40,
  "`": 41,
  shift: 42,
  "\\": 43,
  z: 44,
  x: 45,
  c: 46,
  v: 47,
  b: 48,
  n: 49,
  m: 50,
  ",": 51,
  ".": 52,
  "/": 53,
  alt: 56,
  space: 57,
  capslock: 58,
  f1: 59,
  f2: 60,
  f3: 61,
  f4: 62,
  f5: 63,
  f6: 64,
  f7: 65,
  f8: 66,
  f9: 67,
  f10: 68,
  f11: 87,
  f12: 88,
  printscreen: 99,
  home: 102,
  up: 103,
  pageup: 104,
  left: 105,
  right: 106,
  end: 107,
  down: 108,
  pagedown: 109,
  insert: 110,
  delete: 111,
  meta: 125,
  menu: 127,
};

const X_BUTTON: Record<MouseButton, string> = { left: "1", middle: "2", right: "3" };
const Y_BUTTON: Record<MouseButton, number> = { left: 0x00, right: 0x01, middle: 0x02 };

export function xKeysym(key: string): string {
  return X_KEYSYM[key] ?? (/^f\d{1,2}$/u.test(key) ? key.toUpperCase() : key);
}

function sessionEnvironment(): { env: NodeJS.ProcessEnv; wayland: boolean } {
  const env = { ...process.env };
  const uid = process.getuid?.();
  const runtime = env.XDG_RUNTIME_DIR ?? (uid === undefined ? undefined : `/run/user/${uid}`);
  if (runtime && !env.XDG_RUNTIME_DIR && existsSync(runtime)) env.XDG_RUNTIME_DIR = runtime;
  if (!env.WAYLAND_DISPLAY && runtime && existsSync(join(runtime, "wayland-0")))
    env.WAYLAND_DISPLAY = "wayland-0";
  if (!env.DISPLAY && existsSync("/tmp/.X11-unix/X0")) env.DISPLAY = ":0";
  if (!env.XAUTHORITY) {
    const candidates = [
      join(homedir(), ".Xauthority"),
      ...(runtime ? [join(runtime, "gdm", "Xauthority")] : []),
    ];
    const found = candidates.find((candidate) => existsSync(candidate));
    if (found) env.XAUTHORITY = found;
  }
  const wayland = Boolean(env.WAYLAND_DISPLAY) && env.XDG_SESSION_TYPE !== "x11";
  if (!wayland && !env.DISPLAY) {
    throw desktopUnavailable(
      "No graphical session was found. Sign in to the desktop and run the agent in that session.",
    );
  }
  return { env, wayland };
}

export class LinuxDesktopBackend implements DesktopBackend {
  readonly name = "linux";
  private waylandSize: { width: number; height: number } | undefined;

  private session() {
    return sessionEnvironment();
  }

  private async x(args: string[], timeoutMs?: number): Promise<string> {
    const { env } = this.session();
    const tool = requireExecutable(
      "xdotool",
      "Install it with your package manager (e.g. sudo apt install xdotool).",
    );
    return (await runHelper(tool, args, { env, timeoutMs })).toString("utf8");
  }

  private async y(args: string[]): Promise<void> {
    const { env } = this.session();
    const tool = requireExecutable(
      "ydotool",
      "Wayland input needs ydotool with a running ydotoold service and access to /dev/uinput.",
    );
    await runHelper(tool, args, { env });
  }

  private modifierArgs(modifiers: ModifierKey[], direction: "keydown" | "keyup"): string[] {
    return modifiers.length ? [direction, modifiers.map((m) => xKeysym(m)).join("+")] : [];
  }

  async displays(): Promise<DisplayBounds[]> {
    const { env, wayland } = this.session();
    if (wayland) {
      if (!this.waylandSize) {
        const probe = await this.rawWaylandCapture();
        this.waylandSize = imageDimensions(probe) ?? { width: 1920, height: 1080 };
      }
      return [{ index: 0, x: 0, y: 0, ...this.waylandSize, primary: true }];
    }
    const xrandr = findTrustedExecutable("xrandr");
    if (xrandr) {
      const text = (await runHelper(xrandr, ["--listmonitors"], { env })).toString("utf8");
      const monitors = [
        ...text.matchAll(/^\s*\d+:\s+\+(\*?)\S*\s+(\d+)\/\d+x(\d+)\/\d+\+(-?\d+)\+(-?\d+)/gmu),
      ].map((m) => ({
        primary: m[1] === "*",
        width: Number(m[2]),
        height: Number(m[3]),
        x: Number(m[4]),
        y: Number(m[5]),
      }));
      if (monitors.length) {
        monitors.sort((a, b) => Number(b.primary) - Number(a.primary) || a.x - b.x || a.y - b.y);
        return monitors.map((m, index) => ({ index, ...m, primary: index === 0 }));
      }
    }
    const [width = 0, height = 0] = (await this.x(["getdisplaygeometry"]))
      .trim()
      .split(/\s+/u)
      .map(Number);
    return [{ index: 0, x: 0, y: 0, width, height, primary: true }];
  }

  private async rawWaylandCapture(): Promise<Buffer> {
    const { env } = this.session();
    const grim = findTrustedExecutable("grim");
    if (grim) return runHelper(grim, ["-t", "png", "-"], { env });
    const gnome = findTrustedExecutable("gnome-screenshot") ?? findTrustedExecutable("spectacle");
    if (!gnome)
      throw desktopUnavailable(
        "Install grim (wlroots), gnome-screenshot or spectacle to capture a Wayland screen.",
      );
    const dir = await mkdtemp(join(tmpdir(), "ssh-mcp-desktop-"));
    try {
      const file = join(dir, "screen.png");
      const args = gnome.endsWith("spectacle") ? ["-b", "-n", "-f", "-o", file] : ["-f", file];
      await runHelper(gnome, args, { env });
      return await readFile(file);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async capture(
    source: Rect,
    size: { width: number; height: number },
    format: ImageFormat,
    quality: number,
  ): Promise<DesktopCapture> {
    const { env, wayland } = this.session();
    const mimeType = format === "png" ? "image/png" : "image/jpeg";
    const geometry = `${source.width}x${source.height}+${source.x}+${source.y}`;
    const resize = `${size.width}x${size.height}!`;
    const imageType = format === "png" ? "png:-" : "jpeg:-";
    const magick = findTrustedExecutable("magick") ?? findTrustedExecutable("convert");
    if (wayland) {
      const grim = findTrustedExecutable("grim");
      if (grim) {
        const scale = (size.width / source.width).toFixed(4);
        const args = [
          "-g",
          `${source.x},${source.y} ${source.width}x${source.height}`,
          "-s",
          scale,
          "-t",
          format === "png" ? "png" : "jpeg",
        ];
        if (format !== "png") args.push("-q", String(quality));
        return { data: await runHelper(grim, [...args, "-"], { env }), mimeType };
      }
      const raw = await this.rawWaylandCapture();
      if (!magick) return { data: raw, mimeType: "image/png" };
      return {
        data: await runHelperWithInput(
          magick,
          [
            "-",
            "-crop",
            geometry,
            "+repage",
            "-resize",
            resize,
            "-quality",
            String(quality),
            imageType,
          ],
          raw,
          env,
        ),
        mimeType,
      };
    }
    const importTool = findTrustedExecutable("import");
    if (importTool) {
      return {
        data: await runHelper(
          importTool,
          [
            "-silent",
            "-window",
            "root",
            "-crop",
            geometry,
            "+repage",
            "-resize",
            resize,
            "-quality",
            String(quality),
            imageType,
          ],
          { env },
        ),
        mimeType,
      };
    }
    const ffmpeg = findTrustedExecutable("ffmpeg");
    if (ffmpeg) {
      const q = String(Math.round(31 - ((quality - 30) / 65) * 29));
      return {
        data: await runHelper(
          ffmpeg,
          [
            "-loglevel",
            "error",
            "-f",
            "x11grab",
            "-video_size",
            `${source.width}x${source.height}`,
            "-i",
            `${env.DISPLAY ?? ":0"}+${source.x},${source.y}`,
            "-frames:v",
            "1",
            "-vf",
            `scale=${size.width}:${size.height}`,
            "-f",
            "image2pipe",
            "-vcodec",
            format === "png" ? "png" : "mjpeg",
            "-q:v",
            q,
            "-",
          ],
          { env },
        ),
        mimeType,
      };
    }
    throw desktopUnavailable(
      "Install ImageMagick or ffmpeg to capture an X11 screen (e.g. sudo apt install imagemagick).",
    );
  }

  async cursor(): Promise<{ x: number; y: number } | undefined> {
    if (this.session().wayland) return undefined;
    const text = await this.x(["getmouselocation", "--shell"]);
    const x = /X=(\d+)/u.exec(text)?.[1];
    const y = /Y=(\d+)/u.exec(text)?.[1];
    return x && y ? { x: Number(x), y: Number(y) } : undefined;
  }

  async move(x: number, y: number) {
    if (this.session().wayland)
      await this.y(["mousemove", "--absolute", "-x", String(x), "-y", String(y)]);
    else await this.x(["mousemove", String(x), String(y)]);
  }

  async click(x: number, y: number, button: MouseButton, clicks: number, modifiers: ModifierKey[]) {
    if (this.session().wayland) {
      await this.move(x, y);
      if (modifiers.length)
        throw desktopUnavailable(
          "Modifier clicks are not supported on Wayland yet; use desktop_press_keys.",
        );
      await this.y([
        "click",
        "-r",
        String(clicks),
        "-D",
        "60",
        `0x${(0xc0 | Y_BUTTON[button]).toString(16)}`,
      ]);
      return;
    }
    await this.x([
      "mousemove",
      String(x),
      String(y),
      ...this.modifierArgs(modifiers, "keydown"),
      "click",
      "--repeat",
      String(clicks),
      "--delay",
      "60",
      X_BUTTON[button],
      ...this.modifierArgs(modifiers, "keyup"),
    ]);
  }

  async drag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    button: MouseButton,
    modifiers: ModifierKey[],
  ) {
    if (this.session().wayland) {
      await this.move(from.x, from.y);
      await this.y(["click", `0x${(0x40 | Y_BUTTON[button]).toString(16)}`]);
      await this.move(to.x, to.y);
      await this.y(["click", `0x${(0x80 | Y_BUTTON[button]).toString(16)}`]);
      return;
    }
    const steps: string[] = [];
    for (let step = 1; step <= 12; step++) {
      steps.push(
        "mousemove",
        String(Math.round(from.x + ((to.x - from.x) * step) / 12)),
        String(Math.round(from.y + ((to.y - from.y) * step) / 12)),
        "sleep",
        "0.015",
      );
    }
    await this.x([
      "mousemove",
      String(from.x),
      String(from.y),
      ...this.modifierArgs(modifiers, "keydown"),
      "mousedown",
      X_BUTTON[button],
      ...steps,
      "mouseup",
      X_BUTTON[button],
      ...this.modifierArgs(modifiers, "keyup"),
    ]);
  }

  async scroll(
    at: { x: number; y: number } | undefined,
    dx: number,
    dy: number,
    modifiers: ModifierKey[],
  ) {
    if (this.session().wayland) {
      if (at) await this.move(at.x, at.y);
      await this.y(["mousemove", "--wheel", "-x", String(dx), "-y", String(-dy)]);
      return;
    }
    const args = at ? ["mousemove", String(at.x), String(at.y)] : [];
    args.push(...this.modifierArgs(modifiers, "keydown"));
    if (dy)
      args.push("click", "--repeat", String(Math.abs(dy)), "--delay", "20", dy > 0 ? "5" : "4");
    if (dx)
      args.push("click", "--repeat", String(Math.abs(dx)), "--delay", "20", dx > 0 ? "7" : "6");
    args.push(...this.modifierArgs(modifiers, "keyup"));
    await this.x(args);
  }

  async typeText(text: string) {
    if (this.session().wayland) await this.y(["type", "--", text]);
    else await this.x(["type", "--delay", "8", "--clearmodifiers", "--", text], 60_000);
  }

  async pressKeys(chord: KeyChord, repeat: number) {
    if (this.session().wayland) {
      const codes = [...chord.modifiers, chord.key].map((key) => {
        const code = EVDEV[key];
        if (code === undefined)
          throw desktopUnavailable(`The key '${key}' is not mapped for Wayland input`);
        return code;
      });
      const sequence: string[] = [];
      for (let i = 0; i < repeat; i++) {
        sequence.push(...codes.map((c) => `${c}:1`), ...[...codes].reverse().map((c) => `${c}:0`));
      }
      await this.y(["key", ...sequence]);
      return;
    }
    const combo = [...chord.modifiers, chord.key].map(xKeysym).join("+");
    await this.x(["key", "--clearmodifiers", "--repeat", String(repeat), "--delay", "25", combo]);
  }

  async listWindows(): Promise<DesktopWindow[]> {
    const { env, wayland } = this.session();
    if (wayland)
      throw desktopUnavailable(
        "Wayland does not let other programs list windows; use desktop_screenshot instead.",
      );
    const active = (await this.x(["getactivewindow"]).catch(() => "")).trim();
    const wmctrl = findTrustedExecutable("wmctrl");
    if (wmctrl) {
      const text = (await runHelper(wmctrl, ["-lpG"], { env })).toString("utf8");
      return text
        .split("\n")
        .map((line) =>
          /^(0x[0-9a-f]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+\S+\s?(.*)$/iu.exec(
            line,
          ),
        )
        .filter((m): m is RegExpExecArray => m !== null && m[2] !== "-1")
        .map((m) => {
          const id = String(Number.parseInt(m[1] ?? "0", 16));
          return {
            id,
            title: m[8] ?? "",
            app: "",
            pid: Number(m[3]),
            bounds: { x: Number(m[4]), y: Number(m[5]), width: Number(m[6]), height: Number(m[7]) },
            focused: id === active,
            minimized: false,
          };
        });
    }
    const ids = (await this.x(["search", "--onlyvisible", "--name", "."]))
      .trim()
      .split(/\s+/u)
      .filter(Boolean)
      .slice(0, 40);
    const windows: DesktopWindow[] = [];
    for (const id of ids) {
      const title = (await this.x(["getwindowname", id]).catch(() => "")).trim();
      if (!title) continue;
      const shell = await this.x(["getwindowgeometry", "--shell", id]).catch(() => "");
      const value = (key: string) =>
        Number(new RegExp(`${key}=(-?\\d+)`, "u").exec(shell)?.[1] ?? 0);
      windows.push({
        id,
        title,
        app: "",
        bounds: { x: value("X"), y: value("Y"), width: value("WIDTH"), height: value("HEIGHT") },
        focused: id === active,
        minimized: false,
      });
    }
    return windows;
  }

  async focusWindow(id: string): Promise<boolean> {
    if (!/^\d{1,12}$/u.test(id)) return false;
    await this.x(["windowactivate", "--sync", id], 5000);
    return (await this.x(["getactivewindow"])).trim() === id;
  }

  dispose(): void {
    // Each request is a short-lived helper process.
  }
}

function runHelperWithInput(
  file: string,
  args: string[],
  input: Buffer,
  env: NodeJS.ProcessEnv,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => child.kill(), 20_000);
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.once("error", () => reject(desktopUnavailable("Image conversion failed")));
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(desktopUnavailable("Image conversion failed"));
    });
    child.stdin.end(input);
  });
}
