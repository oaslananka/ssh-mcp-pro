import { closeSync, mkdirSync, openSync, lstatSync, readSync, fstatSync, constants } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import {
  acquireSupervisorLease,
  readSupervisorLeaseRecord,
  recoverSystemdSupervisorLease,
  type NativeLeaseIdentity,
  type SupervisorLease,
} from "./agent-supervisor-lease.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import {
  RuntimeUpdateJournal,
  readRuntimeUpdateJournal,
  type StagedReference,
} from "./agent-update-journal.js";
import { readNativeMigrationRecord } from "./agent-native-migration-record.js";
import { readStagedRuntime } from "./agent-update-stage.js";
import {
  captureVerifiedReleaseAttestation,
  verifyPublicReleaseAttestation,
  type ReleaseAttestationEvidence,
} from "./agent-update-attestation.js";
import {
  SupervisorAttestationCache,
  type SupervisorVerification,
} from "./agent-supervisor-attestation-cache.js";

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function ensureDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  assertPrivateSupervisorPaths([{ path, kind: "directory" }]);
}

function protectDatabase(path: string): void {
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  const files: { path: string; kind: "file" }[] = [{ path, kind: "file" }];
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    try {
      lstatSync(path + suffix);
    } catch (error) {
      if (missing(error)) continue;
      throw error;
    }
    files.push({ path: path + suffix, kind: "file" });
  }
  assertPrivateSupervisorPaths(files);
}

export async function verifyStagedReference(
  configPath: string,
  reference: StagedReference,
  verify: typeof verifyPublicReleaseAttestation = verifyPublicReleaseAttestation,
) {
  const staged = await readStagedRuntime(configPath, reference.version, verify, true);
  if (staged.sha256 !== reference.sha256 || staged.sourceSha !== reference.sourceSha)
    throw new Error("Staged runtime identity does not match the selected reference");
  assertPrivateSupervisorPaths([
    { path: dirname(staged.runtimePath), kind: "directory" },
    { path: staged.runtimePath, kind: "file" },
  ]);
  return staged;
}

function hasDatabase(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

function acquireBoundLease(
  directory: string,
  enrollment: ReturnType<typeof readSupervisorEnrollment>,
  nativeIdentity?: NativeLeaseIdentity,
) {
  return acquireSupervisorLease(
    directory,
    nativeIdentity
      ? {
          deviceId: enrollment.deviceId,
          enrollmentFingerprint: enrollment.fingerprint,
          native: nativeIdentity,
        }
      : undefined,
  );
}

export interface SystemdRecovery {
  expectedId: string;
  proveOwnership(previous: NativeLeaseIdentity): NativeLeaseIdentity;
}

function assertRollbackHeader(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    const entry = lstatSync(path);
    const header = Buffer.alloc(20);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.ino !== entry.ino ||
      stat.dev !== entry.dev ||
      readSync(fd, header, 0, header.length, 0) !== header.length ||
      header.subarray(0, 16).toString("ascii") !== "SQLite format 3\0" ||
      header[18] !== 1 ||
      header[19] !== 1
    )
      throw new Error("Recovery requires the default rollback journal mode");
  } finally {
    closeSync(fd);
  }
}

function assertRecoveryDatabase(path: string): void {
  if (!hasDatabase(path)) throw new Error("Recovery requires an existing supervisor journal");
  assertPrivateSupervisorPaths([{ path, kind: "file" }]);
  if (hasDatabase(path + "-wal") || hasDatabase(path + "-shm") || hasDatabase(path + "-journal"))
    throw new Error("Recovery requires a settled supervisor journal without sidecars");
  assertRollbackHeader(path);
}

function assertRecoveryMigration(configPath: string): void {
  if (hasDatabase(join(dirname(configPath), "migration"))) {
    assertRecoveryDatabase(join(dirname(configPath), "migration", "recovery.db"));
    const migration = readNativeMigrationRecord(configPath);
    if (migration.phase !== "committed" || migration.legacy.platform !== "systemd-user")
      throw new Error("Recovery requires a committed native Linux migration");
  }
}

function readOnlyVerifier(
  db: DatabaseSync,
  verification: SupervisorVerification,
): typeof verifyPublicReleaseAttestation {
  if (typeof verification === "function") return verification;
  if (verification.mode === "offline") {
    const cache = new SupervisorAttestationCache(db, verification);
    return (filename, sha256, sourceSha) => cache.verify(filename, sha256, sourceSha);
  }
  return (filename, sha256, sourceSha) =>
    verifyPublicReleaseAttestation(
      filename,
      sha256,
      sourceSha,
      verification.fetcher,
      verification.command,
    );
}

