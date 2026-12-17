import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DisplayBounds, Rect } from "./agent-desktop-geometry.js";
import type { KeyChord, ModifierKey } from "./agent-desktop-keys.js";
import {
  desktopUnavailable,
  type DesktopBackend,
  type DesktopCapture,
  type DesktopWindow,
  type ImageFormat,
  type MouseButton,
  type WindowOperation,
  fromHelperWindow,
  type HelperWindow,
} from "./agent-desktop.js";
import { runHelper } from "./agent-desktop-process.js";

/**
 * macOS integration through built-in tools only: screencapture and sips for
 * images, and JavaScript for Automation (CoreGraphics events, System Events
 * keystrokes) for input. The agent's host process needs the Screen Recording
 * and Accessibility permissions in System Settings > Privacy & Security.
 */
const JXA = String.raw`
ObjC.import('CoreGraphics'); ObjC.import('AppKit');
const MOUSE = { left: [1, 2, 6, 0], right: [3, 4, 7, 1], middle: [25, 26, 27, 2] };
const FLAGS = { meta: 0x100000, shift: 0x20000, ctrl: 0x40000, alt: 0x80000 };
const USING = { meta: 'command down', shift: 'shift down', ctrl: 'control down', alt: 'option down' };
function mainHeight() { return $.NSScreen.screens.objectAtIndex(0).frame.size.height; }
function flags(mods) { return (mods || []).reduce((a, m) => a | FLAGS[m], 0); }
function post(type, x, y, button, clicks, mods) {
  const e = $.CGEventCreateMouseEvent(null, type, $.CGPointMake(x, y), button);
  if (clicks) $.CGEventSetIntegerValueField(e, 1, clicks);
  const f = flags(mods); if (f) $.CGEventSetFlags(e, f);
  $.CGEventPost(0, e);
}
function windows() {
  const raw = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))) || [];
  const front = $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
  let focusedSeen = false;
  return raw.filter(w => w.kCGWindowLayer === 0 && w.kCGWindowBounds && w.kCGWindowOwnerName !== 'Window Server').map(w => {
    const focused = !focusedSeen && w.kCGWindowOwnerPID === front; if (focused) focusedSeen = true;
    const b = w.kCGWindowBounds;
    return { id: String(w.kCGWindowNumber), title: w.kCGWindowName || w.kCGWindowOwnerName || '', app: w.kCGWindowOwnerName || '', pid: w.kCGWindowOwnerPID, x: b.X, y: b.Y, width: b.Width, height: b.Height, focused: focused, minimized: false };
  });
}
function handle(r) {
  const se = () => Application('System Events');
  switch (r.op) {
    case 'displays': {
      const screens = $.NSScreen.screens, h0 = mainHeight(), out = [];
      for (let i = 0; i < screens.count; i++) {
        const f = screens.objectAtIndex(i).frame;
        out.push({ index: i, x: f.origin.x, y: h0 - (f.origin.y + f.size.height), width: f.size.width, height: f.size.height, primary: i === 0 });
      }
      return out;
    }
    case 'cursor': { const p = $.NSEvent.mouseLocation; return { x: Math.round(p.x), y: Math.round(mainHeight() - p.y) }; }
    case 'move': post(5, r.x, r.y, 0, 0); return true;
    case 'click': {
      const m = MOUSE[r.button];
      post(5, r.x, r.y, 0, 0);
      for (let i = 1; i <= r.clicks; i++) { post(m[0], r.x, r.y, m[3], i, r.mods); post(m[1], r.x, r.y, m[3], i, r.mods); }
      return true;
    }
    case 'drag': {
      const m = MOUSE[r.button];
      post(5, r.fx, r.fy, 0, 0); post(m[0], r.fx, r.fy, m[3], 1, r.mods);
      for (let s = 1; s <= 20; s++) { post(m[2], r.fx + (r.tx - r.fx) * s / 20, r.fy + (r.ty - r.fy) * s / 20, m[3], 0, r.mods); delay(0.012); }
      post(m[1], r.tx, r.ty, m[3], 1, r.mods); return true;
    }
    case 'scroll': {
      if (r.x !== undefined) post(5, r.x, r.y, 0, 0);
      const e = $.CGEventCreateScrollWheelEvent2(null, 1, 2, -r.dy, -r.dx, 0);
      const f = flags(r.mods); if (f) $.CGEventSetFlags(e, f);
      $.CGEventPost(0, e); return true;
    }
    case 'type': {
      const parts = r.text.replace(/\r/g, '').split('\n');
      parts.forEach((part, i) => { if (part) se().keystroke(part); if (i < parts.length - 1) se().keyCode(36); });
      return true;
    }
    case 'keys': {
      const using = (r.mods || []).map(m => USING[m]);
      for (let i = 0; i < r.repeat; i++) {
        if (r.code !== undefined) se().keyCode(r.code, using.length ? { using: using } : {});
        else se().keystroke(r.char, using.length ? { using: using } : {});
        delay(0.025);
      }
      return true;
    }
    case 'mousebutton': {
      const m = MOUSE[r.button];
      if (r.x !== undefined) post(5, r.x, r.y, 0, 0);
      const p = $.NSEvent.mouseLocation;
      post(r.action === 'down' ? m[0] : m[1], r.x !== undefined ? r.x : Math.round(p.x), r.y !== undefined ? r.y : Math.round(mainHeight() - p.y), m[3], 1);
      return true;
    }
    case 'winctl': {
      const w = windows().find(item => item.id === r.id);
      if (!w) return false;
      const proc = se().processes.whose({ unixId: w.pid })[0];
      const wins = proc.windows();
      let target = null;
      for (let i = 0; i < wins.length; i++) {
        const pos = wins[i].position(), size = wins[i].size();
        if (Math.abs(pos[0] - w.x) <= 2 && Math.abs(pos[1] - w.y) <= 2 && Math.abs(size[0] - w.width) <= 2) { target = wins[i]; break; }
      }
      if (!target) return false;
      if (r.action === 'close') { target.buttons.whose({ subrole: 'AXCloseButton' })[0].click(); return true; }
      if (r.action === 'minimize') { target.attributes.byName('AXMinimized').value = true; return true; }
      if (r.action === 'restore') { target.attributes.byName('AXMinimized').value = false; return true; }
      if (r.action === 'maximize') { target.buttons.whose({ subrole: 'AXZoomButton' })[0].click(); return true; }
      if (r.action === 'set_bounds') { target.position = [r.x, r.y]; target.size = [r.width, r.height]; return true; }
      return false;
    }
    case 'windows': return windows();
    case 'focus': {
      const w = windows().find(item => item.id === r.id);
      if (!w) return false;
      const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(w.pid);
      return app.isNil() ? false : app.activateWithOptions(2);
    }
  }
  throw new Error('unknown operation');
}
function run(argv) { return JSON.stringify(handle(JSON.parse(argv[0]))); }
`;

