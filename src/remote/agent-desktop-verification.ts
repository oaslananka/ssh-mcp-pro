import type { DesktopSystem } from "./agent-desktop-system-types.js";

/**
 * Verification, idempotency, and system-action helpers for desktop input actions so
 * a failed post-action screenshot never hides an already-performed mouse/keyboard event.
 */

function deniedInput(message: string): Error {
  return Object.assign(new Error(message), { code: "POLICY_DENIED" as const });
}

export async function runClipboardAction(
  system: DesktopSystem,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (args.action === "read") {
    const text = (await system.readClipboard()).slice(0, 100_000);
    return { performed: "clipboard_read", detail: { characters: [...text].length }, text };
  }
  if (args.action !== "write") throw deniedInput("action must be read or write");
  const text = args.text;
  if (typeof text !== "string" || text.length > 100_000) {
    throw deniedInput("text must be a string of at most 100000 characters");
  }
  await system.writeClipboard(text);
  return { performed: "clipboard_write", detail: { characters: [...text].length } };
}

export async function runLaunchAction(
  system: DesktopSystem,
  args: Record<string, unknown>,
): Promise<{ target: string; args: number }> {
  const target = args.target;
  if (typeof target !== "string" || target.length === 0 || target.length > 1024) {
    throw deniedInput("target must contain 1 to 1024 characters");
  }
  const list = args.args ?? [];
  if (
    !Array.isArray(list) ||
    list.length > 32 ||
    !list.every((item) => typeof item === "string" && item.length <= 1024)
  ) {
    throw deniedInput("args must be at most 32 strings of up to 1024 characters");
  }
  await system.launch(target, list as string[]);
  return { target, args: list.length };
}

export interface InputVerificationFailure {
  performed: string;
  action_performed: true;
  verification: "failed";
  retry_action: false;
  verification_error: { code: string; message: string };
  next_step: string;
  detail: Record<string, unknown>;
}

export interface InputVerificationSuccess {
  performed: string;
  action_performed: true;
  verification: "verified";
  retry_action: false;
  detail: Record<string, unknown>;
  [key: string]: unknown;
}

export class DesktopIdempotencyStore {
  private readonly entries = new Map<
    string,
    { expiresAt: number; result: Record<string, unknown> }
  >();

  get(key: string): Record<string, unknown> | undefined {
    const now = Date.now();
    for (const [entryKey, entry] of this.entries.entries()) {
      if (entry.expiresAt <= now) this.entries.delete(entryKey);
    }
    return this.entries.get(key)?.result;
  }

  remember(key: string, result: Record<string, unknown>, ttlMs = 300_000): void {
    const withoutImage = { ...result };
    delete withoutImage.image;
    this.entries.set(key, { expiresAt: Date.now() + ttlMs, result: withoutImage });
    while (this.entries.size > 256) {
      const oldest = this.entries.keys().next().value;
      if (!oldest) break;
      this.entries.delete(oldest);
    }
  }
}

export function buildVerifiedInputResult(
  performed: string,
  detail: Record<string, unknown>,
  shot: Record<string, unknown>,
): InputVerificationSuccess {
  return {
    performed,
    action_performed: true,
    verification: "verified",
    retry_action: false,
    detail,
    ...shot,
  };
}

export function buildFailedVerificationResult(
  performed: string,
  detail: Record<string, unknown>,
  error: unknown,
): InputVerificationFailure {
  const code =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "INTERNAL_ERROR";
  const message = error instanceof Error ? error.message : String(error);
  return {
    performed,
    action_performed: true,
    verification: "failed",
    retry_action: false,
    verification_error: { code, message },
    next_step:
      "The input action already ran; do not repeat it. Call desktop_screenshot to inspect the current screen.",
    detail,
  };
}
