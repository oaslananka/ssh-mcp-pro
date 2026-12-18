import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { compareAgentVersion } from "./package-version.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import {
  createNativeMigrationRecord,
  readNativeMigrationRecord,
  resumeWindowsPrecutoverRecord,
  resumeWindowsDisabledOriginalRecord,
  type MigrationPhase,
} from "./agent-native-migration-record.js";
import { verifyReconstructedLegacy } from "./agent-legacy-reconstruction.js";
import { readLegacyPrivateFile } from "./agent-legacy-package-backup.js";
import {
  verifyPublicReleaseAttestation,
  verifyRetainedReleaseAttestation,
  refreshVerifiedReleaseAttestation,
  type ReleaseAttestationEvidence,
} from "./agent-update-attestation.js";
import { windowsGhAttestationCommand } from "./agent-trusted-windows-tools.js";
import { verifyStagedReference } from "./agent-supervisor-store.js";
import { buildWindowsTaskHost, buildWindowsLegacyTaskHost } from "./agent-windows-supervisor.js";
import {
  createWindowsTaskController,
  waitForWindowsReadiness,
  type WindowsTaskAction,
} from "./agent-windows-install.js";
import {
  createWindowsTaskMaintenance,
  type WindowsTaskSnapshot,
  type WindowsLegacyIdentity,
} from "./agent-windows-task-maintenance.js";
import { migrationStep } from "./agent-native-migration.js";
import { runWindowsMaintenance } from "./agent-windows-migration.js";
import { assertNoWindowsPrecutoverAgents } from "./agent-windows-process-scan.js";
import { setAutomaticUpdate } from "./agent-auto-update-preference.js";
import type { StagedReference } from "./agent-update-journal.js";

type Verify = typeof verifyPublicReleaseAttestation;
const verifyWithWindowsGh: Verify = (file, sha, source, fetcher) =>
  verifyPublicReleaseAttestation(file, sha, source, fetcher, windowsGhAttestationCommand);
