import { isDeepStrictEqual } from "node:util";
import { replaceWindowsLeaseFile } from "./agent-windows-lease-replace-native.js";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  readLeaseSnapshot,
  writeExclusive,
  isExisting,
  syncLeaseDirectory,
  assertUnchangedLease,
} from "./agent-supervisor-lease-io.js";

export const windowsLeaseSessionSchema = z.strictObject({
  sessionId: z.number().int().nonnegative().max(0xffffffff),
  authenticationId: z
    .string()
    .length(16)
    .regex(/^[a-f0-9]+$/u),
  userSid: z
    .string()
    .min(5)
    .max(256)
    .regex(/^S-[0-9-]+$/u),
});

export const windowsLogonProofSchema = z.strictObject({
  ciphertext: z
    .string()
    .length(64)
    .regex(/^[a-f0-9]+$/u),
  digest: z
    .string()
    .length(64)
    .regex(/^[a-f0-9]+$/u),
});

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
    session: windowsLeaseSessionSchema.optional(),
    logonProof: windowsLogonProofSchema.optional(),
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

export type EnrollmentIdentity = { deviceId: string; fingerprint: string };
type SystemdLeaseIdentity = Extract<NativeLeaseIdentity, { kind: "systemd" }>;

function parseLeaseRecord(bytes: Buffer, enrollment: EnrollmentIdentity) {
  let record: z.infer<typeof leaseRecordSchema>;
  try {
    record = leaseRecordSchema.parse(JSON.parse(bytes.toString("utf8")));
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

/** Read-only evidence. A valid recorded binding is not native process proof. */
export function readSupervisorLeaseRecord(directory: string, enrollment: EnrollmentIdentity) {
  let snapshot: ReturnType<typeof readLeaseSnapshot>;
  try {
    snapshot = readLeaseSnapshot(directory);
  } catch {
    throw new Error("Invalid or changed supervisor lease record; inspect local recovery state");
  }
  return parseLeaseRecord(snapshot.bytes, enrollment);
}

export interface SupervisorLease {
  /** Release only after native service ownership proves no children remain. */
  assertOwned(): void;
  release(): void;
}

function leaseRecord(binding?: LeaseBinding): string {
  return (
    JSON.stringify({
      id: randomUUID(),
      pid: process.pid,
      startedAt: new Date().toISOString(),
      ...(binding ? { schema: 2, binding: bindingSchema.parse(binding) } : {}),
    }) + "\n"
  );
}

/** A durable, fail-closed sentinel in an already protected local directory.
 * Never infer that a child is gone from the supervisor PID or marker age.
 * After a crash, native recovery must establish containment before removal.
 */
export function acquireSupervisorLease(directory: string, binding?: LeaseBinding): SupervisorLease {
  const marker = join(directory, "supervisor.lock");
  const record = leaseRecord(binding);
  try {
    writeExclusive(marker, record);
  } catch (error) {
    if (isExisting(error))
      throw new Error("Supervisor lease already exists; explicit recovery required");
    throw error;
  }
  return ownedLease(marker, record);
}

function ownedLease(marker: string, record: string): SupervisorLease {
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

function checkedRecoveryIdentity(
  previous: SystemdLeaseIdentity,
  candidate: NativeLeaseIdentity,
): SystemdLeaseIdentity {
  const current = nativeIdentitySchema.parse(candidate);
  if (
    current.kind !== "systemd" ||
    current.scope !== "user" ||
    previous.scope !== current.scope ||
    previous.unit !== current.unit ||
    previous.group !== current.group ||
    previous.invocation === current.invocation
  )
    throw new Error("Native recovery identity does not match");
  return current;
}

function preserveRecoveryEvidence(directory: string, id: string, bytes: Buffer): void {
  const filename = "supervisor-recovered-" + id + ".lock";
  try {
    writeExclusive(join(directory, filename), bytes);
  } catch (error) {
    if (!isExisting(error)) throw error;
    if (!readLeaseSnapshot(directory, filename).bytes.equals(bytes))
      throw new Error("Existing recovery evidence differs");
  }
  if (process.platform === "linux") syncLeaseDirectory(directory);
  else if (!readLeaseSnapshot(directory, filename).bytes.equals(bytes))
    throw new Error("Recovery evidence changed");
}

/** Internal POSIX replacement, only under an exclusive, freshly verified native
 * user-service invocation and explicit owner maintenance. The proof callback
 * must revalidate the native unit and exclusion of other known agents.
 * No unlink/acquisition gap, no legacy reclaim, and no inference from PID/age.
 * As elsewhere, trusted local users/administrators must not race these paths.
 */
export function recoverSystemdSupervisorLease(
  directory: string,
  enrollment: EnrollmentIdentity,
  expectedId: string,
  proveOwnership: (previous: SystemdLeaseIdentity) => NativeLeaseIdentity,
): SupervisorLease {
  if (process.platform !== "linux") throw new Error("Native systemd recovery requires Linux");
  const original = readLeaseSnapshot(directory);
  const previous = parseLeaseRecord(original.bytes, enrollment);
  if (previous.id !== expectedId) throw new Error("Recovery lease confirmation does not match");
  if (!("binding" in previous) || previous.binding.native.kind !== "systemd")
    throw new Error("Native recovery requires a bound systemd lease");
  const oldNative = previous.binding.native;
  const current = checkedRecoveryIdentity(oldNative, proveOwnership(oldNative));
  assertUnchangedLease(directory, original);
  preserveRecoveryEvidence(directory, previous.id, original.bytes);
  const record = leaseRecord({ ...previous.binding, native: current });
  const temporary = join(directory, "supervisor-replacement-" + randomUUID() + ".tmp");
  writeExclusive(temporary, record);
  let renamed = false;
  try {
    const confirmed = checkedRecoveryIdentity(oldNative, proveOwnership(oldNative));
    if (confirmed.invocation !== current.invocation)
      throw new Error("Native recovery ownership changed before replacement");
    assertUnchangedLease(directory, original);
    renameSync(temporary, join(directory, "supervisor.lock"));
    renamed = true;
    syncLeaseDirectory(directory);
    return ownedLease(join(directory, "supervisor.lock"), record);
  } finally {
    if (!renamed) unlinkSync(temporary);
  }
}

type WindowsLeaseIdentity = Extract<NativeLeaseIdentity, { kind: "windows-job" }>;

function checkedWindowsRecoveryIdentity(
  previous: WindowsLeaseIdentity,
  candidate: NativeLeaseIdentity,
): WindowsLeaseIdentity {
  const current = nativeIdentitySchema.parse(candidate);
  if (
    current.kind !== "windows-job" ||
    !previous.session ||
    !previous.logonProof ||
    !current.session ||
    !current.logonProof ||
    current.jobName === previous.jobName ||
    !isDeepStrictEqual(previous.session, current.session)
  )
    throw new Error("Native Windows recovery identity does not match");
  return current;
}

/** Internal Windows same-logon replacement. The proof callback must perform
 * real native membership, previous-job absence, volatile logon proof and
 * external process exclusion. No PID/age-based or unsealed lease reclaim.
 * The owner must establish exclusive maintenance; trusted users must not race
 * these paths. Failures never deliberately remove the live sentinel.
 */
export function recoverWindowsSupervisorLease(
  directory: string,
  enrollment: EnrollmentIdentity,
  expectedId: string,
  proveOwnership: (previous: WindowsLeaseIdentity) => NativeLeaseIdentity,
): SupervisorLease {
  if (process.platform !== "win32") throw new Error("Native Windows recovery requires Windows");
  const original = readLeaseSnapshot(directory);
  const previous = parseLeaseRecord(original.bytes, enrollment);
  if (previous.id !== expectedId) throw new Error("Recovery lease confirmation does not match");
  if (
    !("binding" in previous) ||
    previous.binding.native.kind !== "windows-job" ||
    !previous.binding.native.session ||
    !previous.binding.native.logonProof
  )
    throw new Error("Native recovery requires a sealed Windows lease binding");
  const oldNative = previous.binding.native;
  const current = checkedWindowsRecoveryIdentity(oldNative, proveOwnership(oldNative));
  assertUnchangedLease(directory, original);
  preserveRecoveryEvidence(directory, previous.id, original.bytes);
  const evidenceName = "supervisor-recovered-" + previous.id + ".lock";
  const evidence = readLeaseSnapshot(directory, evidenceName);
  const record = leaseRecord({ ...previous.binding, native: current });
  const temporary = join(directory, "supervisor-replacement-" + randomUUID() + ".tmp");
  writeExclusive(temporary, record);
  let renamed = false;
  try {
    const confirmed = checkedWindowsRecoveryIdentity(oldNative, proveOwnership(oldNative));
    if (!isDeepStrictEqual(current, confirmed))
      throw new Error("Native recovery ownership changed before replacement");
    assertUnchangedLease(directory, original);
    assertUnchangedLease(directory, evidence, evidenceName);
    replaceWindowsLeaseFile(directory, temporary);
    renamed = true;
    assertUnchangedLease(directory, evidence, evidenceName);
    if (!readLeaseSnapshot(directory).bytes.equals(Buffer.from(record, "utf8")))
      throw new Error("Native Windows replacement could not be verified");
    return ownedLease(join(directory, "supervisor.lock"), record);
  } catch (error) {
    if (!renamed) {
      try {
        unlinkSync(temporary);
      } catch (cleanupError) {
        if (!(
          cleanupError instanceof Error &&
          "code" in cleanupError &&
          cleanupError.code === "ENOENT"
        ))
          throw new AggregateError(
            [error, cleanupError],
            "Windows recovery failed and temporary cleanup could not be confirmed",
          );
      }
    }
    throw error;
  }
}