const KEY_CODES: ReadonlyMap<string, number> = new Map<string, number>(
  Object.entries({
    enter: 36,
    tab: 48,
    escape: 53,
    backspace: 51,
    delete: 117,
    insert: 114,
    home: 115,
    end: 119,
    pageup: 116,
    pagedown: 121,
    up: 126,
    down: 125,
    left: 123,
    right: 124,
    space: 49,
    capslock: 57,
    meta: 55,
    shift: 56,
    alt: 58,
    ctrl: 59,
    f1: 122,
    f2: 120,
    f3: 99,
    f4: 118,
    f5: 96,
    f6: 97,
    f7: 98,
    f8: 100,
    f9: 101,
    f10: 109,
    f11: 103,
    f12: 111,
    f13: 105,
    f14: 107,
    f15: 113,
    f16: 106,
    f17: 64,
    f18: 79,
    f19: 80,
    f20: 90,
  }),
);

export class MacDesktopBackend implements DesktopBackend {
  readonly name = "macos";

  private async jxa<T>(request: Record<string, unknown>, timeoutMs = 20_000): Promise<T> {
    const output = await runHelper(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", JXA, JSON.stringify(request)],
      {
        timeoutMs,
      },
    ).catch((error: unknown) => {
      throw desktopUnavailable(
        "macOS refused the desktop request. Allow the agent in System Settings > Privacy & Security > Accessibility and Screen Recording. " +
          (error instanceof Error ? error.message : ""),
      );
    });
    return JSON.parse(output.toString("utf8").trim() || "null") as T;
  }

