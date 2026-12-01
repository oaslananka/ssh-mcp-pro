import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";

const nativeIdentitySchema = z.discriminatedUnion("kind", [
  z
    .strictObject({
      kind: z.literal("systemd"),
      scope: z.enum(["user", "system"]),
      unit: z
        .string()
        .max(256)
        .regex(/^[a-zA-Z0-9_.@-]+\.service$/u),
      group: z
        .string()
        .max(4096)
        .regex(/^\/(?:[a-zA-Z0-9_.@-]+\/)*[a-zA-Z0-9_.@-]+$/u),
      invocation: z.string().regex(/^[a-f0-9]{32}$/u),
    })
    .refine(
      ({ group, unit }) =>
        group.endsWith("/" + unit) &&
        !group.split("/").some((part) => part === "." || part === ".."),
      "Invalid native cgroup identity",
    ),
  z.strictObject({
    kind: z.literal("windows-job"),
    jobName: z.string().regex(/^Local\\ssh-mcp-pro-[a-f0-9]{32}$/u),
  }),
]);
export type NativeLeaseIdentity = z.infer<typeof nativeIdentitySchema>;
const bindingSchema = z.strictObject({
  deviceId: z.string().min(1).max(256),
  enrollmentFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  native: nativeIdentitySchema,
});
type LeaseBinding = z.infer<typeof bindingSchema>;

const leaseFields = {
  id: z.uuid(),
  pid: z.number().int().positive().max(0xffffffff),
  startedAt: z.iso.datetime(),
};
const leaseRecordSchema = z.union([
  z.strictObject(leaseFields),
  z.strictObject({ ...leaseFields, schema: z.literal(2), binding: bindingSchema }),
]);

function readLeaseBytes(directory: string): Buffer {
  const marker = join(directory, "supervisor.lock");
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
    return bytes.subarray(0, count);
  } finally {
    closeSync(fd);
  }
}

/** Read-only evidence. A valid recorded binding is not native process proof. */
export function readSupervisorLeaseRecord(
  directory: string,
  enrollment: { deviceId: string; fingerprint: string },
) {
  let record: z.infer<typeof leaseRecordSchema>;
  try {
    record = leaseRecordSchema.parse(JSON.parse(readLeaseBytes(directory).toString("utf8")));
  } catch {
    throw new Error("Invalid or changed supervisor lease record; inspect local recovery state");
  }
  if (
    "binding" in record &&
    (record.binding.deviceId !== enrollment.deviceId ||
      record.binding.enrollmentFingerprint !== enrollment.fingerprint)
  )
    throw new Error("Supervisor lease enrollment identity changed");
  return record;
}

export interface SupervisorLease {
  /** Release only after native service ownership proves no children remain. */
  assertOwned(): void;
  release(): void;
}

/** A durable, fail-closed sentinel in an already protected local directory.
 * Never infer that a child is gone from the supervisor PID or marker age.
 * After a crash, native recovery must establish containment before removal.
 */
export function acquireSupervisorLease(directory: string, binding?: LeaseBinding): SupervisorLease {
  const marker = join(directory, "supervisor.lock");
  const record =
    JSON.stringify({
      id: randomUUID(),
      pid: process.pid,
      startedAt: new Date().toISOString(),
      ...(binding ? { schema: 2, binding: bindingSchema.parse(binding) } : {}),
    }) + "\n";
  let fd: number;
  try {
    fd = openSync(marker, "wx", 0o600);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST")
      throw new Error("Supervisor lease already exists; explicit recovery required");
    throw error;
  }
  try {
    writeFileSync(fd, record);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  let released = false;
  function assertOwned() {
    if (released) throw new Error("Supervisor lease ownership changed; recovery required");
    const flags =
      process.platform === "win32"
        ? constants.O_RDONLY
        : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const handle = openSync(marker, flags);
    try {
      const stat = fstatSync(handle);
      const entry = lstatSync(marker);
      const expected = Buffer.from(record, "utf8");
      if (
        !stat.isFile() ||
        !entry.isFile() ||
        stat.nlink !== 1 ||
        entry.ino !== stat.ino ||
        entry.dev !== stat.dev ||
        stat.size !== expected.length
      )
        throw new Error("Supervisor lease ownership changed; recovery required");
      const actual = Buffer.alloc(expected.length);
      if (
        readSync(handle, actual, 0, actual.length, 0) !== actual.length ||
        !actual.equals(expected)
      )
        throw new Error("Supervisor lease ownership changed; recovery required");
    } finally {
      closeSync(handle);
    }
  }
  return {
    assertOwned,
    release() {
      assertOwned();
      unlinkSync(marker);
      released = true;
    },
  };
}
