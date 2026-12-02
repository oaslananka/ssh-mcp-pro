import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readAgentUpdateStatus } from "./agent-update-status.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { readSupervisorLeaseRecord } from "./agent-supervisor-lease.js";
import { authorizeWindowsRecoveryRequest } from "./agent-supervisor-recovery-request.js";
import {
  createWindowsTaskMaintenance,
  type WindowsTaskSnapshot,
} from "./agent-windows-task-maintenance.js";
import { inspectWindowsRecoveryAction } from "./agent-windows-supervisor.js";
import { assertWindowsOwnedTree, windowsRoot } from "./agent-windows-tree-permissions.js";
import { verifyStagedReference } from "./agent-supervisor-store.js";
import { verifyPublicReleaseAttestation } from "./agent-update-attestation.js";
import { windowsGhAttestationCommand } from "./agent-trusted-windows-tools.js";
import type { StagedReference } from "./agent-update-journal.js";

const defaults = {
  capture: () => createWindowsTaskMaintenance().capture(),
  verify: (config: string, baseline: StagedReference) =>
    verifyStagedReference(config, baseline, (file, sha, source, fetcher) =>
      verifyPublicReleaseAttestation(file, sha, source, fetcher, windowsGhAttestationCommand),
    ),
  trustedNode: (node: string) => assertWindowsOwnedTree(node, "tool", false),
};
function stopped(task: WindowsTaskSnapshot) {
  if (task.state !== "Ready" || !task.enabled || task.enginePid !== 0)
    throw new Error("Recovery requires the stopped, enabled native task");
  return task;
}
function eligible(config: string, id: string) {
  const status = readAgentUpdateStatus(config, "unknown");
  if (
    !status.recoveryLeaseId ||
    status.recoveryLeaseId !== id ||
    (status.migration &&
      (status.migration.phase !== "committed" || status.migration.platform !== "windows-task"))
  )
    throw new Error("Recovery lease confirmation does not match an eligible Windows journal");
  return status;
}
/** Authorize a single normal task start; the new job must independently prove
 * same-logon ownership and verify the selected journal before replacement.
 * Does not change, start or stop the task. The owner must exclude other launches. */
export async function prepareWindowsOwnerRecovery(
  configPath: string,
  expectedId: string,
  overrides: Partial<typeof defaults> = {},
) {
  const deps = { ...defaults, ...overrides };
  const root = windowsRoot();
  const config = resolve(configPath);
  const status = eligible(config, expectedId);
  const enrollment = readSupervisorEnrollment(config, status.deviceId);
  const directory = join(dirname(config), "updates", "supervisor");
  const prior = readSupervisorLeaseRecord(directory, enrollment);
  if (
    prior.id !== expectedId ||
    !("binding" in prior) ||
    prior.binding.native.kind !== "windows-job" ||
    !prior.binding.native.session ||
    !prior.binding.native.logonProof
  )
    throw new Error("Recovery requires an exact sealed Windows lease");
  const task = stopped(deps.capture());
  const selected = inspectWindowsRecoveryAction(task.action, config, enrollment.deviceId, root);
  deps.trustedNode(selected.node);
  const stage = await deps.verify(config, selected.baseline);
  if (stage.runtimePath !== selected.entry)
    throw new Error("Native task definition does not match the verified staged entry");
  if (
    !isDeepStrictEqual(task, stopped(deps.capture())) ||
    !isDeepStrictEqual(status, eligible(config, expectedId)) ||
    readSupervisorEnrollment(config, enrollment.deviceId).fingerprint !== enrollment.fingerprint ||
    !isDeepStrictEqual(prior, readSupervisorLeaseRecord(directory, enrollment))
  )
    throw new Error("Native task or recovery state changed during authorization");
  const expiresAt = authorizeWindowsRecoveryRequest(
    directory,
    enrollment,
    expectedId,
    task.definitionSha256,
  );
  return {
    recovery: "authorized" as const,
    leaseId: expectedId,
    expiresAt: new Date(expiresAt).toISOString(),
    connection: "not_verified" as const,
    nextCommand: "Start-ScheduledTask -TaskName ssh-mcp-pro-agent -TaskPath \\",
  };
}
