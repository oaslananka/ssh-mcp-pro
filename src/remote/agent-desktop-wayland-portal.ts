import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream, lstatSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { desktopUnavailable } from "./agent-desktop.js";
import { findTrustedExecutable, runHelper } from "./agent-desktop-process.js";
import type { Rect } from "./agent-desktop-geometry.js";

/** Error thrown when the desktop user explicitly cancelled or denied portal consent. */
export class PortalUserDeniedError extends Error {
  readonly code = "POLICY_DENIED" as const;
  readonly userDenied = true;
}

export function isPortalUserDenied(error: unknown): error is PortalUserDeniedError {
  return (
    error instanceof PortalUserDeniedError ||
    (typeof error === "object" &&
      error !== null &&
      "userDenied" in error &&
      error.userDenied === true)
  );
}

/** Check whether a requested capture rect matches the full raw image bounds. */
export function isFullImageRect(
  source: Rect,
  actual: { width: number; height: number } | undefined,
): boolean {
  if (!actual) return false;
  return (
    source.x === 0 &&
    source.y === 0 &&
    source.width === actual.width &&
    source.height === actual.height
  );
}

/**
 * Parse a `gdbus` / `org.freedesktop.portal.Request.Response` line for
 * Screenshot portal result code and URI.
 * Response codes per XDG Desktop Portal spec: 0 = success, 1 = cancelled, 2 = other/denied.
 */
export function parsePortalScreenshotResponse(
  output: string,
): { responseCode: number; uri?: string } | undefined {
  const codeMatch = /\(uint32\s+(\d+),/u.exec(output);
  if (!codeMatch) return undefined;
  const responseCode = Number(codeMatch[1]);
  const uriMatch = /'uri':\s*<'(file:\/\/[^']+)'>/u.exec(output);
  return { responseCode, ...(uriMatch?.[1] ? { uri: uriMatch[1] } : {}) };
}

function readBoundedPortalImage(uri: string, maxBytes = 25 * 1024 * 1024): Promise<Buffer> {
  const filePath = path.resolve(fileURLToPath(uri));
  const stat = lstatSync(filePath);
  if (!stat.isFile() || stat.size > maxBytes) {
    throw desktopUnavailable("Portal screenshot file is invalid or exceeds size limit.");
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    stream.once("error", () =>
      reject(desktopUnavailable("Could not read portal screenshot file.")),
    );
    stream.once("end", () => resolve(Buffer.concat(chunks)));
  });
}

function buildPortalOptionsArg(token: string): string {
  return "{'handle_token': <'" + token + "'>, 'interactive': <false>}";
}

async function invokePortalScreenshot(
  gdbus: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string> {
  const token = "sshmcp_" + randomBytes(8).toString("hex");
  try {
    const out = await runHelper(
      gdbus,
      [
        "call",
        "--session",
        "--dest",
        "org.freedesktop.portal.Desktop",
        "--object-path",
        "/org/freedesktop/portal/desktop",
        "--method",
        "org.freedesktop.portal.Screenshot.Screenshot",
        "",
        buildPortalOptionsArg(token),
      ],
      { env, timeoutMs },
    );
    return out.toString("utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (/AccessDenied|Cancelled|NotAllowed/iu.test(detail)) {
      throw new PortalUserDeniedError(
        "Desktop screenshot was denied or cancelled by the user in XDG Desktop Portal.",
      );
    }
    throw desktopUnavailable(`XDG Desktop Portal Screenshot call failed: ${detail}`);
  }
}

/**
 * Capture the screen on GNOME / freedesktop Wayland through the standard
 * org.freedesktop.portal.Screenshot D-Bus portal with normal user consent.
 * Never alters permanent portal permission tables or writes empty app-id rules.
 */
export async function captureViaXdgPortal(
  env: NodeJS.ProcessEnv,
  timeoutMs = 25_000,
): Promise<Buffer> {
  if (!env.DBUS_SESSION_BUS_ADDRESS && !env.XDG_RUNTIME_DIR) {
    throw desktopUnavailable(
      "XDG Desktop Portal requires an active user D-Bus session (headless or locked session detected).",
    );
  }
  const gdbus = findTrustedExecutable("gdbus");
  if (!gdbus) {
    throw desktopUnavailable("gdbus is not installed; cannot query XDG Desktop Portal Screenshot.");
  }
  const callOutput = await invokePortalScreenshot(gdbus, env, timeoutMs);
  const parsed = parsePortalScreenshotResponse(callOutput);
  if (parsed?.responseCode === 1 || parsed?.responseCode === 2) {
    throw new PortalUserDeniedError(
      parsed.responseCode === 1
        ? "Desktop screenshot was cancelled by the user in XDG Desktop Portal."
        : "Desktop screenshot was denied by XDG Desktop Portal.",
    );
  }
  if (parsed?.responseCode === 0 && parsed.uri) {
    return readBoundedPortalImage(parsed.uri);
  }
  throw desktopUnavailable(
    "XDG Desktop Portal returned a request handle without an inline screenshot URI; use a portal-capable capture helper or approve interactive portal capture.",
  );
}

export function buildFfmpegCropArgs(
  source: Rect,
  size: { width: number; height: number },
  format: "png" | "jpeg",
  quality: number,
): string[] {
  const q = String(Math.round(31 - ((quality - 30) / 65) * 29));
  return [
    "-loglevel",
    "error",
    "-f",
    "image2pipe",
    "-vcodec",
    "png",
    "-i",
    "-",
    "-vf",
    `crop=${source.width}:${source.height}:${source.x}:${source.y},scale=${size.width}:${size.height}`,
    "-frames:v",
    "1",
    "-f",
    "image2pipe",
    "-vcodec",
    format === "png" ? "png" : "mjpeg",
    "-q:v",
    q,
    "-",
  ];
}

export function runHelperWithInput(
  file: string,
  args: string[],
  input: Buffer,
  env: NodeJS.ProcessEnv,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill();
    }, 20_000);
    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.once("error", () => {
      reject(desktopUnavailable("Image conversion failed"));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(desktopUnavailable("Image conversion failed"));
    });
    child.stdin.end(input);
  });
}
