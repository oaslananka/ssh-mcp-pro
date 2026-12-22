import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readAgentUpdateStatus } from "./agent-update-status.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { readSupervisorLeaseRecord } from "./agent-supervisor-lease.js";
import { authorizeSystemdRecoveryRequest } from "./agent-supervisor-recovery-request.js";
import { assertNoKnownAgents } from "./agent-systemd-process-scan.js";
import { assertGroupEmpty, verifyWithSystemGh } from "./agent-systemd-migration-native.js";
import {
  nativeSystemdLegacyEvidence,
  parseSystemdProperties,
  type SystemdLegacyEvidence,
} from "./agent-systemd-migration-preflight.js";
import { buildSystemdTrialDefinition } from "./agent-systemd-migration.js";
import { parseSupervisorArguments } from "./agent-supervisor-arguments.js";
import { verifyStagedReference } from "./agent-supervisor-store.js";
import type { StagedReference } from "./agent-update-journal.js";

const unit = "ssh-mcp-pro-agent.service";

export interface StoppedUnitDependencies {
  evidence(config: string): SystemdLegacyEvidence;
  scan(uid: number): void;
  assertGroupEmpty(group: string): void;
  verify(config: string, baseline: StagedReference): Promise<{ runtimePath: string }>;
}

const defaults: StoppedUnitDependencies = {
  evidence: nativeSystemdLegacyEvidence,
  scan: assertNoKnownAgents,
  assertGroupEmpty,
  verify: (config, baseline) => verifyStagedReference(config, baseline, verifyWithSystemGh),
};

/** An empty group means the stopped unit retains no cgroup at all. */
export function assertStopped(
  evidence: SystemdLegacyEvidence,
  group: string,
  deps: StoppedUnitDependencies,
): Buffer {
  const system = parseSystemdProperties(evidence.show("system"));
  if (system.get("LoadState") !== "not-found" || system.get("ActiveState") !== "inactive")
    throw new Error("A system agent service exists; resolve ownership first");
  const props = parseSystemdProperties(evidence.show("user"));
  const expected = {
    Id: unit,
    LoadState: "loaded",
    Type: "exec",
    FragmentPath: evidence.expectedFragment,
    DropInPaths: "",
    NeedDaemonReload: "no",
    MainPID: "0",
    KillMode: "mixed",
    Delegate: "no",
    ExitType: "main",
    SendSIGKILL: "yes",
  };
  if (
    Object.entries(expected).some(([key, value]) => props.get(key) !== value) ||
    !["inactive", "failed"].includes(props.get("ActiveState") ?? "") ||
    !["dead", "failed"].includes(props.get("SubState") ?? "") ||
    !["enabled", "disabled"].includes(props.get("UnitFileState") ?? "") ||
    !["", group].includes(props.get("ControlGroup") ?? "unknown")
  )
    throw new Error("Recovery requires the stopped, unchanged native user service");
  if (group) deps.assertGroupEmpty(group);
  deps.scan(evidence.uid);
  evidence.assertPrivateEnrollment();
  return evidence.readDefinition(evidence.expectedFragment);
}

function readSupervisorCommand(definition: Buffer) {
  const lines = definition
    .toString("utf8")
    .split("\n")
    .filter((line) => line.startsWith("ExecStart="));
  if (lines.length !== 1) throw new Error("Unsupported native supervisor definition");
  const parts = lines[0]!.split('"');
  const [prefix, node, gap, entry, suffix] = parts;
  if (
    parts.length !== 5 ||
    prefix !== "ExecStart=" ||
    !node ||
    gap !== " " ||
    !entry ||
    !suffix?.startsWith(" supervise-systemd ")
  )
    throw new Error("Unsupported native supervisor definition");
  return { node, entry, args: suffix.slice(" supervise-systemd ".length).split(" ") };
}

export function inspectDefinition(
  config: string,
  definition: Buffer,
  deviceId: string,
  evidence: SystemdLegacyEvidence,
) {
  const { node, entry, args } = readSupervisorCommand(definition);
  const parsed = parseSupervisorArguments(args, "recover-systemd");
  if (
    parsed.deviceId !== deviceId ||
    basename(node) !== "node" ||
    evidence.resolveExecutable(node) !== node ||
    !definition.equals(buildSystemdTrialDefinition(config, node, entry, deviceId, parsed.baseline))
  )
    throw new Error("Native supervisor definition does not match the enrolled device");
  return { node, entry, baseline: parsed.baseline };
}

function assertEligibleStatus(config: string, expectedId: string) {
  const status = readAgentUpdateStatus(config, "unknown");
  if (
    !status.recoveryLeaseId ||
    status.recoveryLeaseId !== expectedId ||
    (status.migration &&
      (status.migration.phase !== "committed" || status.migration.platform !== "systemd-user"))
  )
    throw new Error("Recovery lease confirmation does not match an eligible Linux journal");
  return status;
}

/** Local maintenance authorization only. Never starts, stops or edits a unit.
 * Starting the existing unit after this command exits consumes the request
 * under fresh native containment; the selected runtime is verified again there.
 */
export async function prepareSystemdOwnerRecovery(
  configPath: string,
  expectedId: string,
  overrides: Partial<StoppedUnitDependencies> = {},
) {
  const deps = { ...defaults, ...overrides };
  if (process.platform !== "linux") throw new Error("Owner recovery requires Linux user systemd");
  const config = resolve(configPath);
  const status = assertEligibleStatus(config, expectedId);
  const enrollment = readSupervisorEnrollment(config, status.deviceId);
  const directory = join(dirname(config), "updates", "supervisor");
  const previous = readSupervisorLeaseRecord(directory, enrollment);
  if (
    previous.id !== expectedId ||
    !("binding" in previous) ||
    previous.binding.native.kind !== "systemd"
  )
    throw new Error("Recovery lease confirmation does not match");
  const evidence = deps.evidence(config);
  const group = previous.binding.native.group;
  const definition = assertStopped(evidence, group, deps);
  const installed = inspectDefinition(config, definition, enrollment.deviceId, evidence);
  const stage = await deps.verify(config, installed.baseline);
  if (stage.runtimePath !== installed.entry)
    throw new Error("Native supervisor definition does not match the verified staged entry");
  if (
    !assertStopped(evidence, group, deps).equals(definition) ||
    !isDeepStrictEqual(status, assertEligibleStatus(config, expectedId)) ||
    readSupervisorEnrollment(config, enrollment.deviceId).fingerprint !== enrollment.fingerprint ||
    !isDeepStrictEqual(previous, readSupervisorLeaseRecord(directory, enrollment))
  )
    throw new Error("Native service or recovery state changed during authorization");
  const expiresAt = authorizeSystemdRecoveryRequest(directory, enrollment, expectedId);
  return {
    recovery: "authorized" as const,
    leaseId: expectedId,
    expiresAt: new Date(expiresAt).toISOString(),
    connection: "not_verified" as const,
    nextCommand: "systemctl --user start " + unit,
  };
}
