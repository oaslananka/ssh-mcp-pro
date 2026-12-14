import { describe, expect, test, vi } from "vitest";
import type { DisplayBounds, Rect } from "../../src/remote/agent-desktop-geometry.js";
import type { KeyChord, ModifierKey } from "../../src/remote/agent-desktop-keys.js";
import {
  DesktopController,
  MAX_DESKTOP_IMAGE_BYTES,
  type DesktopBackend,
  type ImageFormat,
  type MouseButton,
} from "../../src/remote/agent-desktop.js";
import {
  createDesktopBackend,
  isDesktopDisabledLocally,
} from "../../src/remote/agent-desktop-backends.js";

function png(width: number, height: number, size = 64): Buffer {
  const data = Buffer.alloc(Math.max(24, size));
  data.writeUInt32BE(0x89504e47, 0);
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
}

class FakeBackend implements DesktopBackend {
  readonly name = "fake";
  readonly calls: Array<[string, ...unknown[]]> = [];
  displayList: DisplayBounds[] = [
    { index: 0, x: 0, y: 0, width: 1920, height: 1080, primary: true },
    { index: 1, x: 1920, y: 0, width: 2560, height: 1440, primary: false },
  ];
  oversizedCaptures = 0;
  disposed = false;

  displays() {
    return Promise.resolve(this.displayList);
  }
  capture(
    source: Rect,
    size: { width: number; height: number },
    format: ImageFormat,
    quality: number,
  ) {
    this.calls.push(["capture", source, size, format, quality]);
    if (this.oversizedCaptures > 0) {
      this.oversizedCaptures--;
      return Promise.resolve({
        data: png(size.width, size.height, MAX_DESKTOP_IMAGE_BYTES + 1),
        mimeType: "image/png" as const,
      });
    }
    const mimeType = format === "png" ? ("image/png" as const) : ("image/jpeg" as const);
    return Promise.resolve({ data: png(size.width, size.height), mimeType });
  }
  cursor() {
    return Promise.resolve({ x: 960, y: 540 });
  }
  move(x: number, y: number) {
    this.calls.push(["move", x, y]);
    return Promise.resolve();
  }
  click(x: number, y: number, button: MouseButton, clicks: number, modifiers: ModifierKey[]) {
    this.calls.push(["click", x, y, button, clicks, modifiers]);
    return Promise.resolve();
  }
  drag(from: { x: number; y: number }, to: { x: number; y: number }, button: MouseButton) {
    this.calls.push(["drag", from, to, button]);
    return Promise.resolve();
  }
  scroll(at: { x: number; y: number } | undefined, dx: number, dy: number) {
    this.calls.push(["scroll", at, dx, dy]);
    return Promise.resolve();
  }
  typeText(text: string) {
    this.calls.push(["type", text]);
    return Promise.resolve();
  }
  pressKeys(chord: KeyChord, repeat: number) {
    this.calls.push(["keys", chord, repeat]);
    return Promise.resolve();
  }
  listWindows() {
    return Promise.resolve([
      {
        id: "w1",
        title: "Editor — notes.txt",
        app: "notepad",
        bounds: { x: 0, y: 0, width: 960, height: 540 },
        focused: true,
        minimized: false,
      },
    ]);
  }
  focusWindow(id: string) {
    this.calls.push(["focus", id]);
    return Promise.resolve(id === "w1");
  }
  dispose() {
    this.disposed = true;
  }
}

function denied(promise: Promise<unknown>, pattern: RegExp) {
  return expect(promise).rejects.toMatchObject({ code: "POLICY_DENIED", message: pattern });
}

