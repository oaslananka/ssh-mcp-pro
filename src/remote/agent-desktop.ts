import { randomUUID } from "node:crypto";
import {
  DEFAULT_MAX_HEIGHT,
  DEFAULT_MAX_WIDTH,
  fitWithin,
  fullDisplayGeometry,
  imageDimensions,
  toImagePoint,
  toImageRect,
  toScreenPoint,
  zoomSource,
  type DisplayBounds,
  type Rect,
  type ScreenshotGeometry,
} from "./agent-desktop-geometry.js";
import {
  parseKeyChord,
  parseModifiers,
  type KeyChord,
  type ModifierKey,
} from "./agent-desktop-keys.js";
import {
  DesktopIdempotencyStore,
  buildFailedVerificationResult,
  buildVerifiedInputResult,
} from "./agent-desktop-verification.js";
import type { DesktopSystem } from "./agent-desktop-system-types.js";
import type { DesktopToolName } from "./types.js";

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

/** Raw bytes of one image; base64 must stay below the 1 MiB agent WebSocket frame. */

/** Wheel steps for a scroll direction: positive dx is right, positive dy is down. */
function scrollVector(
  direction: "up" | "down" | "left" | "right",
  amount: number,
): [number, number] {
  if (direction === "up") return [0, -amount];
  if (direction === "down") return [0, amount];
  return direction === "left" ? [-amount, 0] : [amount, 0];
}
export const MAX_DESKTOP_IMAGE_BYTES = 600_000;

function denied(message: string): Error {
  return Object.assign(new Error(message), { code: "POLICY_DENIED" as const });
}

export function desktopUnavailable(message: string): Error {
  return Object.assign(new Error(message), { code: "UNSUPPORTED_PLATFORM_OR_PRIVILEGE" as const });
}

