import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertSettledSupervisorDatabase } from "./agent-supervisor-database.js";
import { automaticUpdateEnabled } from "./agent-auto-update-preference.js";
import { readNativeMigrationRecord } from "./agent-native-migration-record.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import { readSupervisorLeaseRecord } from "./agent-supervisor-lease.js";
import { readRuntimeUpdateJournal } from "./agent-update-journal.js";

function present(path: string, kind: "file" | "directory"): boolean {
  try {
    lstatSync(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
  assertPrivateSupervisorPaths([{ path, kind }]);
  return true;
}

function readLeaseDetails(
  directory: string,
  enrollment: ReturnType<typeof readSupervisorEnrollment>,
) {
  const record = readSupervisorLeaseRecord(directory, enrollment);
  if (!("binding" in record))
    return { leaseBinding: "legacy_unbound" as const, recoveryLeaseId: null };
  const native = record.binding.native;
  return {
    leaseBinding: "native_bound" as const,
    recoveryLeaseId:
      (native.kind === "systemd" &&
        native.scope === "user" &&
        native.unit === "ssh-mcp-pro-agent.service") ||
      (native.kind === "windows-job" && native.session && native.logonProof)
        ? record.id
        : null,
  };
}

function readJournal(config: string, enrollment: ReturnType<typeof readSupervisorEnrollment>) {
  const updates = join(dirname(config), "updates");
  const directory = join(updates, "supervisor");
  if (!present(updates, "directory") || !present(directory, "directory"))
    return {
      state: null,
      lease: "not_present" as const,
      leaseBinding: null,
      recoveryLeaseId: null,
    };
  const path = join(directory, "runtime.db");
  if (!present(path, "file"))
    throw new Error("Incomplete supervisor journal; inspect local recovery state");
  assertSettledSupervisorDatabase(path);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;");
    const state = readRuntimeUpdateJournal(db, enrollment.deviceId, enrollment.fingerprint);
    const lease = present(join(directory, "supervisor.lock"), "file")
      ? ("present_unverified" as const)
      : ("not_present" as const);
    const details =
      lease === "not_present"
        ? { leaseBinding: null, recoveryLeaseId: null }
        : readLeaseDetails(directory, enrollment);
    return { state, lease, ...details };
  } finally {
    db.close();
  }
}

function readMigration(config: string) {
  if (!present(join(dirname(config), "migration"), "directory")) return null;
  assertSettledSupervisorDatabase(join(dirname(config), "migration", "recovery.db"));
  const record = readNativeMigrationRecord(config);
  return {
    phase: record.phase,
    platform: record.legacy.platform,
    recoveryFrom: record.recoveryFrom,
  };
}

function nextAction(
  migration: ReturnType<typeof readMigration>,
  journal: ReturnType<typeof readJournal>,
) {
  if (migration?.phase === "rolled_back" || migration?.phase === "recovery_required")
    return "recovery_required";
  if (migration && migration.phase !== "committed") return "inspect_migration";
  if (journal.state?.pending)
    return journal.lease === "not_present" ? "recovery_required" : "wait_or_inspect";
  if (journal.lease === "present_unverified") return "wait_or_inspect";
  if (journal.state?.failure) return "inspect_failure";
  return "check";
}

function selectedRuntimeStatus(
  state: ReturnType<typeof readJournal>["state"],
  recoveryLeaseId: string | null,
) {
  return {
    selectedVersion: state?.active.version ?? null,
    previousVersion: state?.previous?.version ?? null,
    pendingVersion: state?.pending?.candidate.version ?? null,
    lastFailure: state?.failure
      ? { version: state.failure.candidate.version, reason: state.failure.reason }
      : null,
    recoveryLeaseId: state?.active.kind === "staged" ? recoveryLeaseId : null,
  };
}

/** Local diagnostics only. Neither a lease nor a recorded selection proves live
 * process ownership, signed readiness, or the currently installed version. */
export function readAgentUpdateStatus(configPath: string, cliVersion: string) {
  const config = resolve(configPath);
  assertPrivateSupervisorPaths([
    { path: dirname(config), kind: "directory" },
    { path: config, kind: "file" },
  ]);
  const enrollment = readSupervisorEnrollment(config);
  const migration = readMigration(config);
  const journal = readJournal(config, enrollment);
  const automaticUpdates = automaticUpdateEnabled(config);
  // A trial's journal may survive a native rollback or unfinished migration.
  // Do not present that selection as the owner-selected agent.
  const state = !migration || migration.phase === "committed" ? journal.state : null;
  if (readSupervisorEnrollment(config, enrollment.deviceId).fingerprint !== enrollment.fingerprint)
    throw new Error("Supervisor enrollment identity changed");
  return {
    deviceId: enrollment.deviceId,
    cliVersion,
    automaticUpdates,
    channel: "stable",
    journal: journal.state ? "recorded" : "not_initialized",
    ...selectedRuntimeStatus(state, journal.recoveryLeaseId),
    lease: journal.lease,
    leaseBinding: journal.leaseBinding,
    migration,
    connection: "not_verified",
    nextAction: nextAction(migration, journal),
  };
}
