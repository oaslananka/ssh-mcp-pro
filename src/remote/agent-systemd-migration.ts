import { createHash } from "node:crypto";
import { posix } from "node:path";
import { compareAgentVersion } from "./package-version.js";
import { parseSupervisorArguments } from "./agent-supervisor-arguments.js";
import { migrateNativeService } from "./agent-native-migration.js";
import type {
  createNativeMigrationRecord,
  MigrationPhase,
} from "./agent-native-migration-record.js";
import type { captureSystemdLegacy } from "./agent-systemd-migration-preflight.js";
import type { StagedReference } from "./agent-update-journal.js";

type Snapshot = ReturnType<typeof captureSystemdLegacy>;
type RecordWriter = ReturnType<typeof createNativeMigrationRecord>;
type RecordInput = Parameters<typeof createNativeMigrationRecord>[1];
type TrialKind = "trial" | "legacy";

export interface SystemdMigrationDependencies {
  inspect(): Snapshot;
  enrollment(): { deviceId: string; enrollmentFingerprint: string };
  verifyBackup(
    snapshot: Snapshot,
  ): { version: string; sha256: string } | Promise<{ version: string; sha256: string }>;
  reconstructedFallback?(): { node: string; definition: Buffer };
  verifyOriginal(snapshot: Snapshot, backupSha256: string): void | Promise<void>;
  verifyTarget(reference: StagedReference): Promise<string>;
  assertTargetUnchanged(reference: StagedReference, path: string): Promise<void>;
  assertFresh(): void;
  assertOtherAgentsAbsent(allowedPid?: number): void;
  createRecord(input: RecordInput): RecordWriter;
  assertStopped(snapshot: Snapshot): void;
  stop(kind: TrialKind, snapshot: Snapshot, expected: Buffer): void;
  replace(expected: Buffer, replacement: Buffer): void;
  start(): void;
  confirm(kind: TrialKind, snapshot: Snapshot): Promise<void>;
  assertUnchanged(snapshot: Snapshot, expected: Buffer): void;
}

function safePath(path: string): string {
  if (
    !path.startsWith("/") ||
    posix.normalize(path) !== path ||
    !path
      .slice(1)
      .split("/")
      .every((part) => /^[A-Za-z0-9_.@+-]+$/u.test(part))
  )
    throw new Error("Unsupported systemd migration path");
  return path;
}

