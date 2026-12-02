import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";

export function readLeaseSnapshot(directory: string, filename = "supervisor.lock") {
  const marker = join(directory, filename);
  assertPrivateSupervisorPaths([
    { path: directory, kind: "directory" },
    { path: marker, kind: "file" },
  ]);
  const flags =
    constants.O_RDONLY |
    (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const fd = openSync(marker, flags);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > 8192)
      throw new Error("Invalid supervisor lease size or file type");
    const bytes = Buffer.alloc(info.size + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    const entry = lstatSync(marker);
    if (
      !entry.isFile() ||
      entry.nlink !== 1 ||
      entry.ino !== info.ino ||
      entry.dev !== info.dev ||
      entry.size !== info.size ||
      count !== info.size ||
      entry.mtimeMs !== info.mtimeMs ||
      entry.ctimeMs !== info.ctimeMs
    )
      throw new Error("Supervisor lease changed during read");
    assertPrivateSupervisorPaths([{ path: marker, kind: "file" }]);
    return { bytes: bytes.subarray(0, count), info };
  } finally {
    closeSync(fd);
  }
}

export function writeExclusive(path: string, bytes: string | Buffer): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function isExisting(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

export function syncLeaseDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function assertUnchangedLease(
  directory: string,
  original: ReturnType<typeof readLeaseSnapshot>,
  filename = "supervisor.lock",
): void {
  const checked = readLeaseSnapshot(directory, filename);
  if (
    checked.info.dev !== original.info.dev ||
    checked.info.ino !== original.info.ino ||
    checked.info.ctimeMs !== original.info.ctimeMs ||
    !checked.bytes.equals(original.bytes)
  )
    throw new Error("Supervisor lease changed during recovery");
}
