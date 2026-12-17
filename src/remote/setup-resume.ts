import { randomToken } from "./crypto.js";

export type SetupTaskKind = "browser" | "device" | "check";
export type SetupInitiatorKind = "chatgpt" | "claude" | "extension" | "web";

export interface SetupResumePayload {
  task: SetupTaskKind;
  initiator: SetupInitiatorKind;
  returnStep?: string | undefined;
}

interface StoredResumeEntry {
  userId: string;
  payload: SetupResumePayload;
  expiresAt: number;
}

export type SetupResumeConsumeResult =
  | { ok: true; payload: SetupResumePayload }
  | { ok: false; reason: "not_found_or_used" | "expired" | "account_mismatch" };

const DEFAULT_TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 500;

/**
 * Short-lived, single-use, account-bound setup resume state.
 * Never places session tokens or credentials in URLs.
 */
export class SetupResumeStore {
  private readonly entries = new Map<string, StoredResumeEntry>();

  constructor(private readonly ttlMs = DEFAULT_TTL_MS) {}

  create(
    userId: string,
    payload: SetupResumePayload,
    now = Date.now(),
  ): { resumeId: string; expiresAt: string } {
    this.prune(now);
    if (this.entries.size >= MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest) this.entries.delete(oldest);
    }
    const resumeId = "res_" + randomToken(18);
    const expiresAt = now + this.ttlMs;
    this.entries.set(resumeId, {
      userId,
      payload: {
        task: payload.task,
        initiator: payload.initiator,
        ...(payload.returnStep ? { returnStep: payload.returnStep.slice(0, 64) } : {}),
      },
      expiresAt,
    });
    return { resumeId, expiresAt: new Date(expiresAt).toISOString() };
  }

  consume(resumeId: string, currentUserId: string, now = Date.now()): SetupResumeConsumeResult {
    const entry = this.entries.get(resumeId);
    if (!entry) return { ok: false, reason: "not_found_or_used" };
    if (entry.expiresAt <= now) {
      this.entries.delete(resumeId);
      return { ok: false, reason: "expired" };
    }
    if (entry.userId !== currentUserId) {
      // Do not consume another user's pending resume; stop safely on account mismatch.
      return { ok: false, reason: "account_mismatch" };
    }
    this.entries.delete(resumeId);
    return { ok: true, payload: entry.payload };
  }

  private prune(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
  }
}

export function parseSetupResumeRequest(body: Record<string, unknown>): SetupResumePayload | null {
  const task = body.task;
  const initiator = body.initiator ?? "web";
  if (task !== "browser" && task !== "device" && task !== "check") return null;
  if (
    initiator !== "chatgpt" &&
    initiator !== "claude" &&
    initiator !== "extension" &&
    initiator !== "web"
  ) {
    return null;
  }
  const returnStep =
    typeof body.returnStep === "string" && /^[a-z0-9_-]{1,64}$/iu.test(body.returnStep)
      ? body.returnStep
      : undefined;
  return { task, initiator, returnStep };
}
