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
  type WindowOperation,
} from "./agent-desktop.js";
import { findTrustedExecutable, requireExecutable, runHelper } from "./agent-desktop-process.js";
import {
  EVDEV,
  parseWmctrlWindow,
  parseXrandrMonitor,
  shellAssignments,
  xKeysym,
} from "./agent-desktop-linux-parsing.js";
import {
  buildFfmpegCropArgs,
  captureViaXdgPortal,
  isFullImageRect,
  isPortalUserDenied,
  runHelperWithInput,
} from "./agent-desktop-wayland-portal.js";

/**
 * Linux integration. X11 sessions use xdotool (input, windows) and ImageMagick
 * or ffmpeg (capture). Wayland sessions use grim or gnome-screenshot for
 * capture and ydotool (uinput) for input; Wayland exposes no portable window
 * list. A systemd service without the user's DISPLAY gets ':0' and the
 * standard Xauthority locations.
 */

/** xdotool button numbers and ydotool button codes. */
/** X window ids are plain decimal numbers; anything else is refused before it reaches a helper. */
function isWindowId(id: string): boolean {
  return id.length > 0 && id.length <= 12 && [...id].every((char) => char >= "0" && char <= "9");
}

function xButton(button: MouseButton): string {
  if (button === "right") return "3";
  return button === "middle" ? "2" : "1";
}

function yButton(button: MouseButton): number {
  if (button === "right") return 0x01;
  return button === "middle" ? 0x02 : 0x00;
}

/** The user's runtime directory, for a service started without XDG_RUNTIME_DIR. */
function runtimeDirectory(env: NodeJS.ProcessEnv): string | undefined {
  if (env.XDG_RUNTIME_DIR) return env.XDG_RUNTIME_DIR;
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  const runtime = `/run/user/${uid}`;
  return existsSync(runtime) ? runtime : undefined;
}

function xAuthorityFile(runtime: string | undefined): string | undefined {
  const candidates = [join(homedir(), ".Xauthority")];
  if (runtime) candidates.push(join(runtime, "gdm", "Xauthority"));
  return candidates.find((candidate) => existsSync(candidate));
}

