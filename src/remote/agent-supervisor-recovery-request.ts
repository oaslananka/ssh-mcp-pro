import { lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readSupervisorLeaseRecord, type EnrollmentIdentity } from "./agent-supervisor-lease.js";
import {
  readLeaseSnapshot,
  writeExclusive,
  isExisting,
  syncLeaseDirectory,
  assertUnchangedLease,
} from "./agent-supervisor-lease-io.js";

const recoveryRequestFilename = "supervisor-recovery-request.json";
const recoveryRequestLifetimeMs = 300_000;
const recoveryRequestSchema = z.strictObject({
  schema: z.literal(1),
  expectedId: z.uuid(),
  deviceId: z.string().min(1).max(256),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  taskDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  issuedAt: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER - recoveryRequestLifetimeMs),
});

/** Called only after the local owner has established stopped native service
 * ownership and excluded other launches. Authorization is not recovery proof. */
export function authorizeSystemdRecoveryRequest(
  directory: string,
  enrollment: EnrollmentIdentity,
  expectedId: string,
  now = Date.now(),
): number {
  if (process.platform !== "linux") throw new Error("Native recovery requires Linux");
  const previous = readSupervisorLeaseRecord(directory, enrollment);
  if (previous.id !== expectedId) throw new Error("Recovery lease confirmation does not match");
  if (
    !("binding" in previous) ||
    previous.binding.native.kind !== "systemd" ||
    previous.binding.native.scope !== "user" ||
    previous.binding.native.unit !== "ssh-mcp-pro-agent.service"
  )
    throw new Error("Recovery requires a bound Linux user-service lease");
  return writeRecoveryRequest(directory, enrollment, expectedId, now);
}

function writeRecoveryRequest(
  directory: string,
  enrollment: EnrollmentIdentity,
  expectedId: string,
  now: number,
  taskDigest?: string,
): number {
  const request = recoveryRequestSchema.parse({
    schema: 1,
    expectedId,
    deviceId: enrollment.deviceId,
    fingerprint: enrollment.fingerprint,
    issuedAt: now,
    ...(taskDigest === undefined ? {} : { taskDigest }),
  });
  const bytes = JSON.stringify(request) + "\n";
  try {
    writeExclusive(join(directory, recoveryRequestFilename), bytes);
  } catch (error) {
    if (isExisting(error))
      throw new Error(
        "Recovery request already exists; start the stopped service to consume it before requesting another",
      );
    throw error;
  }
  if (process.platform === "linux") syncLeaseDirectory(directory);
  else if (!readLeaseSnapshot(directory, recoveryRequestFilename).bytes.equals(Buffer.from(bytes)))
    throw new Error("Recovery request write could not be verified");
  return now + recoveryRequestLifetimeMs;
}

export function authorizeWindowsRecoveryRequest(
  directory: string,
  enrollment: EnrollmentIdentity,
  expectedId: string,
  taskDigest: string,
  now = Date.now(),
): number {
  if (process.platform !== "win32") throw new Error("Native recovery requires Windows");
  const previous = readSupervisorLeaseRecord(directory, enrollment);
  if (previous.id !== expectedId) throw new Error("Recovery lease confirmation does not match");
  if (
    !("binding" in previous) ||
    previous.binding.native.kind !== "windows-job" ||
    !previous.binding.native.session ||
    !previous.binding.native.logonProof
  )
    throw new Error("Recovery requires a sealed Windows lease");
  return writeRecoveryRequest(directory, enrollment, expectedId, now, taskDigest);
}

/** Only the freshly established native owner may consume this request.
 * It is removed before recovery starts, including on an expired request.
 * A failed or interrupted recovery requires another explicit authorization. */
export function consumeSystemdRecoveryRequest(
  directory: string,
  enrollment: () => EnrollmentIdentity,
  now = Date.now(),
): string | undefined {
  if (process.platform !== "linux") throw new Error("Native recovery requires Linux");
  return consumeRecoveryRequest(directory, enrollment, now);
}

export function consumeWindowsRecoveryRequest(
  directory: string,
  enrollment: () => EnrollmentIdentity,
  taskDigest: () => string,
  now = Date.now(),
): string | undefined {
  if (process.platform !== "win32") throw new Error("Native recovery requires Windows");
  return consumeRecoveryRequest(directory, enrollment, now, taskDigest);
}

function consumeRecoveryRequest(
  directory: string,
  enrollment: () => EnrollmentIdentity,
  now: number,
  taskDigest?: () => string,
): string | undefined {
  const path = join(directory, recoveryRequestFilename);
  try {
    lstatSync(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  const original = readLeaseSnapshot(directory, recoveryRequestFilename);
  const request = recoveryRequestSchema.parse(JSON.parse(original.bytes.toString("utf8")));
  const identity = enrollment();
  if (request.deviceId !== identity.deviceId || request.fingerprint !== identity.fingerprint)
    throw new Error("Recovery request enrollment identity changed");
  if (taskDigest ? request.taskDigest !== taskDigest() : request.taskDigest !== undefined)
    throw new Error("Recovery request native task identity changed");
  assertUnchangedLease(directory, original, recoveryRequestFilename);
  unlinkSync(path);
  if (process.platform === "linux") syncLeaseDirectory(directory);
  return now >= request.issuedAt && now < request.issuedAt + recoveryRequestLifetimeMs
    ? request.expectedId
    : undefined;
}