function sameAction(a: WindowsTaskAction, b: WindowsTaskAction): boolean {
  return a.execute === b.execute && a.arguments === b.arguments;
}
function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}
function assertFresh(parent: string, recovering = false): void {
  for (const path of [
    ...(recovering ? [] : ["migration"]),
    "updates/supervisor",
    "windows-supervisor-state.json",
    "windows-legacy-ready.json",
  ])
    if (exists(join(parent, path)))
      throw new Error("Existing native migration or supervisor state requires explicit recovery");
}
function standardLegacy(config: string) {
  if (!process.env.APPDATA || !process.env.SystemRoot)
    throw new Error("Windows user environment unavailable");
  if (config.toLowerCase() !== resolve(homedir(), ".sshautomator", "agent.json").toLowerCase())
    throw new Error("Standard legacy task migration requires the default enrolled configuration");
  const shim = join(process.env.APPDATA, "npm", "ssh-mcp-pro-agent.cmd");
  if (/["%\r\n]/u.test(shim)) throw new Error("Unsupported legacy npm path");
  const entry = join(dirname(shim), "node_modules", "ssh-mcp-pro", "dist", "agent-bin.js");
  return {
    action: { execute: "cmd.exe", arguments: '/d /s /c ""' + shim + '" run"' },
    identity: { node: process.execPath, entry },
  };
}
function assertLegacy(
  snapshot: WindowsTaskSnapshot,
  action: WindowsTaskAction,
  identity: WindowsLegacyIdentity,
  version: string,
  allowDisabled = false,
): void {
  if (
    snapshot.action.execute.toLowerCase() !== action.execute.toLowerCase() ||
    snapshot.action.arguments !== action.arguments ||
    (!snapshot.enabled && !allowDisabled)
  )
    throw new Error("Existing task is not the supported enabled legacy npm agent");
  const metadata = z
    .object({ name: z.literal("ssh-mcp-pro"), version: z.string() })
    .parse(
      JSON.parse(
        readLegacyPrivateFile(
          join(dirname(dirname(identity.entry)), "package.json"),
          1024 * 1024,
          false,
        ).toString("utf8"),
      ),
    );
  if (metadata.version !== version)
    throw new Error("Requested legacy version does not match installed package");
}
export function inspectWindowsLegacyMigration(configPath: string, version: string) {
  const config = resolve(configPath),
    legacy = standardLegacy(config);
  const maintenance = createWindowsTaskMaintenance();
  const snapshot = maintenance.capture();
  assertLegacy(snapshot, legacy.action, legacy.identity, version);
  assertPrivateSupervisorPaths([
    { path: dirname(config), kind: "directory" },
    { path: config, kind: "file" },
  ]);
  assertFresh(dirname(config));
  maintenance.assertWriteAccess(snapshot);
  return { version, deviceId: readSupervisorEnrollment(config).deviceId, state: snapshot.state };
}
const legacyReadySchema = z.strictObject({
  deviceId: z.string(),
  hostPid: z.number().int().positive(),
  jobName: z.string().regex(/^Local\\ssh-mcp-pro-[a-f0-9]{32}$/u),
});
type Controller = ReturnType<typeof createWindowsTaskController>;
function isRunningLegacyTask(
  task: ReturnType<Controller["inspect"]>,
  action: WindowsTaskAction,
  expectedPid?: number,
): task is NonNullable<ReturnType<Controller["inspect"]>> {
  return (
    !!task &&
    task.principalMatches &&
    sameAction(task, action) &&
    task.state === "Running" &&
    task.enginePid !== 0 &&
    (expectedPid === undefined || task.enginePid === expectedPid)
  );
}
function legacyReady(
  config: string,
  deviceId: string,
  action: WindowsTaskAction,
  controller: Controller,
): boolean {
  const task = controller.inspect();
  if (!isRunningLegacyTask(task, action)) return false;
  const marker = join(dirname(config), "windows-legacy-ready.json");
  if (!exists(marker)) return false;
  assertPrivateSupervisorPaths([{ path: marker, kind: "file" }]);
  const state = legacyReadySchema.parse(
    JSON.parse(readLegacyPrivateFile(marker, 4096).toString("utf8")),
  );
  if (state.deviceId !== deviceId || state.hostPid !== task.enginePid) return false;
  const job = controller.inspectJob(state.jobName);
  const pids = new Set(job.pids);
  if (job.flags !== 0x2000 || pids.size !== job.assigned || !pids.has(task.enginePid)) return false;
  const workers = job.pids.filter(
    (pid) => pid !== task.enginePid && !job.consolePids.includes(pid),
  );
  return workers.length === 1 && isRunningLegacyTask(controller.inspect(), action, task.enginePid);
}
interface MigrationOptions {
  name?: string;
  legacy?: { action: WindowsTaskAction; identity: WindowsLegacyIdentity };
  verify?: Verify;
  verifyFallbackAttestation?: typeof verifyRetainedReleaseAttestation;
  refreshFallbackAttestation?: typeof refreshVerifiedReleaseAttestation;
  scan?: () => void;
  timeoutMs?: number;
  recoverPrecutover?: boolean;
  recoverDisabledOriginal?: boolean;
  restartRepair?: boolean;
}
/** Only the standard local task is exposed by the CLI. Alternate native
 * fixture names and verifier injection are for isolated integration tests. */
export async function migrateWindowsLegacyTask(
  configPath: string,
  legacyVersion: string,
  baseline: StagedReference,
  options: MigrationOptions = {},
) {
  const config = resolve(configPath),
    parent = dirname(config),
    backup = join(parent, "legacy-reconstruction");
  assertPrivateSupervisorPaths([
    { path: parent, kind: "directory" },
    { path: config, kind: "file" },
  ]);
  const disabledOriginal = options.recoverDisabledOriginal === true;
  if (disabledOriginal && options.recoverPrecutover)
    throw new Error("Select exactly one recovery mode");
  const recovering = options.recoverPrecutover === true || disabledOriginal;
  assertFresh(parent, recovering);
  const recovery = recovering ? readNativeMigrationRecord(config) : undefined;
  const enrollment = readSupervisorEnrollment(config);
  const controller = createWindowsTaskController(options.name);
  const maintenance = createWindowsTaskMaintenance(options.name);
  const legacy = options.legacy ?? standardLegacy(config);
  const original = maintenance.capture();
  assertLegacy(original, legacy.action, legacy.identity, legacyVersion, disabledOriginal);
  if (options.restartRepair && (!disabledOriginal || original.enabled))
    throw new Error("Restart policy repair requires the stopped disabled original");
  const restoredOriginal = disabledOriginal && original.enabled;
  function assertRecoveryTask(snapshot: WindowsTaskSnapshot) {
    if (!recovery) return;
    if (
      recovery.phase !== "recovery_required" ||
      recovery.recoveryFrom !== (disabledOriginal ? "legacy_restoring" : "legacy_stopping") ||
      recovery.legacy.platform !== "windows-task" ||
      !recovery.legacy.enabled ||
      snapshot.enginePid !== 0 ||
      !sameAction(snapshot.action, original.action)
    )
      throw new Error("Recovery requires the exact unchanged original Windows task");
    if (disabledOriginal && !restoredOriginal) {
      maintenance.assertDisabledOriginal(snapshot, recovery.legacy);
      if (options.restartRepair) maintenance.assertRestartPolicy(snapshot);
    } else if (
      snapshot.state !== "Ready" ||
      !snapshot.enabled ||
      snapshot.definitionSha256 !== recovery.legacy.definitionSha256 ||
      snapshot.definition !== recovery.legacy.definition
    ) {
      throw new Error(
        "Recovery requires the exact unchanged, stopped, enabled original Windows task",
      );
    }
  }
  assertRecoveryTask(original);
  const retained = verifyReconstructedLegacy(config);
  if (recovery && recovery.legacy.backupSha256 !== retained.sha256)
    throw new Error("Retained fallback does not match the recorded migration");
  if (
    retained.version !== legacyVersion ||
    !["same_as_server", "older_than_server"].includes(
      compareAgentVersion(legacyVersion, baseline.version),
    )
  )
    throw new Error(
      "Verified Windows fallback does not match the legacy version or would downgrade",
    );
  const verify = options.verify ?? verifyWithWindowsGh;
  const stage = await verifyStagedReference(config, baseline, verify);
  const node = join(backup, "node.exe"),
    entry = join(backup, "package", "node_modules", "ssh-mcp-pro", "dist", "agent-bin.js");
  const trial = buildWindowsTaskHost(
    node,
    stage.runtimePath,
    [enrollment.deviceId, baseline.version, baseline.sha256, baseline.sourceSha],
    process.env.SystemRoot!,
    config,
  );
  const fallback = buildWindowsLegacyTaskHost(
    node,
    entry,
    config,
    enrollment.deviceId,
    process.env.SystemRoot!,
  );
  const fallbackDefinition = Buffer.from(JSON.stringify(fallback));
  const scan =
    options.scan ?? (recovering ? assertNoWindowsPrecutoverAgents : controller.assertNoKnownAgents);
  let record: ReturnType<typeof createNativeMigrationRecord> | undefined;
  function assertEnrollment() {
    if (
      readSupervisorEnrollment(config, enrollment.deviceId).fingerprint !== enrollment.fingerprint
    )
      throw new Error("Enrollment changed during migration");
  }
  function current(action: WindowsTaskAction) {
    const state = maintenance.capture();
    if (!sameAction(state.action, action)) throw new Error("Native task selection changed");
    return state;
  }
  function assertStopped() {
    const state = maintenance.capture();
    if (state.enabled || state.state !== "Disabled" || state.enginePid !== 0)
      throw new Error("Native task stop not confirmed");
    scan();
  }
  let refreshedFallbackEvidence: ReleaseAttestationEvidence | undefined;
  function readFallbackEvidence() {
    assertEnrollment();
    const verified = verifyReconstructedLegacy(config);
    if (
      verified.sha256 !== retained.sha256 ||
      verified.version !== retained.version ||
      verified.releaseSha256 !== retained.releaseSha256 ||
      verified.sourceSha !== retained.sourceSha
    )
      throw new Error("Verified Windows fallback changed");
    return JSON.parse(
      readLegacyPrivateFile(
        join(backup, "package", "release-attestation.json"),
        8 * 1024 * 1024,
      ).toString("utf8"),
    ) as unknown;
  }
  async function verifyFallback() {
    const evidence = readFallbackEvidence();
    await (options.verifyFallbackAttestation ?? verifyRetainedReleaseAttestation)(
      join(backup, "package", "release.tgz"),
      retained.releaseSha256,
      retained.sourceSha,
      refreshedFallbackEvidence ?? evidence,
      windowsGhAttestationCommand,
    );
  }
  async function prepareRecoveryFallback() {
    const evidence = readFallbackEvidence();
    // A prior transparency-log proof can cease to verify. This is an
    // explicitly online recovery, not a permissive offline fallback: obtain
    // new independently verified evidence for the exact recorded artifact.
    // Keep the reconstructed tree and original evidence byte-for-byte intact.
    refreshedFallbackEvidence = await (
      options.refreshFallbackAttestation ?? refreshVerifiedReleaseAttestation
    )(
      join(backup, "package", "release.tgz"),
      retained.releaseSha256,
      retained.sourceSha,
      evidence,
      undefined,
      windowsGhAttestationCommand,
    );
    await verifyFallback();
  }
  async function verifyTrial() {
    assertEnrollment();
    const verified = await verifyStagedReference(config, baseline, verify);
    if (verified.runtimePath !== stage.runtimePath)
      throw new Error("Verified Windows stage changed");
  }
  const confirmTrial = async () => {
    await waitForWindowsReadiness(
      config,
      enrollment.deviceId,
      baseline,
      trial,
      controller,
      options.timeoutMs,
    );
  };
  try {
    const migration = await runWindowsMaintenance(
      {
        async preflight() {
          assertFresh(parent, recovering);
          assertEnrollment();
          const state = current(original.action);
          if (
            state.definitionSha256 !== original.definitionSha256 ||
            state.enginePid !== original.enginePid
          )
            throw new Error("Legacy task changed during preparation");
          maintenance.assertWriteAccess(state);
          if (recovery) {
            scan();
            await prepareRecoveryFallback();
            await verifyTrial();
            const confirmed = current(original.action);
            assertRecoveryTask(confirmed);
            if (confirmed.definitionSha256 !== original.definitionSha256)
              throw new Error("Original task changed during recovery verification");
            maintenance.assertWriteAccess(confirmed);
            scan();
          } else {
            await verifyFallback();
          }
        },
        async preserve() {
          const input = {
            deviceId: enrollment.deviceId,
            baseline,
            legacy: {
              platform: "windows-task" as const,
              definition: recovery?.legacy.definition ?? original.definition,
              definitionSha256: recovery?.legacy.definitionSha256 ?? original.definitionSha256,
              enabled: recovery?.legacy.enabled ?? original.enabled,
              backupSha256: retained.sha256,
              reconstructedFallback: {
                definition: fallbackDefinition.toString("base64"),
                definitionSha256: createHash("sha256").update(fallbackDefinition).digest("hex"),
              },
            },
          };
          if (disabledOriginal && recovery) {
            // No native operation before the second failure is archived.
            const snapshot = current(original.action);
            assertRecoveryTask(snapshot);
            if (snapshot.definitionSha256 !== original.definitionSha256)
              throw new Error("Disabled original changed before recovery preservation");
            scan();
            record = resumeWindowsDisabledOriginalRecord(
              config,
              recovery,
              input,
              restoredOriginal
                ? { restoredDefinition: snapshot.definition }
                : snapshot.definitionSha256,
              options.restartRepair,
            );
          } else {
            record = recovery
              ? resumeWindowsPrecutoverRecord(config, recovery, input)
              : createNativeMigrationRecord(config, input);
          }
        },
        async advance(phase: MigrationPhase) {
          if (!record) throw new Error("Migration record unavailable");
          record.advance(phase);
        },
        async stop(action) {
          const state = current(action);
          if (recovery && sameAction(action, original.action) && state.enabled) {
            if (
              state.state !== "Ready" ||
              state.enginePid !== 0 ||
              state.definitionSha256 !== original.definitionSha256
            )
              throw new Error("Original task changed before recovery stop");
            scan();
          }
          if (
            sameAction(action, original.action) &&
            state.enabled &&
            state.definitionSha256 !== original.definitionSha256
          )
            throw new Error("Legacy task definition changed");
          if (disabledOriginal && !restoredOriginal && sameAction(action, original.action)) {
            assertRecoveryTask(state);
            if (state.definitionSha256 !== original.definitionSha256)
              throw new Error("Disabled original task changed");
            scan();
            return;
          }
          maintenance.stop(
            state,
            sameAction(action, original.action) ? legacy.identity : undefined,
          );
        },
        async assertStopped() {
          assertStopped();
        },
        async select(expected, action) {
          await migrationStep("exclusive-task-state", async () => assertStopped());
          const snapshot = current(expected);
          if (restoredOriginal && recovery && sameAction(expected, original.action)) {
            maintenance.assertDisabledOriginal(snapshot, recovery.legacy);
            scan();
          } else if (disabledOriginal && sameAction(expected, original.action)) {
            assertRecoveryTask(snapshot);
            if (snapshot.definitionSha256 !== original.definitionSha256)
              throw new Error("Disabled original changed before task replacement");
          }
          await migrationStep("native-replace", async () => maintenance.replace(snapshot, action));
        },
        async start(action) {
          await migrationStep("exclusive-task-state", async () => assertStopped());
          await migrationStep("native-start", async () => maintenance.start(current(action)));
        },
        confirmTrial,
        async confirmFallback() {
          const end = Date.now() + (options.timeoutMs ?? 90_000);
          while (Date.now() < end) {
            if (legacyReady(config, enrollment.deviceId, fallback, controller)) return;
            await delay(500);
          }
          throw new Error("Reconstructed legacy acknowledgement not confirmed");
        },
        verifyTrial,
        verifyFallback,
        async commit() {
          await confirmTrial();
          setAutomaticUpdate(config, true);
        },
        selected: () => maintenance.capture().action,
      },
      original.action,
      trial,
      fallback,
    );
    return {
      migration,
      deviceId: enrollment.deviceId,
      baseline,
      automaticUpdates: migration === "migrated",
      fallback: "reconstructed" as const,
      legacyReadiness: migration === "rolled_back" ? "legacy_acknowledgement" : "not_used",
    };
  } finally {
    record?.close();
  }
}

/** Explicit retry of the exact retained pre-cutover migration. */
export function recoverWindowsPrecutoverMigration(configPath: string, legacyVersion: string) {
  const recovery = readNativeMigrationRecord(configPath);
  return migrateWindowsLegacyTask(configPath, legacyVersion, recovery.baseline, {
    recoverPrecutover: true,
  });
}

/** Distinct explicit owner continuation of the verified stopped original task. */
export function recoverWindowsDisabledOriginalMigration(
  configPath: string,
  legacyVersion: string,
  restartRepair = false,
) {
  const recovery = readNativeMigrationRecord(configPath);
  return migrateWindowsLegacyTask(configPath, legacyVersion, recovery.baseline, {
    recoverDisabledOriginal: true,
    restartRepair,
  });
}
