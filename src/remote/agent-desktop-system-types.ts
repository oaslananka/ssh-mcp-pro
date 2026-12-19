import type { Rect, DisplayBounds } from "./agent-desktop-geometry.js";
import type { KeyChord, ModifierKey } from "./agent-desktop-keys.js";

/** Clipboard and application launch for the computer the agent runs on. */
export interface DesktopSystem {
  readClipboard(): Promise<string>;
  writeClipboard(text: string): Promise<void>;
  launch(target: string, args: string[]): Promise<void>;
}

export type MouseButton = "left" | "right" | "middle";
export type ImageFormat = "jpeg" | "png";
/** Window operations a backend performs; move and resize arrive as set_bounds in screen pixels. */
export type WindowOperation = "minimize" | "maximize" | "restore" | "close" | "set_bounds";

export interface DesktopCapture {
  data: Buffer;
  mimeType: "image/jpeg" | "image/png";
}

export interface DesktopWindow {
  id: string;
  title: string;
  app: string;
  pid?: number | undefined;
  bounds: Rect;
  focused: boolean;
  minimized: boolean;
}

/** A window as the macOS and Windows helpers report it. */
export interface HelperWindow {
  id: string;
  title: string;
  app: string;
  pid: number;
  x: number;
  y: number;
  width: number;
  height: number;
  focused: boolean;
  minimized: boolean;
}

export function fromHelperWindow(w: HelperWindow): DesktopWindow {
  return {
    id: w.id,
    title: w.title,
    app: w.app,
    pid: w.pid,
    bounds: { x: w.x, y: w.y, width: w.width, height: w.height },
    focused: w.focused,
    minimized: w.minimized,
  };
}

/** One operating-system integration. Coordinates are absolute input-space units. */
export interface DesktopBackend {
  readonly name: string;
  displays(): Promise<DisplayBounds[]>;
  capture(
    source: Rect,
    size: { width: number; height: number },
    format: ImageFormat,
    quality: number,
  ): Promise<DesktopCapture>;
  cursor(): Promise<{ x: number; y: number } | undefined>;
  move(x: number, y: number): Promise<void>;
  click(
    x: number,
    y: number,
    button: MouseButton,
    clicks: number,
    modifiers: ModifierKey[],
  ): Promise<void>;
  drag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    button: MouseButton,
    modifiers: ModifierKey[],
  ): Promise<void>;
  /** Positive dy scrolls down, positive dx scrolls right, in wheel notches. */
  scroll(
    at: { x: number; y: number } | undefined,
    dx: number,
    dy: number,
    modifiers: ModifierKey[],
  ): Promise<void>;
  typeText(text: string): Promise<void>;
  pressKeys(chord: KeyChord, repeat: number): Promise<void>;
  listWindows(): Promise<DesktopWindow[]>;
  focusWindow(id: string): Promise<boolean>;
  /** Press or release one mouse button, moving to `at` first when given. */
  mouseButton(
    action: "down" | "up",
    at: { x: number; y: number } | undefined,
    button: MouseButton,
  ): Promise<void>;
  windowAction(id: string, operation: WindowOperation, bounds?: Rect): Promise<boolean>;
  dispose(): void;
}