describe("desktop controller", () => {
  test("returns a downscaled screenshot with metadata and base64 image", async () => {
    const backend = new FakeBackend();
    const controller = new DesktopController(backend);
    const result = await controller.execute("desktop_screenshot", {});
    expect(result.screenshot).toMatchObject({
      display: 0,
      displays: 2,
      image_width: 1280,
      image_height: 720,
      screen_width: 1920,
      screen_height: 1080,
      mime_type: "image/jpeg",
      cursor: { x: 640, y: 360 },
      zoom_region: null,
    });
    expect(result.image).toMatchObject({ mime_type: "image/jpeg", data: expect.any(String) });
    expect(backend.calls[0]).toEqual([
      "capture",
      { x: 0, y: 0, width: 1920, height: 1080 },
      { width: 1280, height: 720 },
      "jpeg",
      75,
    ]);
  });

  test("maps clicks from screenshot pixels to the captured display", async () => {
    const backend = new FakeBackend();
    const controller = new DesktopController(backend);
    await controller.execute("desktop_screenshot", { display: 1 });
    const result = await controller.execute("desktop_click", {
      x: 640,
      y: 360,
      button: "right",
      clicks: 2,
      modifiers: ["shift"],
    });
    expect(result).toEqual({
      performed: "click",
      detail: { x: 640, y: 360, button: "right", clicks: 2, modifiers: ["shift"] },
    });
    expect(backend.calls.at(-1)).toEqual(["click", 3201, 721, "right", 2, ["shift"]]);
  });

  test("uses the default geometry before any screenshot and rejects points outside it", async () => {
    const backend = new FakeBackend();
    const controller = new DesktopController(backend);
    await controller.execute("desktop_move_mouse", { x: 0, y: 0 });
    expect(backend.calls.at(-1)).toEqual(["move", 0, 0]);
    await denied(controller.execute("desktop_click", { x: 1280, y: 10 }), /outside the 1280x720/u);
    await denied(controller.execute("desktop_click", { x: -1, y: 10 }), /x must be an integer/u);
    await denied(controller.execute("desktop_click", { x: 1, y: 1, button: "side" }), /button/u);
  });

  test("zoomed screenshots do not change the click coordinate space", async () => {
    const backend = new FakeBackend();
    const controller = new DesktopController(backend);
    await controller.execute("desktop_screenshot", {});
    const zoom = await controller.execute("desktop_screenshot", { region: [0, 0, 640, 360] });
    expect(zoom.screenshot).toMatchObject({ zoom_region: [0, 0, 640, 360], image_width: 960 });
    await controller.execute("desktop_click", { x: 1279, y: 719 });
    expect(backend.calls.at(-1)).toEqual(["click", 1919, 1079, "left", 1, []]);
    await denied(controller.execute("desktop_screenshot", { region: [1, 2, 3] }), /region/u);
  });

  test("lowers quality and size until the image fits the transfer limit", async () => {
    const backend = new FakeBackend();
    backend.oversizedCaptures = 3;
    const controller = new DesktopController(backend);
    const result = await controller.execute("desktop_screenshot", { format: "png", quality: 90 });
    const captures = backend.calls.filter((call) => call[0] === "capture");
    expect(captures.map((call) => [call[3], call[4]])).toEqual([
      ["png", 90],
      ["jpeg", 90],
      ["jpeg", 70],
      ["jpeg", 50],
    ]);
    expect(result.screenshot).toMatchObject({ mime_type: "image/jpeg" });

    const stubborn = new FakeBackend();
    stubborn.oversizedCaptures = 10;
    await expect(
      new DesktopController(stubborn).execute("desktop_screenshot", {}),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_PLATFORM_OR_PRIVILEGE" });
  });

  test("drags, scrolls, types and presses keys with validated input", async () => {
    const backend = new FakeBackend();
    const controller = new DesktopController(backend);
    await controller.execute("desktop_screenshot", {});
    await controller.execute("desktop_drag", { from_x: 0, from_y: 0, to_x: 640, to_y: 360 });
    expect(backend.calls.at(-1)).toEqual(["drag", { x: 0, y: 0 }, { x: 960, y: 540 }, "left"]);
    await controller.execute("desktop_scroll", { direction: "up", amount: 5 });
    expect(backend.calls.at(-1)).toEqual(["scroll", undefined, 0, -5]);
    await controller.execute("desktop_scroll", { direction: "right", x: 10, y: 10 });
    expect(backend.calls.at(-1)).toEqual(["scroll", { x: 15, y: 15 }, 3, 0]);
    const typed = await controller.execute("desktop_type_text", { text: "héllo 👋" });
    expect(typed).toEqual({ performed: "type_text", detail: { characters: 7 } });
    const keys = await controller.execute("desktop_press_keys", { keys: "ctrl+s", repeat: 2 });
    expect(keys).toEqual({ performed: "press_keys", detail: { keys: "ctrl+s", repeat: 2 } });
    await denied(controller.execute("desktop_type_text", { text: "" }), /text must/u);
    await denied(controller.execute("desktop_scroll", { direction: "sideways" }), /direction/u);
  });

  test("lists and focuses windows in screenshot coordinates", async () => {
    const backend = new FakeBackend();
    const controller = new DesktopController(backend);
    await controller.execute("desktop_screenshot", {});
    const listed = await controller.execute("desktop_list_windows", {});
    expect(listed.windows).toEqual([
      {
        id: "w1",
        title: "Editor — notes.txt",
        app: "notepad",
        focused: true,
        minimized: false,
        bounds: { x: 0, y: 0, width: 640, height: 360 },
      },
    ]);
    const focused = await controller.execute("desktop_focus_window", { title_contains: "EDITOR" });
    expect(focused).toMatchObject({ performed: "focus_window", detail: { window_id: "w1" } });
    await denied(controller.execute("desktop_focus_window", {}), /window_id or title_contains/u);
    await denied(
      controller.execute("desktop_focus_window", { window_id: "missing" }),
      /No visible window/u,
    );
  });

  test("returns a fresh screenshot after input when asked", async () => {
    vi.useFakeTimers();
    try {
      const backend = new FakeBackend();
      const controller = new DesktopController(backend);
      await controller.execute("desktop_screenshot", { max_width: 640, max_height: 400 });
      const pending = controller.execute("desktop_click", {
        x: 10,
        y: 10,
        screenshot_after: true,
        settle_ms: 100,
      });
      await vi.advanceTimersByTimeAsync(100);
      const result = await pending;
      expect(result).toMatchObject({
        performed: "click",
        screenshot: { image_width: 640, image_height: 360 },
        image: { data: expect.any(String) },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("reports a missing display and disposes the backend", async () => {
    const backend = new FakeBackend();
    backend.displayList = [];
    const controller = new DesktopController(backend);
    await expect(controller.execute("desktop_screenshot", {})).rejects.toMatchObject({
      code: "UNSUPPORTED_PLATFORM_OR_PRIVILEGE",
    });
    await denied(
      new DesktopController(new FakeBackend()).execute("desktop_screenshot", { display: 5 }),
      /display 5 does not exist/u,
    );
    controller.dispose();
    expect(backend.disposed).toBe(true);
  });
});

describe("desktop backend selection", () => {
  test("honors the local owner kill switch", () => {
    for (const value of ["off", "0", "false", "NO", "disabled"]) {
      expect(isDesktopDisabledLocally({ SSH_MCP_AGENT_DESKTOP: value })).toBe(true);
    }
    expect(isDesktopDisabledLocally({})).toBe(false);
    expect(isDesktopDisabledLocally({ SSH_MCP_AGENT_DESKTOP: "on" })).toBe(false);
  });

  test("refuses unsupported platforms with a stable code", () => {
    expect(() => createDesktopBackend("aix")).toThrow(
      expect.objectContaining({ code: "UNSUPPORTED_PLATFORM_OR_PRIVILEGE" }),
    );
  });
});
