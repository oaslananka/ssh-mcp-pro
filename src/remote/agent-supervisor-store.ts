import { closeSync, mkdirSync, openSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { acquireSupervisorLease } from "./agent-supervisor-lease.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import { RuntimeUpdateJournal, type StagedReference } from "./agent-update-journal.js";
import { readStagedRuntime } from "./agent-update-stage.js";
import { verifyPublicReleaseAttestation } from "./agent-update-attestation.js";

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

/** Opens local metadata under exclusive ownership. The initial baseline must
 * already be staged and independently verified; legacy service migration is separate.
 * The caller must stop and observe all child exits before close().
 */
export async function openSupervisorStore(
  configPath: string,
  deviceId: string,
  baseline: StagedReference,
  verify: typeof verifyPublicReleaseAttestation = verifyPublicReleaseAttestation,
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
  const lease = acquireSupervisorLease(directory);
  let db: DatabaseSync | undefined;
  try {
    await verifyStagedReference(configPath, baseline, verify);
    const path = join(directory, "runtime.db");
    protectDatabase(path);
    db = new DatabaseSync(path);
    const journal = new RuntimeUpdateJournal(db, deviceId, baseline, enrollment.fingerprint);
    const connection = db;
    return {
      journal,
      enrollment,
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