function integer(
  value: unknown,
  label: string,
  min: number,
  max: number,
  fallback?: number,
): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw denied(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function optionalInteger(
  value: unknown,
  label: string,
  min: number,
  max: number,
): number | undefined {
  return value === undefined ? undefined : integer(value, label, min, max);
}

function button(value: unknown): MouseButton {
  if (value === undefined) return "left";
  if (value === "left" || value === "right" || value === "middle") return value;
  throw denied("button must be left, right or middle");
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Validates desktop actions, keeps the screenshot coordinate space of each
 * display, and maps model coordinates to the operating system.
 */
export class DesktopController {
  private readonly geometries = new Map<number, ScreenshotGeometry>();
  private readonly screenshotIds = new Map<number, string>();
  private readonly captureOptions = new Map<number, Record<string, unknown>>();
  private readonly idempotency = new DesktopIdempotencyStore();
  private activeDisplay = 0;

  constructor(
    private readonly backend: DesktopBackend,
    private readonly system?: DesktopSystem,
  ) {}

  dispose(): void {
    this.backend.dispose();
  }

  async execute(
    tool: DesktopToolName,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const idempotencyKey =
      typeof args.idempotency_key === "string" && args.idempotency_key.length > 0
        ? `${tool}:${args.idempotency_key.slice(0, 128)}`
        : undefined;
    if (idempotencyKey) {
      const cached = this.idempotency.get(idempotencyKey);
      if (cached) return { ...cached, deduplicated: true, retry_action: false };
    }
    const result = await this.executeUnchecked(tool, args);
    if (idempotencyKey) this.idempotency.remember(idempotencyKey, result);
    return result;
  }

  private async executeUnchecked(
    tool: DesktopToolName,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    switch (tool) {
      case "desktop_screenshot":
        return this.screenshot(args);
      case "desktop_list_windows":
        return { windows: await this.windows() };
      case "desktop_focus_window":
        return this.afterInput(args, "focus_window", await this.focus(args));
      case "desktop_click":
        return this.click(args);
      case "desktop_move_mouse": {
        const point = await this.point(args.x, args.y);
        await this.backend.move(point.screen.x, point.screen.y);
        return this.afterInput(args, "move_mouse", { x: point.image.x, y: point.image.y });
      }
      case "desktop_drag":
        return this.drag(args);
      case "desktop_scroll":
        return this.scroll(args);
      case "desktop_type_text": {
        const text = args.text;
        if (typeof text !== "string" || text.length === 0 || text.length > 4000) {
          throw denied("text must contain 1 to 4000 characters");
        }
        await this.backend.typeText(text);
        return this.afterInput(args, "type_text", { characters: [...text].length });
      }
      case "desktop_press_keys": {
        const chord = parseKeyChord(args.keys);
        const repeat = integer(args.repeat, "repeat", 1, 50, 1);
        await this.backend.pressKeys(chord, repeat);
        return this.afterInput(args, "press_keys", {
          keys: [...chord.modifiers, chord.key].join("+"),
          repeat,
        });
      }
      case "desktop_mouse_button":
        return this.mouseButton(args);
      case "desktop_window_control":
        return this.windowControl(args);
      case "desktop_clipboard":
        return this.clipboard(args);
      case "desktop_launch_app":
        return this.launch(args);
    }
  }

  private async displays(): Promise<DisplayBounds[]> {
    const displays = await this.backend.displays();
    if (displays.length === 0)
      throw desktopUnavailable("No display is attached to the signed-in desktop session");
    return displays;
  }

  private async display(index: number): Promise<DisplayBounds> {
    const displays = await this.displays();
    const found = displays.find((item) => item.index === index);
    if (!found)
      throw denied(
        `display ${index} does not exist; this device has ${displays.length} display(s)`,
      );
    return found;
  }

  /** Geometry of the latest full screenshot, or the default one if none was taken yet. */
  private async geometry(): Promise<ScreenshotGeometry> {
    const known = this.geometries.get(this.activeDisplay);
    if (known) return known;
    const geometry = fullDisplayGeometry(await this.display(this.activeDisplay));
    this.geometries.set(this.activeDisplay, geometry);
    return geometry;
  }

  private async point(xValue: unknown, yValue: unknown, expectedScreenshotId?: unknown) {
    const x = integer(xValue, "x", 0, 20000);
    const y = integer(yValue, "y", 0, 20000);
    if (expectedScreenshotId !== undefined) {
      const currentId = this.screenshotIds.get(this.activeDisplay);
      if (
        typeof expectedScreenshotId !== "string" ||
        !currentId ||
        expectedScreenshotId !== currentId
      ) {
        throw denied(
          "Stale or unknown screenshot_id; take a new desktop_screenshot before clicking.",
        );
      }
    }
    const geometry = await this.geometry();
    if (x >= geometry.imageWidth || y >= geometry.imageHeight) {
      throw denied(
        `(${x}, ${y}) is outside the ${geometry.imageWidth}x${geometry.imageHeight} screenshot; take a new desktop_screenshot`,
      );
    }
    return { image: { x, y }, screen: toScreenPoint(geometry, x, y) };
  }

  private async encode(
    source: Rect,
    maxWidth: number,
    maxHeight: number,
    format: ImageFormat,
    quality: number,
  ) {
    let size = fitWithin(source.width, source.height, maxWidth, maxHeight);
    let currentFormat = format;
    let currentQuality = quality;
    for (let attempt = 0; attempt < 5; attempt++) {
      const capture = await this.backend.capture(source, size, currentFormat, currentQuality);
      if (capture.data.length <= MAX_DESKTOP_IMAGE_BYTES) {
        const actual = imageDimensions(capture.data) ?? size;
        return { capture, width: actual.width, height: actual.height };
      }
      if (currentFormat === "png") currentFormat = "jpeg";
      else if (currentQuality > 45) currentQuality = Math.max(45, currentQuality - 20);
      else size = { width: Math.round(size.width * 0.75), height: Math.round(size.height * 0.75) };
    }
    throw desktopUnavailable("The screenshot is too large to transfer; lower max_width or quality");
  }

  private async screenshot(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const index = integer(args.display, "display", 0, 15, this.activeDisplay);
    const display = await this.display(index);
    const maxWidth = integer(args.max_width, "max_width", 320, 2560, DEFAULT_MAX_WIDTH);
    const maxHeight = integer(args.max_height, "max_height", 240, 1600, DEFAULT_MAX_HEIGHT);
    const format: ImageFormat = args.format === "png" ? "png" : "jpeg";
    if (args.format !== undefined && args.format !== "png" && args.format !== "jpeg") {
      throw denied("format must be jpeg or png");
    }
    const quality = integer(args.quality, "quality", 30, 95, 75);
    const region = args.region;
    let source: Rect = { x: display.x, y: display.y, width: display.width, height: display.height };
    if (region !== undefined) {
      if (
        !Array.isArray(region) ||
        region.length !== 4 ||
        !region.every((v) => Number.isSafeInteger(v) && v >= 0)
      ) {
        throw denied("region must be [x0, y0, x1, y1] in screenshot pixels");
      }
      this.activeDisplay = index;
      source = zoomSource(await this.geometry(), region as number[]);
    }
    const encoded = await this.encode(source, maxWidth, maxHeight, format, quality);
    if (
      region !== undefined &&
      (source.width < display.width || source.height < display.height) &&
      encoded.width === display.width &&
      encoded.height === display.height
    ) {
      throw desktopUnavailable(
        "The desktop backend returned an uncropped full-screen image for the requested region.",
      );
    }
    const screenshotId = randomUUID();
    const geometry: ScreenshotGeometry = {
      display,
      source,
      imageWidth: encoded.width,
      imageHeight: encoded.height,
    };
    if (region === undefined) {
      this.activeDisplay = index;
      this.geometries.set(index, geometry);
      this.screenshotIds.set(index, screenshotId);
      this.captureOptions.set(index, {
        max_width: maxWidth,
        max_height: maxHeight,
        format,
        quality,
      });
    }
    const cursor = await this.backend.cursor().catch(() => undefined);
    return {
      screenshot: {
        screenshot_id: screenshotId,
        coordinate_space: "full_screenshot",
        display: index,
        displays: (await this.displays()).length,
        image_width: encoded.width,
        image_height: encoded.height,
        screen_width: display.width,
        screen_height: display.height,
        mime_type: encoded.capture.mimeType,
        cursor: cursor ? (toImagePoint(geometry, cursor.x, cursor.y) ?? null) : null,
        zoom_region: region ?? null,
        captured_at: new Date().toISOString(),
      },
      image: { data: encoded.capture.data.toString("base64"), mime_type: encoded.capture.mimeType },
    };
  }

  private async windows(): Promise<Record<string, unknown>[]> {
    const geometry = await this.geometry();
    const windows = await this.backend.listWindows();
    return windows.slice(0, 100).map((window) => ({
      id: window.id,
      title: window.title.slice(0, 200),
      app: window.app.slice(0, 120),
      focused: window.focused,
      minimized: window.minimized,
      bounds: toImageRect(geometry, window.bounds),
    }));
  }

  private async focus(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const windowId = typeof args.window_id === "string" ? args.window_id : undefined;
    const title =
      typeof args.title_contains === "string" ? args.title_contains.toLowerCase() : undefined;
    if (!windowId && !title) throw denied("window_id or title_contains is required");
    const windows = await this.backend.listWindows();
    const target = windows.find((w) =>
      windowId ? w.id === windowId : w.title.toLowerCase().includes(title ?? ""),
    );
    if (!target) throw denied("No visible window matches; call desktop_list_windows first");
    if (!(await this.backend.focusWindow(target.id))) {
      throw desktopUnavailable(
        "The operating system refused to bring this window to the foreground",
      );
    }
    return {
      window_id: target.id,
      title: target.title.slice(0, 200),
      app: target.app.slice(0, 120),
    };
  }

  private async click(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const point = await this.point(args.x, args.y, args.screenshot_id);
    const which = button(args.button);
    const clicks = integer(args.clicks, "clicks", 1, 3, 1);
    const modifiers = parseModifiers(args.modifiers);
    await this.backend.click(point.screen.x, point.screen.y, which, clicks, modifiers);
    return this.afterInput(args, "click", { ...point.image, button: which, clicks, modifiers });
  }

  private async drag(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const from = await this.point(args.from_x, args.from_y);
    const to = await this.point(args.to_x, args.to_y);
    const which = button(args.button);
    const modifiers = parseModifiers(args.modifiers);
    await this.backend.drag(from.screen, to.screen, which, modifiers);
    return this.afterInput(args, "drag", { from: from.image, to: to.image, button: which });
  }

  private async scroll(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const direction = args.direction;
    if (
      direction !== "up" &&
      direction !== "down" &&
      direction !== "left" &&
      direction !== "right"
    ) {
      throw denied("direction must be up, down, left or right");
    }
    const amount = integer(args.amount, "amount", 1, 50, 3);
    const hasPoint = args.x !== undefined || args.y !== undefined;
    const point = hasPoint ? await this.point(args.x, args.y) : undefined;
    const [dx, dy] = scrollVector(direction, amount);
    await this.backend.scroll(point?.screen, dx, dy, parseModifiers(args.modifiers));
    return this.afterInput(args, "scroll", { direction, amount, ...(point ? point.image : {}) });
  }

  private async mouseButton(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const action = args.action;
    if (action !== "down" && action !== "up") throw denied("action must be down or up");
    const which = button(args.button);
    const point =
      args.x !== undefined || args.y !== undefined ? await this.point(args.x, args.y) : undefined;
    await this.backend.mouseButton(action, point?.screen, which);
    return this.afterInput(args, "mouse_button", {
      action,
      button: which,
      ...point?.image,
    });
  }

  private async windowControl(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = args.window_id;
    if (typeof id !== "string" || id.length === 0 || id.length > 64) {
      throw denied("window_id is required; take it from desktop_list_windows");
    }
    const action = args.action;
    const simple = ["minimize", "maximize", "restore", "close"] as const;
    let operation: WindowOperation;
    let bounds: Rect | undefined;
    if ((simple as readonly unknown[]).includes(action)) {
      operation = action as WindowOperation;
    } else if (action === "move" || action === "resize" || action === "set_bounds") {
      operation = "set_bounds";
      bounds = await this.targetBounds(id, action, args);
    } else {
      throw denied("action must be minimize, maximize, restore, close, move, resize or set_bounds");
    }
    if (!(await this.backend.windowAction(id, operation, bounds))) {
      throw desktopUnavailable("The operating system refused the window operation");
    }
    return this.afterInput(args, "window_control", { window_id: id, action });
  }

  /** Converts screenshot pixels to a screen rectangle; unspecified parts keep the window's own value. */
  private async targetBounds(
    id: string,
    action: "move" | "resize" | "set_bounds",
    args: Record<string, unknown>,
  ): Promise<Rect> {
    const current = (await this.backend.listWindows()).find((window) => window.id === id);
    if (!current) throw denied("No visible window has that id; call desktop_list_windows first");
    const geometry = await this.geometry();
    const scaleX = geometry.source.width / geometry.imageWidth;
    const scaleY = geometry.source.height / geometry.imageHeight;
    const moves = action !== "resize";
    const resizes = action !== "move";
    let { x, y, width, height } = current.bounds;
    if (moves) {
      const px = integer(args.x, "x", 0, 20000);
      const py = integer(args.y, "y", 0, 20000);
      x = Math.round(geometry.source.x + px * scaleX);
      y = Math.round(geometry.source.y + py * scaleY);
    }
    if (resizes) {
      width = Math.round(integer(args.width, "width", 50, 20000) * scaleX);
      height = Math.round(integer(args.height, "height", 50, 20000) * scaleY);
    }
    return { x, y, width, height };
  }

  private async clipboard(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const system = this.requireSystem();
    if (args.action === "read") {
      const text = (await system.readClipboard()).slice(0, 100_000);
      return { performed: "clipboard_read", detail: { characters: [...text].length }, text };
    }
    if (args.action !== "write") throw denied("action must be read or write");
    const text = args.text;
    if (typeof text !== "string" || text.length > 100_000) {
      throw denied("text must be a string of at most 100000 characters");
    }
    await system.writeClipboard(text);
    return { performed: "clipboard_write", detail: { characters: [...text].length } };
  }

  private async launch(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const target = args.target;
    if (typeof target !== "string" || target.length === 0 || target.length > 1024) {
      throw denied("target must contain 1 to 1024 characters");
    }
    const list = args.args ?? [];
    if (
      !Array.isArray(list) ||
      list.length > 32 ||
      !list.every((item) => typeof item === "string" && item.length <= 1024)
    ) {
      throw denied("args must be at most 32 strings of up to 1024 characters");
    }
    await this.requireSystem().launch(target, list as string[]);
    return this.afterInput(args, "launch_app", { target, args: list.length });
  }

  private requireSystem(): DesktopSystem {
    if (!this.system)
      throw desktopUnavailable("Clipboard and application launch are not available here");
    return this.system;
  }

  private async afterInput(
    args: Record<string, unknown>,
    performed: string,
    detail: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (args.screenshot_after !== true) return { performed, detail };
    const settle = optionalInteger(args.settle_ms, "settle_ms", 0, 5000) ?? 350;
    await delay(settle);
    const options = this.captureOptions.get(this.activeDisplay) ?? {};
    try {
      const shot = await this.screenshot({ ...options, display: this.activeDisplay });
      return buildVerifiedInputResult(performed, detail, shot);
    } catch (error) {
      return buildFailedVerificationResult(performed, detail, error) as unknown as Record<
        string,
        unknown
      >;
    }
  }
}
