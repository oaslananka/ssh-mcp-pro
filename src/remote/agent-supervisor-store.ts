import { closeSync, mkdirSync, openSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { acquireSupervisorLease, type NativeLeaseIdentity } from "./agent-supervisor-lease.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import { RuntimeUpdateJournal, type StagedReference } from "./agent-update-journal.js";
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
) {
  const updates = join(dirname(configPath), "updates");
  assertPrivateSupervisorPaths([
    { path: dirname(configPath), kind: "directory" },
    { path: configPath, kind: "file" },
    { path: updates, kind: "directory" },
  ]);
  const enrollment = readSupervisorEnrollment(configPath, deviceId);
  const directory = join(updates, "supervisor");
  ensureDirectory(directory);
  const lease = acquireBoundLease(directory, enrollment, nativeIdentity);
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
    lease.release();
    throw error;
  }
}
