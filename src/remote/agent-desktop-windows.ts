import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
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
import { WINDOWS_DESKTOP_CSHARP } from "./agent-desktop-windows-source.js";

const MODIFIER_VK: ReadonlyMap<ModifierKey, number> = new Map([
  ["ctrl", 0x11],
  ["alt", 0x12],
  ["shift", 0x10],
  ["meta", 0x5b],
]);

function modifierCodes(modifiers: readonly ModifierKey[]): number[] {
  return modifiers.map((modifier) => MODIFIER_VK.get(modifier) ?? 0);
}

const NAMED_VK: ReadonlyMap<string, number> = new Map<string, number>(
  Object.entries({
    enter: 0x0d,
    tab: 0x09,
    escape: 0x1b,
    backspace: 0x08,
    delete: 0x2e,
    insert: 0x2d,
    home: 0x24,
    end: 0x23,
    pageup: 0x21,
    pagedown: 0x22,
    up: 0x26,
    down: 0x28,
    left: 0x25,
    right: 0x27,
    space: 0x20,
    capslock: 0x14,
    printscreen: 0x2c,
    menu: 0x5d,
    ...Object.fromEntries(MODIFIER_VK),
  }),
);

/** Resolve a canonical key to a virtual-key code, or a character for layout lookup. */
export function windowsKey(key: string): { vk: number } | { char: string } {
  const named = NAMED_VK.get(key);
  if (named !== undefined) return { vk: named };
  const fn = /^f(\d{1,2})$/u.exec(key);
  if (fn) return { vk: 0x6f + Number(fn[1]) };
  if (/^[a-z]$/u.test(key)) return { vk: key.toUpperCase().codePointAt(0) ?? 0 };
  if (/^\d$/u.test(key)) return { vk: key.codePointAt(0) ?? 0 };
  return { char: key };
}

const BOOTSTRAP = [
  "$ErrorActionPreference = 'Stop'",
  "try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}",
  "$src = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))",
  "Add-Type -TypeDefinition $src -ReferencedAssemblies System.Drawing,System.Windows.Forms,System.Web.Extensions",
  "[SshMcpDesktop]::Init()",
  "[Console]::Out.WriteLine('{\"ready\":true}')",
  "while ($null -ne ($line = [Console]::In.ReadLine())) { [Console]::Out.WriteLine([SshMcpDesktop]::Handle($line)); [Console]::Out.Flush() }",
].join("\n");

const escapeUnit = (unit: number) => String.raw`\u` + unit.toString(16).padStart(4, "0");

/** JSON with every non-ASCII character escaped, so stdin encoding never matters. */
export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replaceAll(/[^ -~]/gu, (char) => {
    const point = char.codePointAt(0) ?? 0;
    if (point <= 0xffff) return escapeUnit(point);
    // Astral characters become a UTF-16 surrogate pair, as JSON requires.
    const offset = point - 0x10000;
    return escapeUnit(0xd800 + (offset >> 10)) + escapeUnit(0xdc00 + (offset & 0x3ff));
  });
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** One long-lived PowerShell process: compiling the helper once keeps actions fast. */
class PowerShellDesktopHost {
  private child: ChildProcessWithoutNullStreams | undefined;
  private ready: Promise<void> | undefined;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;

  private powershellPath(): string {
    const root = process.env.SystemRoot ?? process.env.windir ?? String.raw`C:\Windows`;
    return join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  }

