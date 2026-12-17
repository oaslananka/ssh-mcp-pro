import os from "node:os";
import type { ExecResult } from "./agent-command-runner.js";

function isSafeIdentifierChar(code: number): boolean {
  const isDigit = code >= 0x30 && code <= 0x39;
  const isUpper = code >= 0x41 && code <= 0x5a;
  const isLower = code >= 0x61 && code <= 0x7a;
  const isPunct = code === 0x5f || code === 0x2e || code === 0x40 || code === 0x3a || code === 0x2d;
  return isDigit || isUpper || isLower || isPunct;
}

export type OutputChunkHandler = (stream: "stdout" | "stderr", chunk: Buffer) => void;

export function scalarActionArgument(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  throw Object.assign(new Error("Action arguments must be scalar values"), {
    code: "POLICY_DENIED" as const,
  });
}

export function requireByteCount(
  value: unknown,
  label: string,
  minimum: number,
  maximum: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw Object.assign(
      new Error(`${label} must be an integer between ${minimum} and ${maximum}`),
      { code: "POLICY_DENIED" as const },
    );
  }
  return value;
}

export function platformShell(command: string): {
  command: "powershell.exe" | "/bin/sh";
  args: string[];
} {
  if (process.platform === "win32") {
    return {
      command: "powershell.exe",
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
    };
  }
  return { command: "/bin/sh", args: ["-lc", command] };
}

export function powerShell(
  command: string,
  args: string[] = [],
): { command: "powershell.exe"; args: string[] } {
  return {
    command: "powershell.exe",
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command, ...args],
  };
}

export function posixSingleQuote(value: string): string {
  const escaped = value.replaceAll("'", String.raw`'\''`);
  return `'${escaped}'`;
}

export function assertSafeIdentifier(value: string, label: string): void {
  let valid = value.length >= 1 && value.length <= 128;
  for (let i = 0; valid && i < value.length; i += 1) {
    valid = isSafeIdentifierChar(value.charCodeAt(i));
  }
  if (!valid) {
    throw Object.assign(new Error(`${label} contains unsupported characters`), {
      code: "POLICY_DENIED" as const,
    });
  }
}

export function isLogFileTarget(target: string): boolean {
  return target.includes("/") || target.includes("\\") || /^[A-Za-z]:[\\/]/u.test(target);
}

export function managedResult(value: unknown): ExecResult {
  return { exitCode: 0, stdout: JSON.stringify(value), stderr: "", truncated: false };
}

export function defaultHostMetadata() {
  return {
    hostname: os.hostname(),
    os: os.type(),
    arch: os.arch(),
    platform: process.platform,
  };
}