export function buildSystemdTrialDefinition(
  config: string,
  node: string,
  entry: string,
  deviceId: string,
  baseline: StagedReference,
): Buffer {
  const args = [deviceId, baseline.version, baseline.sha256, baseline.sourceSha];
  parseSupervisorArguments(args, "supervise-systemd");
  return Buffer.from(
    [
      "[Unit]",
      "Description=SSH MCP Pro verified agent supervisor",
      "After=network-online.target",
      "Wants=network-online.target",
      "[Service]",
      "Type=exec",
      'ExecStart="' +
        safePath(node) +
        '" "' +
        safePath(entry) +
        '" supervise-systemd ' +
        args.join(" "),
      "Environment=PATH=/usr/bin:/bin",
      "Environment=SSHAUTOMATOR_AGENT_CONFIG=" + safePath(config),
      "UnsetEnvironment=NODE_OPTIONS NODE_PATH SSHAUTOMATOR_SUPERVISOR_NONCE SSL_CERT_FILE SSL_CERT_DIR",
      "WorkingDirectory=" + safePath(posix.dirname(config)),
      "KillMode=mixed",
      "Delegate=no",
      "ExitType=main",
      "SendSIGKILL=yes",
      "KillSignal=SIGTERM",
      "Restart=no",
      "TimeoutStopSec=120s",
      "UMask=0077",
      "StandardOutput=journal",
      "StandardError=journal",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n"),
  );
}

export function buildReconstructedLegacyDefinition(
  config: string,
  node: string,
  entry: string,
): Buffer {
  return Buffer.from(
    [
      "[Unit]",
      "Description=SSH MCP Pro verified legacy fallback",
      "After=network-online.target",
      "Wants=network-online.target",
      "[Service]",
      "Type=simple",
      'ExecStart="' + safePath(node) + '" "' + safePath(entry) + '" run',
      "Environment=PATH=/usr/bin:/bin",
      "Environment=SSHAUTOMATOR_AGENT_CONFIG=" + safePath(config),
      "UnsetEnvironment=NODE_OPTIONS NODE_PATH SSHAUTOMATOR_SUPERVISOR_NONCE",
      "WorkingDirectory=" + safePath(posix.dirname(config)),
      "KillMode=control-group",
      "Restart=always",
      "RestartSec=5",
      "UMask=0077",
      "StandardOutput=journal",
      "StandardError=journal",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n"),
  );
}

/** Explicit maintenance-only cutover. Native evidence and the local OS owner
 * remain the trust boundary. The original runnable tree must still match
 * the verified backup before a rollback can restore its exact definition. */
export async function runSystemdMigration(
  config: string,
  deviceId: string,
  baseline: StagedReference,
  deps: SystemdMigrationDependencies,
) {
  const snapshot = deps.inspect();
  const enrollment = deps.enrollment();
  if (enrollment.deviceId !== deviceId)
    throw new Error("Migration enrollment does not match device");
  deps.assertFresh();
  deps.assertOtherAgentsAbsent(snapshot.mainPid);
  const backup = await deps.verifyBackup(snapshot);
  if (
    !["same_as_server", "older_than_server"].includes(
      compareAgentVersion(backup.version, baseline.version),
    )
  )
    throw new Error("Migration downgrade or unknown version refused");
  await deps.verifyOriginal(snapshot, backup.sha256);
  const stage = await deps.verifyTarget(baseline);
  const original = Buffer.from(snapshot.legacy.definition, "base64");
  const reconstructed = deps.reconstructedFallback?.();
  const fallback = reconstructed?.definition ?? original;
  const trial = buildSystemdTrialDefinition(
    config,
    reconstructed?.node ?? posix.join(posix.dirname(config), "legacy-backup", "node"),
    stage,
    deviceId,
    baseline,
  );
  let record: RecordWriter | undefined;
  const advance = async (phase: MigrationPhase) => {
    if (!record) throw new Error("Missing migration record");
    record.advance(phase);
  };
  try {
    const migration = await migrateNativeService({
      async preflight() {
        deps.assertFresh();
        deps.assertUnchanged(snapshot, original);
        deps.assertOtherAgentsAbsent(snapshot.mainPid);
      },
      async preserveLegacy() {
        record = deps.createRecord({
          deviceId,
          baseline,
          legacy: {
            ...snapshot.legacy,
            backupSha256: backup.sha256,
            ...(reconstructed
              ? {
                  reconstructedFallback: {
                    definition: fallback.toString("base64"),
                    definitionSha256: createHash("sha256").update(fallback).digest("hex"),
                  },
                }
              : {}),
          },
        });
      },
      recordPhase: advance,
      async stopLegacy() {
        deps.assertUnchanged(snapshot, original);
        await deps.verifyOriginal(snapshot, backup.sha256);
        await deps.assertTargetUnchanged(baseline, stage);
        deps.stop("legacy", snapshot, original);
      },
      async assertLegacyStopped() {
        deps.assertStopped(snapshot);
        deps.assertOtherAgentsAbsent();
      },
      async startTrial() {
        deps.assertStopped(snapshot);
        deps.assertOtherAgentsAbsent();
        await deps.assertTargetUnchanged(baseline, stage);
        deps.replace(original, trial);
        deps.start();
      },
      async confirmTrial() {
        await deps.confirm("trial", snapshot);
      },
      async commit() {
        await deps.confirm("trial", snapshot);
      },
      async stopTrial() {
        deps.stop("trial", snapshot, trial);
      },
      async assertTrialStopped() {
        deps.assertStopped(snapshot);
        deps.assertOtherAgentsAbsent();
      },
      async restoreLegacy() {
        await deps.verifyOriginal(snapshot, backup.sha256);
        deps.replace(trial, fallback);
        deps.assertStopped(snapshot);
        deps.assertOtherAgentsAbsent();
        deps.start();
      },
      async confirmLegacy() {
        await deps.confirm("legacy", snapshot);
      },
      async recordRecoveryRequired() {
        await advance("recovery_required");
      },
    });
    return {
      migration,
      deviceId,
      baseline,
      legacyReadiness: migration === "rolled_back" ? "legacy_acknowledgement" : "not_used",
    };
  } finally {
    record?.close();
  }
}
