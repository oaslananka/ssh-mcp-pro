/**
 * Pure geometry helpers for desktop control. Screenshots are downscaled so a
 * model sees a stable, modest image; input coordinates arrive in that image's
 * pixel space and are mapped back to the platform's input coordinate space
 * (physical pixels on Windows and Linux, points on macOS).
 */

export interface DisplayBounds {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenshotGeometry {
  display: DisplayBounds;
  /** Captured screen area in input units; the whole display unless zoomed. */
  source: Rect;
  imageWidth: number;
  imageHeight: number;
}

export const DEFAULT_MAX_WIDTH = 1280;
export const DEFAULT_MAX_HEIGHT = 800;
/** Largest long edge and pixel count that current computer-use models read without resampling. */
const MODEL_MAX_LONG_EDGE = 2560;
const MODEL_MAX_PIXELS = 4_000_000;

/** Fit a source size inside a bounding box, preserving aspect ratio and never upscaling. */
export function fitWithin(
  width: number,
  height: number,
  maxWidth: number,
  maxHeight: number,
): { width: number; height: number } {
  if (width <= 0 || height <= 0) throw new Error("Display size is unavailable");
  const scale = Math.min(
    1,
    maxWidth / width,
    maxHeight / height,
    MODEL_MAX_LONG_EDGE / Math.max(width, height),
    Math.sqrt(MODEL_MAX_PIXELS / (width * height)),
  );
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** Map a point in screenshot pixels to absolute input coordinates. */
export function toScreenPoint(geometry: ScreenshotGeometry, x: number, y: number) {
  const clampedX = Math.min(Math.max(x, 0), geometry.imageWidth - 1);
  const clampedY = Math.min(Math.max(y, 0), geometry.imageHeight - 1);
  return {
    x: Math.round(
      geometry.source.x + (clampedX + 0.5) * (geometry.source.width / geometry.imageWidth) - 0.5,
    ),
    y: Math.round(
      geometry.source.y + (clampedY + 0.5) * (geometry.source.height / geometry.imageHeight) - 0.5,
    ),
  };
}

/** Map an absolute input-space point back to screenshot pixels, or undefined when outside. */
export function toImagePoint(geometry: ScreenshotGeometry, x: number, y: number) {
  const relX = (x - geometry.source.x) * (geometry.imageWidth / geometry.source.width);
  const relY = (y - geometry.source.y) * (geometry.imageHeight / geometry.source.height);
  if (relX < 0 || relY < 0 || relX >= geometry.imageWidth || relY >= geometry.imageHeight) {
    return undefined;
  }
  return { x: Math.floor(relX), y: Math.floor(relY) };
}

/** Map an input-space rectangle (e.g. a window) to screenshot pixels, clipped to the image. */
export function toImageRect(geometry: ScreenshotGeometry, rect: Rect): Rect {
  const sx = geometry.imageWidth / geometry.source.width;
  const sy = geometry.imageHeight / geometry.source.height;
  return {
    x: Math.round((rect.x - geometry.source.x) * sx),
    y: Math.round((rect.y - geometry.source.y) * sy),
    width: Math.round(rect.width * sx),
    height: Math.round(rect.height * sy),
  };
}

/** Geometry for a full-display screenshot at the requested maximum size. */
export function fullDisplayGeometry(
  display: DisplayBounds,
  maxWidth = DEFAULT_MAX_WIDTH,
  maxHeight = DEFAULT_MAX_HEIGHT,
): ScreenshotGeometry {
  const size = fitWithin(display.width, display.height, maxWidth, maxHeight);
  return {
    display,
    source: { x: display.x, y: display.y, width: display.width, height: display.height },
    imageWidth: size.width,
    imageHeight: size.height,
  };
}

/** Convert a zoom rectangle [x0, y0, x1, y1] in screenshot pixels to an input-space source rect. */
export function zoomSource(geometry: ScreenshotGeometry, region: readonly number[]): Rect {
  const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = region;
  if (x1 <= x0 || y1 <= y0)
    throw new Error("region must be [x0, y0, x1, y1] with x1 > x0 and y1 > y0");
  const topLeft = toScreenPoint(geometry, x0, y0);
  const bottomRight = toScreenPoint(geometry, x1 - 1, y1 - 1);
  return {
    x: topLeft.x,
    y: topLeft.y,
    width: Math.max(1, bottomRight.x - topLeft.x + 1),
    height: Math.max(1, bottomRight.y - topLeft.y + 1),
  };
}

/** Read the pixel size of a PNG or JPEG image from its header. */
export function imageDimensions(data: Buffer): { width: number; height: number } | undefined {
  if (data.length >= 24 && data.readUInt32BE(0) === 0x89504e47) {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 9 < data.length) {
    if (data.readUInt8(offset) !== 0xff) return undefined;
    const marker = data.readUInt8(offset + 1);
    const length = data.readUInt16BE(offset + 2);
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isFrame) {
      return { height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return undefined;
}
