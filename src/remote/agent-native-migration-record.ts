import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { compareAgentVersion } from "./package-version.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const phaseSchema = z.enum([
  "preserved",
  "legacy_stopping",
  "legacy_stopped",
  "trial_starting",
  "trial_ready",
  "committing",
  "committed",
  "trial_stopping",
  "trial_stopped",
  "legacy_restoring",
  "rolled_back",
  "recovery_required",
]);
export type MigrationPhase = z.infer<typeof phaseSchema>;
const transitions: Record<MigrationPhase, readonly MigrationPhase[]> = {
  preserved: ["legacy_stopping", "recovery_required"],
  legacy_stopping: ["legacy_stopped", "recovery_required"],
  legacy_stopped: ["trial_starting", "recovery_required"],
  trial_starting: ["trial_ready", "trial_stopping", "recovery_required"],
  trial_ready: ["committing", "trial_stopping", "recovery_required"],
  committing: ["committed", "recovery_required"],
  committed: [],
  trial_stopping: ["trial_stopped", "recovery_required"],
  trial_stopped: ["legacy_restoring", "recovery_required"],
  legacy_restoring: ["rolled_back", "recovery_required"],
  rolled_back: [],
  recovery_required: [],
};
const inputSchema = z.strictObject({
  deviceId: z.string().min(1).max(256),
  baseline: z.strictObject({
    kind: z.literal("staged"),
    version: z
      .string()
      .max(128)
      .refine((value) => compareAgentVersion(value, value) === "same_as_server"),
    sha256: digest,
    sourceSha: z.string().regex(/^[a-f0-9]{40}$/u),
  }),
  legacy: z.strictObject({
    platform: z.enum(["systemd-user", "windows-task"]),
    definition: z.string().min(1).max(1_398_104),
    definitionSha256: digest,
    backupSha256: digest.optional(),
    reconstructedFallback: z
      .strictObject({ definition: z.string().min(1).max(87384), definitionSha256: digest })
      .optional(),
    enabled: z.boolean(),
  }),
});
const stateSchema = inputSchema.extend({
  schema: z.literal(1),
  enrollmentFingerprint: digest,
  phase: phaseSchema,
  recoveryFrom: phaseSchema.nullable(),
});
type MigrationInput = z.infer<typeof inputSchema>;
type MigrationState = z.infer<typeof stateSchema>;

function validateDefinition(legacy: MigrationInput["legacy"]): void {
  const bytes = Buffer.from(legacy.definition, "base64");
  if (
    bytes.length < 1 ||
    bytes.length > 1024 * 1024 ||
    bytes.toString("base64") !== legacy.definition ||
    createHash("sha256").update(bytes).digest("hex") !== legacy.definitionSha256
  )
    throw new Error("Invalid preserved native service definition");
  if (legacy.reconstructedFallback) {
    const fallback = Buffer.from(legacy.reconstructedFallback.definition, "base64");
    if (
      !legacy.backupSha256 ||
      fallback.length < 1 ||
      fallback.length > 65536 ||
      fallback.toString("base64") !== legacy.reconstructedFallback.definition ||
      createHash("sha256").update(fallback).digest("hex") !==
        legacy.reconstructedFallback.definitionSha256
    )
      throw new Error("Invalid reconstructed fallback definition");
  }
}
function paths(configPath: string) {
  const config = resolve(configPath);
  const parent = dirname(config);
  assertPrivateSupervisorPaths([
    { path: parent, kind: "directory" },
    { path: config, kind: "file" },
  ]);
  const directory = join(parent, "migration");
  return { config, directory, file: join(directory, "recovery.db") };
}

function checkDatabase(directory: string, file: string, requireSettled = false): void {
  assertPrivateSupervisorPaths([
    { path: directory, kind: "directory" },
    { path: file, kind: "file" },
  ]);
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    const path = file + suffix;
    try {
      lstatSync(path);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
    if (requireSettled) throw new Error("Unsettled migration database requires inspection");
    assertPrivateSupervisorPaths([{ path, kind: "file" }]);
  }
}

function readState(db: DatabaseSync, config: string): MigrationState {
  const row = db
    .prepare("SELECT state FROM native_migration WHERE id = 1 AND length(state) <= 1500000")
    .get();
  if (typeof row?.state !== "string")
    throw new Error("Native migration recovery record missing or oversized");
  const state = stateSchema.parse(JSON.parse(row.state));
  validateDefinition(state.legacy);
  if (readSupervisorEnrollment(config, state.deviceId).fingerprint !== state.enrollmentFingerprint)
    throw new Error("Native migration enrollment identity changed");
  return state;
}