async function acquireRecoveryLease(
  configPath: string,
  directory: string,
  enrollment: ReturnType<typeof readSupervisorEnrollment>,
  verification: SupervisorVerification,
  nativeIdentity: NativeLeaseIdentity | undefined,
  recovery: SystemdRecovery,
) {
  if (process.platform !== "linux") throw new Error("Native systemd recovery requires Linux");
  const original = readSupervisorLeaseRecord(directory, enrollment);
  if (original.id !== recovery.expectedId)
    throw new Error("Recovery lease confirmation does not match");
  if (!("binding" in original) || original.binding.native.kind !== "systemd")
    throw new Error("Native recovery requires a bound systemd lease");
  const oldNative = original.binding.native;
  const prove = (previous: NativeLeaseIdentity) => {
    const current = recovery.proveOwnership(previous);
    if (!isDeepStrictEqual(current, nativeIdentity))
      throw new Error("Native recovery ownership changed");
    return current;
  };
  prove(oldNative);
  assertRecoveryMigration(configPath);
  const path = join(directory, "runtime.db");
  assertRecoveryDatabase(path);
  const originalFile = lstatSync(path);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;");
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete")
      throw new Error("Recovery requires the default rollback journal mode");
    const read = () => readRuntimeUpdateJournal(db, enrollment.deviceId, enrollment.fingerprint);
    const state = read();
    if (state.active.kind !== "staged")
      throw new Error("Recovery requires a verified staged runtime");
    await verifyStagedReference(configPath, state.active, readOnlyVerifier(db, verification));
    return recoverSystemdSupervisorLease(directory, enrollment, recovery.expectedId, (previous) => {
      const current = prove(previous);
      assertRecoveryDatabase(path);
      assertRecoveryMigration(configPath);
      const file = lstatSync(path);
      if (
        file.dev !== originalFile.dev ||
        file.ino !== originalFile.ino ||
        file.mtimeMs !== originalFile.mtimeMs ||
        file.ctimeMs !== originalFile.ctimeMs ||
        !isDeepStrictEqual(state, read())
      )
        throw new Error("Supervisor journal changed during recovery");
      if (
        readSupervisorEnrollment(configPath, enrollment.deviceId).fingerprint !==
        enrollment.fingerprint
      )
        throw new Error("Supervisor enrollment identity changed");
      return current;
    });
  } finally {
    db.close();
  }
}

async function openLease(
  configPath: string,
  directory: string,
  enrollment: ReturnType<typeof readSupervisorEnrollment>,
  verification: SupervisorVerification,
  nativeIdentity?: NativeLeaseIdentity,
  recovery?: SystemdRecovery,
) {
  if (recovery) {
    assertPrivateSupervisorPaths([{ path: directory, kind: "directory" }]);
    return acquireRecoveryLease(
      configPath,
      directory,
      enrollment,
      verification,
      nativeIdentity,
      recovery,
    );
  }
  ensureDirectory(directory);
  return acquireBoundLease(directory, enrollment, nativeIdentity);
}

function releaseFailedStore(lease: SupervisorLease, recovery?: SystemdRecovery): void {
  if (!recovery) lease.release();
}

/** Opens local metadata under exclusive ownership. A new journal requires online
 * verification; offline recovery may only reopen an existing selected runtime.
 * The caller must stop and observe all child exits before close().
 */
export async function openSupervisorStore(
  configPath: string,
  deviceId: string,
  baseline: StagedReference,
  verification: SupervisorVerification = { mode: "online" },
  nativeIdentity?: NativeLeaseIdentity,
  recovery?: SystemdRecovery,
) {
  const updates = join(dirname(configPath), "updates");
  assertPrivateSupervisorPaths([
    { path: dirname(configPath), kind: "directory" },
    { path: configPath, kind: "file" },
    { path: updates, kind: "directory" },
  ]);
  const enrollment = readSupervisorEnrollment(configPath, deviceId);
  const directory = join(updates, "supervisor");
  const lease = await openLease(
    configPath,
    directory,
    enrollment,
    verification,
    nativeIdentity,
    recovery,
  );
  let db: DatabaseSync | undefined;
  try {
    const path = join(directory, "runtime.db");
    const existing = hasDatabase(path);
    const offline = typeof verification !== "function" && verification.mode === "offline";
    if (!existing && offline)
      throw new Error("Offline recovery requires an existing supervisor journal");
    let initialEvidence: ReleaseAttestationEvidence | undefined;
    if (!existing) {
      const verifyInitial =
        typeof verification === "function"
          ? verification
          : async (filename: string, sha256: string, sourceSha: string) => {
              initialEvidence = await captureVerifiedReleaseAttestation(
                filename,
                sha256,
                sourceSha,
                verification.fetcher,
                verification.command,
              );
            };
      await verifyStagedReference(configPath, baseline, verifyInitial);
    }
    protectDatabase(path);
    db = new DatabaseSync(path);
    const journal = new RuntimeUpdateJournal(
      db,
      deviceId,
      baseline,
      enrollment.fingerprint,
      existing,
    );
    const cache =
      typeof verification === "function"
        ? undefined
        : new SupervisorAttestationCache(db, verification);
    if (initialEvidence) cache?.remember(initialEvidence);
    const verify =
      typeof verification === "function"
        ? verification
        : async (filename: string, sha256: string, sourceSha: string) => {
            if (!cache) throw new Error("Supervisor attestation cache unavailable");
            await cache.verify(filename, sha256, sourceSha);
          };
    if (existing) {
      const active = journal.read().active;
      if (active.kind !== "staged")
        throw new Error("Legacy runtime requires explicit native migration");
      await verifyStagedReference(configPath, active, verify);
    }
    const connection = db;
    return {
      journal,
      enrollment,
      offline,
      verify,
      assertOwned: lease.assertOwned,
      close() {
        connection.close();
        lease.release();
      },
    };
  } catch (error) {
    db?.close();
    releaseFailedStore(lease, recovery);
    throw error;
  }
}
