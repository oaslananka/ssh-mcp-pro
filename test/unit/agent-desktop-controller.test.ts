import { describe, expect, test, vi } from "vitest";
import type { DisplayBounds, Rect } from "../../src/remote/agent-desktop-geometry.js";
import type { KeyChord, ModifierKey } from "../../src/remote/agent-desktop-keys.js";
import {
  DesktopController,
  MAX_DESKTOP_IMAGE_BYTES,
  type DesktopBackend,
  type ImageFormat,
  type MouseButton,
  type WindowOperation,
} from "../../src/remote/agent-desktop.js";
import type { DesktopSystem } from "../../src/remote/agent-desktop-system-types.js";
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
  mouseButton(
    action: "down" | "up",
    at: { x: number; y: number } | undefined,
    button: MouseButton,
  ) {
    this.calls.push(["mouseButton", action, at, button]);
    return Promise.resolve();
  }
  windowResult = true;
  windowAction(id: string, operation: WindowOperation, bounds?: Rect) {
    this.calls.push(["windowAction", id, operation, bounds]);
    return Promise.resolve(this.windowResult);
  }
  dispose() {
    this.disposed = true;
  }
}

class FakeSystem implements DesktopSystem {
  clipboard = "from the device";
  readonly launched: Array<[string, string[]]> = [];
  readClipboard() {
    return Promise.resolve(this.clipboard);
  }
  writeClipboard(text: string) {
    this.clipboard = text;
    return Promise.resolve();
  }
  launch(target: string, args: string[]) {
    this.launched.push([target, args]);
    return Promise.resolve();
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

describe("desktop controller: window, mouse button, clipboard and launch", () => {
  test("presses and releases a mouse button at a mapped point", async () => {
    const backend = new FakeBackend();
    const controller = new DesktopController(backend);
    await controller.execute("desktop_screenshot", {});
    const down = await controller.execute("desktop_mouse_button", {
      action: "down",
      button: "right",
      x: 640,
      y: 360,
    });
    await controller.execute("desktop_mouse_button", { action: "up", button: "right" });
    expect(down.performed).toBe("mouse_button");
    expect(backend.calls).toContainEqual(["mouseButton", "down", { x: 960, y: 540 }, "right"]);
    expect(backend.calls).toContainEqual(["mouseButton", "up", undefined, "right"]);
    await denied(controller.execute("desktop_mouse_button", { action: "hold" }), /down or up/u);
  });

  test("minimizes, maximizes and closes windows by id", async () => {
    const backend = new FakeBackend();
    const controller = new DesktopController(backend);
    for (const action of ["minimize", "maximize", "restore", "close"]) {
      await controller.execute("desktop_window_control", { window_id: "w1", action });
    }
    expect(backend.calls.filter((call) => call[0] === "windowAction")).toEqual([
      ["windowAction", "w1", "minimize", undefined],
      ["windowAction", "w1", "maximize", undefined],
      ["windowAction", "w1", "restore", undefined],
      ["windowAction", "w1", "close", undefined],
    ]);
  });

  test("moves and resizes using screenshot pixels and keeps the other dimension", async () => {
    const backend = new FakeBackend();
    const controller = new DesktopController(backend);
    await controller.execute("desktop_screenshot", {});
    await controller.execute("desktop_window_control", {
      window_id: "w1",
      action: "move",
      x: 100,
      y: 80,
    });
    await controller.execute("desktop_window_control", {
      window_id: "w1",
      action: "resize",
      width: 640,
      height: 360,
    });
    await controller.execute("desktop_window_control", {
      window_id: "w1",
      action: "set_bounds",
      x: 0,
      y: 0,
      width: 1280,
      height: 720,
    });
    const calls = backend.calls.filter((call) => call[0] === "windowAction");
    expect(calls[0]).toEqual([
      "windowAction",
      "w1",
      "set_bounds",
      { x: 150, y: 120, width: 960, height: 540 },
    ]);
    expect(calls[1]).toEqual([
      "windowAction",
      "w1",
      "set_bounds",
      { x: 0, y: 0, width: 960, height: 540 },
    ]);
    expect(calls[2]).toEqual([
      "windowAction",
      "w1",
      "set_bounds",
      { x: 0, y: 0, width: 1920, height: 1080 },
    ]);
  });

  test("rejects unknown windows, actions and missing bounds, and reports an OS refusal", async () => {
    const backend = new FakeBackend();
    const controller = new DesktopController(backend);
    await denied(controller.execute("desktop_window_control", { action: "close" }), /window_id/u);
    await denied(
      controller.execute("desktop_window_control", { window_id: "w1", action: "explode" }),
      /action must be/u,
    );
    await denied(
      controller.execute("desktop_window_control", { window_id: "w9", action: "move", x: 1, y: 1 }),
      /No visible window/u,
    );
    await denied(
      controller.execute("desktop_window_control", { window_id: "w1", action: "move" }),
      /x must be/u,
    );
    backend.windowResult = false;
    await expect(
      controller.execute("desktop_window_control", { window_id: "w1", action: "close" }),
    ).rejects.toMatchObject({
      code: "UNSUPPORTED_PLATFORM_OR_PRIVILEGE",
    });
  });

  test("reads and writes the clipboard and reports only the length of what was written", async () => {
    const system = new FakeSystem();
    const controller = new DesktopController(new FakeBackend(), system);
    expect(await controller.execute("desktop_clipboard", { action: "read" })).toMatchObject({
      performed: "clipboard_read",
      text: "from the device",
    });
    const written = await controller.execute("desktop_clipboard", {
      action: "write",
      text: "secret ✓",
    });
    expect(written).toEqual({ performed: "clipboard_write", detail: { characters: 8 } });
    expect(system.clipboard).toBe("secret ✓");
    await denied(controller.execute("desktop_clipboard", { action: "write" }), /text must be/u);
    await denied(controller.execute("desktop_clipboard", { action: "paste" }), /read or write/u);
  });

  test("launches applications with separate arguments and validates them", async () => {
    const system = new FakeSystem();
    const controller = new DesktopController(new FakeBackend(), system);
    const result = await controller.execute("desktop_launch_app", {
      target: "notepad.exe",
      args: ["C:\\notes.txt", "--flag value"],
    });
    expect(result).toEqual({ performed: "launch_app", detail: { target: "notepad.exe", args: 2 } });
    expect(system.launched).toEqual([["notepad.exe", ["C:\\notes.txt", "--flag value"]]]);
    await denied(controller.execute("desktop_launch_app", { target: "" }), /target must/u);
    await denied(
      controller.execute("desktop_launch_app", { target: "x", args: [1] }),
      /args must/u,
    );
    await denied(
      controller.execute("desktop_launch_app", { target: "x", args: "a b" }),
      /args must/u,
    );
  });

  test("clipboard and launch are unavailable without a system integration", async () => {
    const controller = new DesktopController(new FakeBackend());
    await expect(controller.execute("desktop_clipboard", { action: "read" })).rejects.toMatchObject(
      {
        code: "UNSUPPORTED_PLATFORM_OR_PRIVILEGE",
      },
    );
  });

  test("reports partial success with verification failed and retry_action false when post-input capture fails", async () => {
    vi.useFakeTimers();
    try {
      const backend = new FakeBackend();
      const controller = new DesktopController(backend);
      await controller.execute("desktop_screenshot", {});
      backend.oversizedCaptures = 20;

      const clickPending = controller.execute("desktop_click", {
        x: 20,
        y: 30,
        screenshot_after: true,
        settle_ms: 50,
      });
      await vi.advanceTimersByTimeAsync(50);
      const clickResult = await clickPending;
      expect(clickResult).toMatchObject({
        performed: "click",
        action_performed: true,
        verification: "failed",
        retry_action: false,
        verification_error: { code: "UNSUPPORTED_PLATFORM_OR_PRIVILEGE" },
      });
      expect(backend.calls.filter((c) => c[0] === "click")).toHaveLength(1);

      const typePending = controller.execute("desktop_type_text", {
        text: "once",
        screenshot_after: true,
        settle_ms: 10,
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(await typePending).toMatchObject({
        performed: "type_text",
        action_performed: true,
        verification: "failed",
        retry_action: false,
      });
      expect(backend.calls.filter((c) => c[0] === "type")).toHaveLength(1);

      const keyPending = controller.execute("desktop_press_keys", {
        keys: "enter",
        screenshot_after: true,
        settle_ms: 10,
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(await keyPending).toMatchObject({
        performed: "press_keys",
        action_performed: true,
        verification: "failed",
        retry_action: false,
      });
      expect(backend.calls.filter((c) => c[0] === "keys")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("deduplicates repeated calls with the same idempotency_key while allowing distinct actions", async () => {
    const backend = new FakeBackend();
    const controller = new DesktopController(backend);
    await controller.execute("desktop_screenshot", {});

    const first = await controller.execute("desktop_click", {
      x: 50,
      y: 60,
      idempotency_key: "submit-btn-1",
    });
    const duplicate = await controller.execute("desktop_click", {
      x: 50,
      y: 60,
      idempotency_key: "submit-btn-1",
    });
    const secondLegitimate = await controller.execute("desktop_click", {
      x: 50,
      y: 60,
      idempotency_key: "submit-btn-2",
    });

    expect(first).toMatchObject({ performed: "click" });
    expect(duplicate).toMatchObject({
      performed: "click",
      deduplicated: true,
      retry_action: false,
    });
    expect(secondLegitimate).toMatchObject({ performed: "click" });
    expect(backend.calls.filter((c) => c[0] === "click")).toHaveLength(2);
  });

  test("rejects stale screenshot_id and refuses uncropped full-screen image for region request", async () => {
    const backend = new FakeBackend();
    const controller = new DesktopController(backend);
    const shot1 = await controller.execute("desktop_screenshot", {});
    const id1 = (shot1.screenshot as { screenshot_id: string }).screenshot_id;
    expect(typeof id1).toBe("string");
    await controller.execute("desktop_click", { x: 10, y: 10, screenshot_id: id1 });
    await controller.execute("desktop_screenshot", {});
    await denied(
      controller.execute("desktop_click", { x: 10, y: 10, screenshot_id: id1 }),
      /Stale or unknown screenshot_id/u,
    );

    const lyingBackend = new FakeBackend();
    lyingBackend.capture = async () => ({
      data: png(1920, 1080),
      mimeType: "image/png",
    });
    const lyingController = new DesktopController(lyingBackend);
    await lyingController.execute("desktop_screenshot", {});
    await expect(
      lyingController.execute("desktop_screenshot", { region: [0, 0, 300, 200], format: "png" }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_PLATFORM_OR_PRIVILEGE" });
  });
});