  displays(): Promise<DisplayBounds[]> {
    return this.jxa({ op: "displays" });
  }

  async capture(
    source: Rect,
    size: { width: number; height: number },
    format: ImageFormat,
    quality: number,
  ) {
    const dir = await mkdtemp(join(tmpdir(), "ssh-mcp-desktop-"));
    try {
      const raw = join(dir, "capture.png");
      const out = join(dir, format === "png" ? "out.png" : "out.jpg");
      await runHelper("/usr/sbin/screencapture", [
        "-x",
        "-R",
        `${source.x},${source.y},${source.width},${source.height}`,
        "-t",
        "png",
        raw,
      ]);
      const sipsArgs = ["-s", "format", format === "png" ? "png" : "jpeg"];
      if (format !== "png") sipsArgs.push("-s", "formatOptions", String(quality));
      sipsArgs.push("-z", String(size.height), String(size.width), raw, "--out", out);
      await runHelper("/usr/bin/sips", sipsArgs);
      const capture: DesktopCapture = {
        data: await readFile(out),
        mimeType: format === "png" ? "image/png" : "image/jpeg",
      };
      return capture;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  cursor(): Promise<{ x: number; y: number }> {
    return this.jxa({ op: "cursor" });
  }

  async move(x: number, y: number) {
    await this.jxa({ op: "move", x, y });
  }

  async click(x: number, y: number, button: MouseButton, clicks: number, modifiers: ModifierKey[]) {
    await this.jxa({ op: "click", x, y, button, clicks, mods: modifiers });
  }

  async drag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    button: MouseButton,
    modifiers: ModifierKey[],
  ) {
    await this.jxa({
      op: "drag",
      fx: from.x,
      fy: from.y,
      tx: to.x,
      ty: to.y,
      button,
      mods: modifiers,
    });
  }

  async scroll(
    at: { x: number; y: number } | undefined,
    dx: number,
    dy: number,
    modifiers: ModifierKey[],
  ) {
    await this.jxa({ op: "scroll", ...at, dx, dy, mods: modifiers });
  }

  async typeText(text: string) {
    await this.jxa({ op: "type", text }, 60_000);
  }

  async pressKeys(chord: KeyChord, repeat: number) {
    if (chord.key === "printscreen" || chord.key === "menu") {
      throw desktopUnavailable(`The ${chord.key} key does not exist on macOS`);
    }
    const code = KEY_CODES.get(chord.key);
    await this.jxa({
      op: "keys",
      mods: chord.modifiers,
      repeat,
      ...(code === undefined ? { char: chord.key } : { code }),
    });
  }

  async listWindows(): Promise<DesktopWindow[]> {
    const windows = await this.jxa<HelperWindow[]>({ op: "windows" });
    return windows.map(fromHelperWindow);
  }

  focusWindow(id: string): Promise<boolean> {
    return this.jxa({ op: "focus", id });
  }

  async mouseButton(
    action: "down" | "up",
    at: { x: number; y: number } | undefined,
    button: MouseButton,
  ) {
    await this.jxa({ op: "mousebutton", action, button, ...at });
  }

  windowAction(id: string, operation: WindowOperation, bounds?: Rect): Promise<boolean> {
    return this.jxa({ op: "winctl", id, action: operation, ...bounds });
  }

  dispose(): void {
    // Each request is a short-lived osascript process.
  }
}
