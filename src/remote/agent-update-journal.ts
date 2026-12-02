import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { compareAgentVersion } from "./package-version.js";

const versionSchema = z
  .string()
  .refine(
    (value) => compareAgentVersion(value, value) === "same_as_server",
    "Invalid runtime version",
  );
const legacySchema = z.strictObject({ kind: z.literal("legacy"), version: versionSchema });
const stagedSchema = z.strictObject({
  kind: z.literal("staged"),
  version: versionSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  sourceSha: z.string().regex(/^[a-f0-9]{40}$/u),
});
const runtimeSchema = z.discriminatedUnion("kind", [legacySchema, stagedSchema]);
const attemptSchema = z.strictObject({ id: z.uuid(), candidate: stagedSchema });
const reasonSchema = z.enum(["interrupted", "failed", "busy"]);
const stateSchema = z.strictObject({
  schema: z.literal(1),
  deviceId: z.string().min(1).max(256),
  enrollmentFingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  active: runtimeSchema,
  previous: runtimeSchema.nullable(),
  pending: attemptSchema.nullable(),
  failure: z.strictObject({ candidate: stagedSchema, reason: reasonSchema }).nullable(),
});

export type RuntimeReference = z.infer<typeof runtimeSchema>;
export type StagedReference = z.infer<typeof stagedSchema>;
type JournalState = z.infer<typeof stateSchema>;
type Attempt = z.infer<typeof attemptSchema>;
type FailureReason = z.infer<typeof reasonSchema>;

/** Validate existing selection metadata without initializing or modifying it. */
export function readRuntimeUpdateJournal(
  db: DatabaseSync,
  deviceId: string,
  enrollmentFingerprint?: string,
): JournalState {
  const row = db
    .prepare("SELECT state FROM runtime_update_state WHERE id = 1 AND length(state) <= 8192")
    .get();
  if (typeof row?.state !== "string") throw new Error("Update journal is missing or oversized");
  const state = stateSchema.parse(JSON.parse(row.state));
  if (state.deviceId !== deviceId) throw new Error("Update journal belongs to another device");
  if (state.enrollmentFingerprint !== enrollmentFingerprint)
    throw new Error("Update journal enrollment identity changed");
  return state;
}

function matchesCandidate(a: StagedReference, b: StagedReference): boolean {
  return a.version === b.version && a.sha256 === b.sha256 && a.sourceSha === b.sourceSha;
}

function pendingAttempt(state: JournalState, id: string): Attempt {
  if (state.pending?.id !== id)
    throw new Error("Update attempt does not match the pending transition");
  return state.pending;
}

/**
 * Transactional selection metadata only. The caller owns a SQLite connection in
 * a protected device-local directory. The future supervisor must authenticate
 * readiness, independently verify artifacts and control process lifetimes;
 * this journal neither launches processes nor authenticates a readiness message.
 */
export class RuntimeUpdateJournal {
  constructor(
    private readonly db: DatabaseSync,
    private readonly deviceId: string,
    baseline: RuntimeReference,
    private readonly enrollmentFingerprint?: string,
    existingOnly = false,
  ) {
    const initial = stateSchema.parse({
      schema: 1,
      deviceId,
      enrollmentFingerprint,
      active: baseline,
      previous: null,
      pending: null,
      failure: null,
    });
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;");
    if (!existingOnly) {
      db.exec(
        "CREATE TABLE IF NOT EXISTS runtime_update_state (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL)",
      );
      db.prepare("INSERT OR IGNORE INTO runtime_update_state (id, state) VALUES (1, ?)").run(
        JSON.stringify(initial),
      );
    }
    this.read();
  }

  read(): JournalState {
    return readRuntimeUpdateJournal(this.db, this.deviceId, this.enrollmentFingerprint);
  }

  private change(transform: (current: JournalState) => JournalState): JournalState {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const updated = stateSchema.parse(transform(this.read()));
      this.db
        .prepare("UPDATE runtime_update_state SET state = ? WHERE id = 1")
        .run(JSON.stringify(updated));
      this.db.exec("COMMIT");
      return updated;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  begin(candidate: StagedReference): Attempt {
    const target = stagedSchema.parse(candidate);
    const state = this.change((current) => {
      if (current.pending) throw new Error("An update transition is already pending");
      if (compareAgentVersion(current.active.version, target.version) !== "older_than_server")
        throw new Error("Update candidate must be a newer stable version");
      return { ...current, pending: { id: randomUUID(), candidate: target }, failure: null };
    });
    if (!state.pending) throw new Error("Update journal did not record the pending transition");
    return state.pending;
  }

  /** Call only after the supervisor has independently authenticated readiness. */
  confirm(id: string, confirmed: StagedReference): JournalState {
    const actual = stagedSchema.parse(confirmed);
    return this.change((current) => {
      const attempt = pendingAttempt(current, id);
      if (!matchesCandidate(attempt.candidate, actual))
        throw new Error("Confirmed runtime does not match the pending candidate");
      return {
        ...current,
        active: attempt.candidate,
        previous: current.active,
        pending: null,
        failure: null,
      };
    });
  }

  /** Abandon a trial, retaining the last confirmed selection. No process is restarted here. */
  abort(id: string, reason: FailureReason): JournalState {
    const failureReason = reasonSchema.parse(reason);
    return this.change((current) => {
      const attempt = pendingAttempt(current, id);
      return {
        ...current,
        pending: null,
        failure: { candidate: attempt.candidate, reason: failureReason },
      };
    });
  }
}
