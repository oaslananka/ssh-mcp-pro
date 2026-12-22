import { execFileSync } from "node:child_process";
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathExists, stageExactAgentRuntime } from "./agent-runtime-release.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { readSupervisorLeaseRecord } from "./agent-supervisor-lease.js";
import { verifyStagedReference } from "./agent-supervisor-store.js";
import {
  assertStopped,
  inspectDefinition,
  type StoppedUnitDependencies,
} from "./agent-systemd-owner-recovery.js";
import { buildSystemdTrialDefinition } from "./agent-systemd-migration.js";
import {
  assertGroupEmpty,
  syncDirectory,
  verifyWithSystemGh,
} from "./agent-systemd-migration-native.js";
import { nativeSystemdLegacyEvidence } from "./agent-systemd-migration-preflight.js";
import { assertNoKnownAgents } from "./agent-systemd-process-scan.js";
import { readAgentUpdateStatus } from "./agent-update-status.js";
import { compareAgentVersion } from "./package-version.js";
import type { StagedReference } from "./agent-update-journal.js";

const unit = "ssh-mcp-pro-agent.service";

interface RefreshDependencies extends StoppedUnitDependencies {
  stage(config: string, version: string): Promise<StagedReference>;
  reload(): void;
}

const defaults: RefreshDependencies = {
  evidence: nativeSystemdLegacyEvidence,
  scan: assertNoKnownAgents,
  assertGroupEmpty,
  verify: (config, baseline) => verifyStagedReference(config, baseline, verifyWithSystemGh),
  async stage(config, version) {
    const staged = await stageExactAgentRuntime(config, version, fetch, verifyWithSystemGh);
    return {
      kind: "staged",
      version: staged.version,
      sha256: staged.sha256,
      sourceSha: staged.sourceSha,
    };
  },
  reload() {
    execFileSync("/usr/bin/systemctl", ["--user", "daemon-reload"], {
      timeout: 30_000,
      stdio: "ignore",
    });
  },
};

function retainedLease(config: string, enrollment: ReturnType<typeof readSupervisorEnrollment>) {
  const directory = join(dirname(config), "updates", "supervisor");
  if (!pathExists(join(directory, "supervisor.lock"))) return undefined;
  const lease = readSupervisorLeaseRecord(directory, enrollment);
  if (!("binding" in lease) || lease.binding.native.kind !== "systemd")
    throw new Error("Retained supervisor lease is not owned by this Linux service");
  return { id: lease.id, group: lease.binding.native.group };
}

function replaceUnit(fragment: string, definition: Buffer): void {
  const staged = fragment + ".refresh";
  rmSync(staged, { force: true });
  const file = openSync(staged, "wx", 0o600);
  try {
    writeFileSync(file, definition);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(staged, fragment);
  syncDirectory(dirname(fragment));
}

/** Local maintenance only: point a stopped, unchanged native unit at another
 * published release. The unit pins the supervisor entry, which runtime updates
 * never replace. Does not start the unit, edit the journal or remove a lease.
 */
export async function refreshSystemdSupervisor(
  configPath: string,
  version: string,
  overrides: Partial<RefreshDependencies> = {},
) {
  const deps = { ...defaults, ...overrides };
  if (process.platform !== "linux")
    throw new Error("Supervisor refresh requires Linux user systemd");
  const config = resolve(configPath);
  const status = readAgentUpdateStatus(config, "unknown");
  if (
    status.migration &&
    (status.migration.phase !== "committed" || status.migration.platform !== "systemd-user")
  )
    throw new Error("Supervisor refresh requires a committed Linux journal");
  const enrollment = readSupervisorEnrollment(config, status.deviceId);
  const lease = retainedLease(config, enrollment);
  const evidence = deps.evidence(config);
  const group = lease?.group ?? "";
  const definition = assertStopped(evidence, group, deps);
  const installed = inspectDefinition(config, definition, enrollment.deviceId, evidence);
  if (compareAgentVersion(installed.baseline.version, version) === "newer_than_server")
    throw new Error("Refusing to move the supervisor to an older release");
  if ((await deps.verify(config, installed.baseline)).runtimePath !== installed.entry)
    throw new Error("Native supervisor definition does not match the verified staged entry");
  const baseline = await deps.stage(config, version);
  const next = buildSystemdTrialDefinition(
    config,
    installed.node,
    (await deps.verify(config, baseline)).runtimePath,
    enrollment.deviceId,
    baseline,
  );
  const result = {
    previousVersion: installed.baseline.version,
    version,
    connection: "not_verified" as const,
    nextCommands: [
      ...(lease ? ["ssh-mcp-pro-agent update recover-systemd --maintenance " + lease.id] : []),
      "systemctl --user start " + unit,
    ],
  };
  if (next.equals(definition)) return { refresh: "unchanged" as const, ...result };
  if (
    !assertStopped(evidence, group, deps).equals(definition) ||
    readSupervisorEnrollment(config, enrollment.deviceId).fingerprint !== enrollment.fingerprint
  )
    throw new Error("Native service or enrollment changed during refresh");
  replaceUnit(evidence.expectedFragment, next);
  deps.reload();
  return { refresh: "updated" as const, ...result };
}
