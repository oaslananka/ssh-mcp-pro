import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname } from "node:path";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

function assertRollbackHeader(path: string): void {
  const flags =
    process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(path, flags);
  try {
    const stat = fstatSync(fd);
    const entry = lstatSync(path);
    const header = Buffer.alloc(20);
    if (
      !stat.isFile() ||
      !entry.isFile() ||
      stat.nlink !== 1 ||
      stat.ino !== entry.ino ||
      stat.dev !== entry.dev ||
      readSync(fd, header, 0, header.length, 0) !== header.length ||
      header.subarray(0, 16).toString("ascii") !== "SQLite format 3\0" ||
      header[18] !== 1 ||
      header[19] !== 1
    )
      throw new Error("Inspection requires the default rollback journal mode");
  } finally {
    closeSync(fd);
  }
}

/** SQLite read-only open may create WAL/SHM files. Check the file header and
 * absence of sidecars before opening; do not repair, delete or initialize state. */
export function assertSettledSupervisorDatabase(path: string): void {
  assertPrivateSupervisorPaths([
    { path: dirname(path), kind: "directory" },
    { path, kind: "file" },
  ]);
  if (["-wal", "-shm", "-journal"].some((suffix) => exists(path + suffix)))
    throw new Error("Inspection requires a settled supervisor journal without sidecars");
  assertRollbackHeader(path);
}