function recordHandle(db: DatabaseSync, config: string) {
  return {
    advance(phase: MigrationPhase) {
      const next = phaseSchema.parse(phase);
      db.exec("BEGIN IMMEDIATE");
      try {
        const current = readState(db, config);
        if (!transitions[current.phase].includes(next))
          throw new Error("Invalid native migration phase transition");
        db.prepare("UPDATE native_migration SET state = ? WHERE id = 1").run(
          JSON.stringify({
            ...current,
            phase: next,
            recoveryFrom: next === "recovery_required" ? current.phase : null,
          }),
        );
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    close() {
      db.close();
    },
  };
}

function assertPrecutoverRecord(
  current: MigrationState,
  expected: MigrationState,
  proposed: MigrationInput,
) {
  const expectedInput = inputSchema.parse({
    deviceId: current.deviceId,
    baseline: current.baseline,
    legacy: current.legacy,
  });
  if (
    current.phase !== "recovery_required" ||
    current.recoveryFrom !== "legacy_stopping" ||
    current.legacy.platform !== "windows-task" ||
    !current.legacy.enabled ||
    !current.legacy.reconstructedFallback ||
    !isDeepStrictEqual(current, expected) ||
    !isDeepStrictEqual(expectedInput, proposed)
  )
    throw new Error("Windows pre-cutover recovery record no longer matches");
}

/** The only supported retry is a one-time, owner-directed Windows retry
 * before any native cutover. The adapter must first reprove the stopped task,
 * exact original definition, enrolled identity, fallback and staged artifact.
 * Archive the complete previous state atomically; never delete the journal. */
export function resumeWindowsPrecutoverRecord(
  configPath: string,
  expected: MigrationState,
  input: MigrationInput,
) {
  const proposed = inputSchema.parse(input);
  validateDefinition(proposed.legacy);
  const { config, directory, file } = paths(configPath);
  // Reject unsettled sidecars instead of allowing SQLite to recover them.
  checkDatabase(directory, file, true);
  const db = new DatabaseSync(file);
  try {
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete")
      throw new Error("Unsupported migration database journal mode");
    db.exec("PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
    try {
      const current = readState(db, config);
      assertPrecutoverRecord(current, expected, proposed);
      // A singleton history table deliberately rejects a second retry even
      // if the phase and definition happen to return to the same values.
      db.exec(
        "CREATE TABLE windows_precutover_retry (id INTEGER PRIMARY KEY CHECK (id = 1), previous_state TEXT NOT NULL)",
      );
      db.prepare("INSERT INTO windows_precutover_retry (id, previous_state) VALUES (1, ?)").run(
        JSON.stringify(current),
      );
      db.prepare("UPDATE native_migration SET state = ? WHERE id = 1").run(
        JSON.stringify({
          ...current,
          phase: "preserved",
          recoveryFrom: null,
        }),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return recordHandle(db, config);
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Owner-directed continuation only after the prior pre-cutover retry reached
 * legacy_restoring with the stopped original task disabled or exactly restored. The native
 * adapter proves that XML and exclusive stopped state before invoking this
 * transaction. Both failure records remain immutable; a second continuation
 * is refused even if the native state returns to the same phase. */
export function resumeWindowsDisabledOriginalRecord(
  configPath: string,
  expected: MigrationState,
  input: MigrationInput,
  observation: string | { restoredDefinition: string },
  restartRepair = false,
) {
  const proposed = inputSchema.parse(input);
  validateDefinition(proposed.legacy);
  const observedDigest = typeof observation === "string" ? digest.parse(observation) : null;
  const { config, directory, file } = paths(configPath);
  checkDatabase(directory, file, true);
  const db = new DatabaseSync(file);
  try {
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete")
      throw new Error("Unsupported migration database journal mode");
    db.exec("PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
    try {
      const current = readState(db, config);
      const originalInput = inputSchema.parse({
        deviceId: current.deviceId,
        baseline: current.baseline,
        legacy: current.legacy,
      });
      if (
        current.phase !== "recovery_required" ||
        current.recoveryFrom !== "legacy_restoring" ||
        current.legacy.platform !== "windows-task" ||
        !current.legacy.enabled ||
        !current.legacy.reconstructedFallback ||
        observedDigest === current.legacy.definitionSha256 ||
        (typeof observation !== "string" &&
          observation.restoredDefinition !== current.legacy.definition) ||
        !isDeepStrictEqual(current, expected) ||
        !isDeepStrictEqual(originalInput, proposed)
      )
        throw new Error("Disabled-original recovery record no longer matches");
      const previous = db
        .prepare(
          "SELECT previous_state FROM windows_precutover_retry WHERE id = 1 AND length(previous_state) <= 1500000",
        )
        .get();
      if (typeof previous?.previous_state !== "string")
        throw new Error("Original Windows retry history unavailable");
      const early = stateSchema.parse(JSON.parse(previous.previous_state));
      // This transition is deliberately restricted to the recorded first
      // attempt and its exact unchanged enrollment/artifacts.
      assertPrecutoverRecord(
        early,
        {
          ...current,
          recoveryFrom: "legacy_stopping",
        },
        proposed,
      );
      if (restartRepair) {
        const prior = db
          .prepare(
            "SELECT previous_state, disabled_definition_sha256, restored_definition_sha256 FROM windows_disabled_original_recovery WHERE id = 1 AND length(previous_state) <= 1500000",
          )
          .get();
        if (
          !observedDigest ||
          prior?.disabled_definition_sha256 !== null ||
          prior.restored_definition_sha256 !== current.legacy.definitionSha256 ||
          typeof prior.previous_state !== "string" ||
          !isDeepStrictEqual(stateSchema.parse(JSON.parse(prior.previous_state)), current)
        )
          throw new Error("Restart policy repair requires matching restored-task history");
        db.exec(
          "CREATE TABLE windows_restart_policy_repair (id INTEGER PRIMARY KEY CHECK (id = 1), previous_state TEXT NOT NULL, disabled_definition_sha256 TEXT NOT NULL)",
        );
        db.prepare("INSERT INTO windows_restart_policy_repair VALUES (1, ?, ?)").run(
          JSON.stringify(current),
          observedDigest,
        );
      } else {
        db.exec(
          "CREATE TABLE windows_disabled_original_recovery (id INTEGER PRIMARY KEY CHECK (id = 1), previous_state TEXT NOT NULL, disabled_definition_sha256 TEXT, restored_definition_sha256 TEXT, CHECK ((disabled_definition_sha256 IS NULL) <> (restored_definition_sha256 IS NULL)))",
        );
        db.prepare("INSERT INTO windows_disabled_original_recovery VALUES (1, ?, ?, ?)").run(
          JSON.stringify(current),
          observedDigest,
          observedDigest === null ? current.legacy.definitionSha256 : null,
        );
      }
      db.prepare("UPDATE native_migration SET state = ? WHERE id = 1").run(
        JSON.stringify({ ...current, phase: "preserved", recoveryFrom: null }),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return recordHandle(db, config);
  } catch (error) {
    db.close();
    throw error;
  }
}

/** The exclusive directory is retained even after a failed write or terminal
 * outcome. Recovery must never overwrite or automatically reclaim it.
 * Only protected local service-definition bytes are stored, not enrollment keys.
 */
export function createNativeMigrationRecord(configPath: string, input: MigrationInput) {
  const proposed = inputSchema.parse(input);
  validateDefinition(proposed.legacy);
  const { config, directory, file } = paths(configPath);
  const enrollment = readSupervisorEnrollment(config, proposed.deviceId);
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST")
      throw new Error("Existing native migration record requires explicit recovery");
    throw error;
  }
  assertPrivateSupervisorPaths([{ path: directory, kind: "directory" }]);
  closeSync(openSync(file, "wx", 0o600));
  checkDatabase(directory, file);
  const db = new DatabaseSync(file);
  try {
    db.exec(
      "PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; CREATE TABLE native_migration (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL)",
    );
    const initial: MigrationState = {
      ...proposed,
      schema: 1,
      enrollmentFingerprint: enrollment.fingerprint,
      phase: "preserved",
      recoveryFrom: null,
    };
    db.prepare("INSERT INTO native_migration (id, state) VALUES (1, ?)").run(
      JSON.stringify(initial),
    );
    return recordHandle(db, config);
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Read-only diagnostics; this function never restarts a service or removes a lease. */
export function readNativeMigrationRecord(configPath: string): MigrationState {
  const { config, directory, file } = paths(configPath);
  checkDatabase(directory, file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return readState(db, config);
  } finally {
    db.close();
  }
}
