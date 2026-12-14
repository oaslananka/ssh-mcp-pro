import { describe, expect, test } from "vitest";
import {
  fitWithin,
  fullDisplayGeometry,
  imageDimensions,
  toImagePoint,
  toImageRect,
  toScreenPoint,
  zoomSource,
} from "../../src/remote/agent-desktop-geometry.js";
import { parseKeyChord, parseModifiers } from "../../src/remote/agent-desktop-keys.js";
import { windowsKey } from "../../src/remote/agent-desktop-windows.js";

const display = { index: 0, x: 0, y: 0, width: 1920, height: 1080, primary: true };

describe("desktop geometry", () => {
  test("fits screenshots inside the requested box without upscaling", () => {
    expect(fitWithin(1920, 1080, 1280, 800)).toEqual({ width: 1280, height: 720 });
    expect(fitWithin(800, 600, 1280, 800)).toEqual({ width: 800, height: 600 });
    expect(fitWithin(5120, 2880, 2560, 1600)).toEqual({ width: 2560, height: 1440 });
    expect(() => fitWithin(0, 100, 1280, 800)).toThrow("Display size is unavailable");
  });

  test("maps screenshot pixels to screen pixels and back", () => {
    const geometry = fullDisplayGeometry(display);
    expect(geometry.imageWidth).toBe(1280);
    expect(toScreenPoint(geometry, 0, 0)).toEqual({ x: 0, y: 0 });
    expect(toScreenPoint(geometry, 640, 360)).toEqual({ x: 960, y: 540 });
    expect(toScreenPoint(geometry, 1279, 719)).toEqual({ x: 1919, y: 1079 });
    expect(toScreenPoint(geometry, 5000, 5000)).toEqual({ x: 1919, y: 1079 });
    expect(toImagePoint(geometry, 960, 540)).toEqual({ x: 640, y: 360 });
    expect(toImagePoint(geometry, -1, 10)).toBeUndefined();
    expect(toImageRect(geometry, { x: 960, y: 0, width: 960, height: 1080 })).toEqual({
      x: 640,
      y: 0,
      width: 640,
      height: 720,
    });
  });

  test("handles displays with a negative virtual-desktop origin", () => {
    const left = { index: 1, x: -1920, y: 0, width: 1920, height: 1080, primary: false };
    const geometry = fullDisplayGeometry(left);
    expect(toScreenPoint(geometry, 0, 0)).toEqual({ x: -1920, y: 0 });
    expect(toImagePoint(geometry, -960, 540)).toEqual({ x: 640, y: 360 });
  });

  test("turns a zoom region into a screen source rectangle", () => {
    const geometry = fullDisplayGeometry(display);
    expect(zoomSource(geometry, [0, 0, 640, 360])).toEqual({ x: 0, y: 0, width: 960, height: 540 });
    expect(() => zoomSource(geometry, [10, 10, 5, 20])).toThrow("x1 > x0");
  });

  test("reads PNG and JPEG dimensions from headers", () => {
    const png = Buffer.alloc(24);
    png.writeUInt32BE(0x89504e47, 0);
    png.writeUInt32BE(640, 16);
    png.writeUInt32BE(480, 20);
    expect(imageDimensions(png)).toEqual({ width: 640, height: 480 });

    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0xd0,
      0x05, 0x00, 0x03, 0x01, 0x22, 0x00,
    ]);
    expect(imageDimensions(jpeg)).toEqual({ width: 1280, height: 720 });
    expect(imageDimensions(Buffer.from("not an image"))).toBeUndefined();
  });
});

describe("desktop key parsing", () => {
  test("parses chords, aliases and the plus key", () => {
    expect(parseKeyChord("ctrl+shift+t")).toEqual({ modifiers: ["ctrl", "shift"], key: "t" });
    expect(parseKeyChord("Cmd+Return")).toEqual({ modifiers: ["meta"], key: "enter" });
    expect(parseKeyChord("esc")).toEqual({ modifiers: [], key: "escape" });
    expect(parseKeyChord("ctrl++")).toEqual({ modifiers: ["ctrl"], key: "+" });
    expect(parseKeyChord("+")).toEqual({ modifiers: [], key: "+" });
    expect(parseKeyChord("f24")).toEqual({ modifiers: [], key: "f24" });
    expect(parseKeyChord("win")).toEqual({ modifiers: [], key: "meta" });
  });

  test("rejects malformed or unknown keys with a policy error", () => {
    for (const value of ["", "ctrl s", "ctrl+", "a+b", "f25", "hyper+x", 42, "x".repeat(65)]) {
      expect(() => parseKeyChord(value), String(value)).toThrow();
    }
    try {
      parseKeyChord("bogus");
    } catch (error) {
      expect((error as { code?: string }).code).toBe("POLICY_DENIED");
    }
  });

  test("parses modifier lists", () => {
    expect(parseModifiers(undefined)).toEqual([]);
    expect(parseModifiers(["Ctrl", "ctrl", "super"])).toEqual(["ctrl", "meta"]);
    expect(() => parseModifiers(["enter"])).toThrow("modifiers accept");
    expect(() => parseModifiers("ctrl")).toThrow("modifiers must be an array");
  });

  test("maps keys to Windows virtual-key codes or characters", () => {
    expect(windowsKey("enter")).toEqual({ vk: 0x0d });
    expect(windowsKey("f5")).toEqual({ vk: 0x74 });
    expect(windowsKey("ctrl")).toEqual({ vk: 0x11 });
    expect(windowsKey("a")).toEqual({ vk: 0x41 });
    expect(windowsKey("7")).toEqual({ vk: 0x37 });
    expect(windowsKey("/")).toEqual({ char: "/" });
  });
});