export function sessionEnvironment(): { env: NodeJS.ProcessEnv; wayland: boolean } {
  const env = { ...process.env };
  const runtime = runtimeDirectory(env);
  if (runtime) env.XDG_RUNTIME_DIR = runtime;
  if (!env.WAYLAND_DISPLAY && runtime && existsSync(join(runtime, "wayland-0")))
    env.WAYLAND_DISPLAY = "wayland-0";
  if (!env.XAUTHORITY) {
    const found = xAuthorityFile(runtime);
    if (found) env.XAUTHORITY = found;
  }
  // An X authority file for this user means an X session; assume the first display.
  if (!env.DISPLAY && env.XAUTHORITY) env.DISPLAY = ":0";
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
      const monitors = text.split("\n").flatMap((line) => {
        const monitor = parseXrandrMonitor(line);
        return monitor ? [monitor] : [];
      });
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

  private async captureToolToFile(tool: string, env: NodeJS.ProcessEnv): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), "ssh-mcp-desktop-"));
    try {
      const file = join(dir, "screen.png");
      const args = tool.endsWith("spectacle") ? ["-b", "-n", "-f", "-o", file] : ["-f", file];
      await runHelper(tool, args, { env });
      return await readFile(file);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private async rawWaylandCapture(): Promise<Buffer> {
    const { env } = this.session();
    const candidates: Array<{ name: string; run: () => Promise<Buffer> }> = [];
    const grim = findTrustedExecutable("grim");
    if (grim)
      candidates.push({ name: "grim", run: () => runHelper(grim, ["-t", "png", "-"], { env }) });
    if (findTrustedExecutable("gdbus")) {
      candidates.push({ name: "xdg-portal", run: () => captureViaXdgPortal(env) });
    }
    const gnome = findTrustedExecutable("gnome-screenshot");
    if (gnome)
      candidates.push({ name: "gnome-screenshot", run: () => this.captureToolToFile(gnome, env) });
    const spectacle = findTrustedExecutable("spectacle");
    if (spectacle)
      candidates.push({ name: "spectacle", run: () => this.captureToolToFile(spectacle, env) });
    if (candidates.length === 0) {
      throw desktopUnavailable(
        "Install grim (wlroots), gnome-screenshot, spectacle, or XDG Desktop Portal (gdbus) to capture a Wayland screen.",
      );
    }
    let lastError: unknown;
    for (const candidate of candidates) {
      try {
        return await candidate.run();
      } catch (error) {
        if (isPortalUserDenied(error)) throw error;
        lastError = error;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : desktopUnavailable("Wayland screen capture failed across all available tools.");
  }

  private async captureWayland(
    source: Rect,
    size: { width: number; height: number },
    format: ImageFormat,
    quality: number,
    env: NodeJS.ProcessEnv,
    magick: string | undefined,
  ): Promise<DesktopCapture> {
    const mimeType = format === "png" ? "image/png" : "image/jpeg";
    const geometry = `${source.width}x${source.height}+${source.x}+${source.y}`;
    const resize = `${size.width}x${size.height}!`;
    const imageType = format === "png" ? "png:-" : "jpeg:-";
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
      try {
        return { data: await runHelper(grim, [...args, "-"], { env }), mimeType };
      } catch {
        // Compositors such as GNOME Mutter reject wlr-screencopy; fall back to portal/native tools.
      }
    }
    const raw = await this.rawWaylandCapture();
    if (magick) {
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
    const ffmpeg = findTrustedExecutable("ffmpeg");
    if (ffmpeg) {
      return {
        data: await runHelperWithInput(
          ffmpeg,
          buildFfmpegCropArgs(source, size, format, quality),
          raw,
          env,
        ),
        mimeType,
      };
    }
    if (!isFullImageRect(source, imageDimensions(raw))) {
      throw desktopUnavailable(
        "Region crop on Wayland requires grim, ImageMagick, or ffmpeg; refusing to return an uncropped full-screen image.",
      );
    }
    return { data: raw, mimeType: "image/png" };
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
      return this.captureWayland(source, size, format, quality, env, magick);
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
        `0x${(0xc0 | yButton(button)).toString(16)}`,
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
      xButton(button),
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
      await this.y(["click", `0x${(0x40 | yButton(button)).toString(16)}`]);
      await this.move(to.x, to.y);
      await this.y(["click", `0x${(0x80 | yButton(button)).toString(16)}`]);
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
      xButton(button),
      ...steps,
      "mouseup",
      xButton(button),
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
        const code = EVDEV.get(key);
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
      return text.split("\n").flatMap((line) => {
        const window = parseWmctrlWindow(line, active);
        return window ? [window] : [];
      });
    }
    const ids = (await this.x(["search", "--onlyvisible", "--name", "."]))
      .trim()
      .split(/\s+/u)
      .filter(Boolean)
      .slice(0, 40);
    const windows = await Promise.all(
      ids.map(async (id): Promise<DesktopWindow | undefined> => {
        const [title, shell] = await Promise.all([
          this.x(["getwindowname", id]).catch(() => ""),
          this.x(["getwindowgeometry", "--shell", id]).catch(() => ""),
        ]);
        if (!title.trim()) return undefined;
        const geometry = shellAssignments(shell);
        const value = (key: string) => geometry.get(key) ?? 0;
        return {
          id,
          title: title.trim(),
          app: "",
          bounds: { x: value("X"), y: value("Y"), width: value("WIDTH"), height: value("HEIGHT") },
          focused: id === active,
          minimized: false,
        };
      }),
    );
    return windows.filter((window): window is DesktopWindow => window !== undefined);
  }

  async focusWindow(id: string): Promise<boolean> {
    if (!isWindowId(id)) return false;
    await this.x(["windowactivate", "--sync", id], 5000);
    return (await this.x(["getactivewindow"])).trim() === id;
  }

  async mouseButton(
    action: "down" | "up",
    at: { x: number; y: number } | undefined,
    button: MouseButton,
  ) {
    if (at) await this.move(at.x, at.y);
    if (this.session().wayland) {
      await this.y([
        "click",
        `0x${((action === "down" ? 0x40 : 0x80) | yButton(button)).toString(16)}`,
      ]);
      return;
    }
    await this.x([action === "down" ? "mousedown" : "mouseup", xButton(button)]);
  }

  async windowAction(id: string, operation: WindowOperation, bounds?: Rect): Promise<boolean> {
    if (!isWindowId(id)) return false;
    if (this.session().wayland) {
      throw desktopUnavailable("Wayland does not let other programs control windows.");
    }
    const { env } = this.session();
    const wmctrl = findTrustedExecutable("wmctrl");
    switch (operation) {
      case "minimize":
        await this.x(["windowminimize", id]);
        return true;
      case "restore":
        await this.x(["windowmap", id]);
        if (wmctrl)
          await runHelper(wmctrl, ["-ir", id, "-b", "remove,maximized_vert,maximized_horz"], {
            env,
          });
        return true;
      case "maximize":
        await runHelper(
          requireExecutable(
            "wmctrl",
            "Install wmctrl (sudo apt install wmctrl) to maximize windows.",
          ),
          ["-ir", id, "-b", "add,maximized_vert,maximized_horz"],
          { env },
        );
        return true;
      case "close":
        await runHelper(
          requireExecutable("wmctrl", "Install wmctrl (sudo apt install wmctrl) to close windows."),
          ["-ic", id],
          { env },
        );
        return true;
      case "set_bounds":
        if (!bounds) return false;
        await this.x([
          "windowsize",
          id,
          String(bounds.width),
          String(bounds.height),
          "windowmove",
          id,
          String(bounds.x),
          String(bounds.y),
        ]);
        return true;
    }
  }

  dispose(): void {
    // Each request is a short-lived helper process.
  }
}