  private start(): Promise<void> {
    const child = spawn(
      this.powershellPath(),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        Buffer.from(BOOTSTRAP, "utf16le").toString("base64"),
      ],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
    );
    this.child = child;
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-2000);
    });
    const lines = createInterface({ input: child.stdout });
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(desktopUnavailable("The Windows desktop helper did not start"));
      }, 45_000);
      lines.once("line", (line) => {
        clearTimeout(timer);
        if (line.includes('"ready":true')) resolve();
        else reject(desktopUnavailable("The Windows desktop helper failed to start"));
      });
      child.once("exit", () => {
        clearTimeout(timer);
        reject(
          desktopUnavailable(
            "The Windows desktop helper exited. PowerShell Add-Type may be blocked by device policy" +
              (/language mode/iu.test(stderr) ? " (Constrained Language Mode)" : "") +
              ".",
          ),
        );
      });
    });
    lines.on("line", (line) => {
      this.onLine(line);
    });
    child.once("exit", () => {
      this.child = undefined;
      this.ready = undefined;
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(desktopUnavailable("The Windows desktop helper stopped unexpectedly"));
        this.pending.delete(id);
      }
    });
    child.stdin.write(Buffer.from(WINDOWS_DESKTOP_CSHARP, "utf8").toString("base64") + "\n");
    return ready;
  }

  private onLine(line: string): void {
    let message: { id?: number; ok?: boolean; result?: unknown; code?: string; message?: string };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return;
    }
    if (typeof message.id !== "number") return;
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok) entry.resolve(message.result);
    else {
      const error = desktopUnavailable(message.message ?? "Desktop operation failed");
      if (message.code === "key_unavailable")
        (error as Error & { code: string }).code = "POLICY_DENIED";
      entry.reject(error);
    }
  }

  async call<T>(op: string, payload: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<T> {
    if (!this.ready) {
      this.ready = this.start();
      this.ready.catch(() => {
        this.dispose();
      });
    }
    await this.ready;
    const child = this.child;
    if (!child) throw desktopUnavailable("The Windows desktop helper is not running");
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(desktopUnavailable("The desktop operation timed out"));
        this.dispose();
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      child.stdin.write(asciiJson({ ...payload, id, op }) + "\n");
    });
  }

  dispose(): void {
    const child = this.child;
    this.child = undefined;
    this.ready = undefined;
    if (child?.exitCode === null) child.kill();
  }
}

export class WindowsDesktopBackend implements DesktopBackend {
  readonly name = "windows";
  private readonly host = new PowerShellDesktopHost();

  displays(): Promise<DisplayBounds[]> {
    return this.host.call<DisplayBounds[]>("displays");
  }

  async capture(
    source: Rect,
    size: { width: number; height: number },
    format: ImageFormat,
    quality: number,
  ): Promise<DesktopCapture> {
    const data = await this.host.call<string>("capture", {
      x: source.x,
      y: source.y,
      w: source.width,
      h: source.height,
      tw: size.width,
      th: size.height,
      format,
      quality,
    });
    return {
      data: Buffer.from(data, "base64"),
      mimeType: format === "png" ? "image/png" : "image/jpeg",
    };
  }

  cursor(): Promise<{ x: number; y: number }> {
    return this.host.call("cursor");
  }

  async move(x: number, y: number): Promise<void> {
    await this.host.call("move", { x, y });
  }

  async click(x: number, y: number, button: MouseButton, clicks: number, modifiers: ModifierKey[]) {
    await this.host.call("click", {
      x,
      y,
      button,
      clicks,
      mods: modifierCodes(modifiers),
    });
  }

  async drag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    button: MouseButton,
    modifiers: ModifierKey[],
  ) {
    await this.host.call("drag", {
      fx: from.x,
      fy: from.y,
      tx: to.x,
      ty: to.y,
      button,
      mods: modifierCodes(modifiers),
    });
  }

  async scroll(
    at: { x: number; y: number } | undefined,
    dx: number,
    dy: number,
    modifiers: ModifierKey[],
  ) {
    await this.host.call("scroll", {
      ...at,
      dx,
      dy,
      mods: modifierCodes(modifiers),
    });
  }

  async typeText(text: string): Promise<void> {
    await this.host.call("type", { text }, 60_000);
  }

  async pressKeys(chord: KeyChord, repeat: number): Promise<void> {
    await this.host.call("keys", {
      mods: modifierCodes(chord.modifiers),
      ...windowsKey(chord.key),
      repeat,
    });
  }

  async listWindows(): Promise<DesktopWindow[]> {
    const windows = await this.host.call<HelperWindow[]>("windows");
    return windows.map(fromHelperWindow);
  }

  focusWindow(id: string): Promise<boolean> {
    // The request number already uses "id", so the window travels as "window".
    return this.host.call<boolean>("focus", { window: id });
  }

  async mouseButton(
    action: "down" | "up",
    at: { x: number; y: number } | undefined,
    button: MouseButton,
  ): Promise<void> {
    await this.host.call("mousebutton", { action, button, ...at });
  }

  windowAction(id: string, operation: WindowOperation, bounds?: Rect): Promise<boolean> {
    return this.host.call<boolean>("winctl", { window: id, action: operation, ...bounds });
  }

  dispose(): void {
    this.host.dispose();
  }
}
