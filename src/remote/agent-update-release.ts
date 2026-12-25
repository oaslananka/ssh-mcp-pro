import { prepareWindowsOwnerRecovery } from "./agent-windows-owner-recovery.js";
import { prepareSystemdOwnerRecovery } from "./agent-systemd-owner-recovery.js";
import { refreshSystemdSupervisor } from "./agent-systemd-refresh.js";
import { readAgentUpdateStatus } from "./agent-update-status.js";
import {
  inspectWindowsLegacyMigration,
  migrateWindowsLegacyTask,
  recoverWindowsPrecutoverMigration,
  recoverWindowsDisabledOriginalMigration,
} from "./agent-windows-migration-native.js";
import {
  createWindowsReconstructionTools,
  windowsGhAttestationCommand,
} from "./agent-trusted-windows-tools.js";
import {
  createWindowsTaskController,
  installFreshWindowsSupervisor,
} from "./agent-windows-install.js";
import { secureExistingSystemdEnrollment } from "./agent-systemd-enrollment-repair.js";
import { discoverRelease, pathExists, stageAgentRuntimeUpdate } from "./agent-runtime-release.js";
export { stageAgentRuntimeUpdate };
import { buildWindowsTaskHost } from "./agent-windows-supervisor.js";
import { installFreshSystemdSupervisor } from "./agent-systemd-install.js";
import { automaticUpdateEnabled, setAutomaticUpdate } from "./agent-auto-update-preference.js";
import {
  prepareReconstructedLegacy,
  verifyReconstructedLegacy,
} from "./agent-legacy-reconstruction.js";
import {
  createLinuxReconstructionTools,
  systemGhAttestationCommand,
} from "./agent-trusted-linux-tools.js";
import { migrateSystemdUserService } from "./agent-systemd-migration-native.js";
import { parseSupervisorArguments } from "./agent-supervisor-arguments.js";
import {
  backupSystemdMigration,
  inspectSystemdMigration,
} from "./agent-systemd-migration-preflight.js";
import { readNativeMigrationRecord } from "./agent-native-migration-record.js";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import { z } from "zod";
import { compareAgentVersion } from "./package-version.js";
import { fetchBounded, fetchMetadata, fetchGitHubReleaseAsset } from "./agent-update-http.js";
import {
  captureVerifiedReleaseAttestation,
  assertAttestationSupport,
  verifyPublicReleaseAttestation,
  type ReleaseAttestationEvidence,
} from "./agent-update-attestation.js";
import { retainVerifiedRuntime, inspectStagedRuntime } from "./agent-update-stage.js";

const registry = "https://registry.npmjs.org/ssh-mcp-pro";
const sha512Integrity = /^sha512-[A-Za-z0-9+/]{86}==$/u;

const npmSchema = z.object({
  name: z.literal("ssh-mcp-pro"),
  version: z.string(),
  dist: z.object({ tarball: z.string(), integrity: z.string().regex(sha512Integrity) }),
});

export async function checkAgentUpdate(installedVersion: string, fetcher: typeof fetch = fetch) {
  return checkPackageCandidate(await discoverRelease(installedVersion, fetcher, false), fetcher);
}

async function checkPackageCandidate(
  candidate: Awaited<ReturnType<typeof discoverRelease>>,
  fetcher: typeof fetch,
) {
  const { offeredVersion, filename } = candidate;
  const npm = npmSchema.safeParse(await fetchMetadata(registry + "/" + offeredVersion, fetcher));
  const tarballUrl = registry + "/-/" + filename;
  if (!npm.success || npm.data.version !== offeredVersion || npm.data.dist.tarball !== tarballUrl) {
    throw new Error("Invalid npm package metadata");
  }
  return {
    ...candidate,
    integrity: npm.data.dist.integrity,
    tarballUrl,
    packageProvenance: "not_verified" as const,
    activation: "not_performed" as const,
  };
}

export async function verifyAgentUpdate(
  installedVersion: string,
  fetcher: typeof fetch = fetch,
  verify: typeof verifyPublicReleaseAttestation = verifyPublicReleaseAttestation,
) {
  return verifyPackageCandidate(await checkAgentUpdate(installedVersion, fetcher), fetcher, verify);
}

/** Historical verification only; never selects a downgrade for activation. */
export async function verifyLegacyRelease(
  version: string,
  fetcher: typeof fetch = fetch,
  verify: typeof verifyPublicReleaseAttestation = verifyPublicReleaseAttestation,
) {
  const candidate = await checkPackageCandidate(
    await discoverRelease(version, fetcher, false, true),
    fetcher,
  );
  return verifyPackageCandidate(candidate, fetcher, verify);
}

async function verifyPackageCandidate(
  candidate: Awaited<ReturnType<typeof checkPackageCandidate>>,
  fetcher: typeof fetch,
  verify: typeof verifyPublicReleaseAttestation,
) {
  const bytes = await fetchBounded(candidate.tarballUrl, candidate.size, fetcher);
  if (bytes.length !== candidate.size) throw new Error("Update package size mismatch");
  if (
    createHash("sha256").update(bytes).digest("hex") !== candidate.sha256 ||
    "sha512-" + createHash("sha512").update(bytes).digest("base64") !== candidate.integrity
  ) {
    throw new Error("Update package integrity mismatch");
  }
  const directory = await mkdtemp(join(tmpdir(), "ssh-mcp-agent-verify-"));
  try {
    const filename = join(directory, candidate.filename);
    await writeFile(filename, bytes, { flag: "wx", mode: 0o600 });
    try {
      await verify(filename, candidate.sha256, candidate.sourceSha, fetcher);
    } catch {
      throw new Error(
        "Package provenance verification failed; check trusted GitHub CLI installation, network access, and release attestations",
      );
    }
    return { ...candidate, packageProvenance: "verified" as const };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Local preflight; the runtime is never executed or retained by this command. */
export async function verifyAgentRuntimeUpdate(
  installedVersion: string,
  fetcher: typeof fetch = fetch,
  verify: typeof verifyPublicReleaseAttestation = verifyPublicReleaseAttestation,
) {
  const candidate = await discoverRelease(installedVersion, fetcher, true);
  const bytes = await fetchGitHubReleaseAsset(
    candidate.tag,
    candidate.filename,
    candidate.size,
    fetcher,
  );
  if (
    bytes.length !== candidate.size ||
    createHash("sha256").update(bytes).digest("hex") !== candidate.sha256
  ) {
    throw new Error("Runtime package integrity mismatch");
  }
  const directory = await mkdtemp(join(tmpdir(), "ssh-mcp-runtime-verify-"));
  try {
    const filename = join(directory, candidate.filename);
    await writeFile(filename, bytes, { flag: "wx", mode: 0o600 });
    await verify(filename, candidate.sha256, candidate.sourceSha, fetcher);
    return {
      ...candidate,
      runtimeProvenance: "verified" as const,
      activation: "not_performed" as const,
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Stage the first supervised runtime without installing or stopping a service.
 * A same-version standalone artifact is legitimate during migration, not an update.
 * Native ownership and the legacy rollback configuration remain prerequisites.
 */
export async function prepareAgentMigration(
  configPath: string,
  installedVersion: string,
  fetcher: typeof fetch = fetch,
  verify: typeof verifyPublicReleaseAttestation = verifyPublicReleaseAttestation,
) {
  const config = resolve(configPath);
  const directory = dirname(config);
  const paths = [
    { path: directory, kind: "directory" as const },
    { path: config, kind: "file" as const },
  ];
  assertPrivateSupervisorPaths(paths);
  const enrollment = readSupervisorEnrollment(config);
  if (pathExists(join(directory, "migration")))
    throw new Error("Existing native migration record requires explicit recovery");
  const updates = join(directory, "updates");
  if (pathExists(updates)) assertPrivateSupervisorPaths([{ path: updates, kind: "directory" }]);
  if (pathExists(join(updates, "supervisor")))
    throw new Error("Existing supervisor state requires explicit recovery, not initial migration");
  const candidate = await discoverRelease(installedVersion, fetcher, true);
  const bytes = await fetchGitHubReleaseAsset(
    candidate.tag,
    candidate.filename,
    candidate.size,
    fetcher,
  );
  const stage = await retainVerifiedRuntime(
    config,
    candidate,
    bytes,
    (file, sha256, sourceSha) => verify(file, sha256, sourceSha, fetcher),
    true,
  );
  assertPrivateSupervisorPaths([
    ...paths,
    { path: updates, kind: "directory" },
    { path: dirname(stage.runtimePath), kind: "directory" },
    { path: stage.runtimePath, kind: "file" },
  ]);
  if (readSupervisorEnrollment(config, enrollment.deviceId).fingerprint !== enrollment.fingerprint)
    throw new Error("Enrollment identity changed during migration preparation");
  if (pathExists(join(updates, "supervisor")) || pathExists(join(directory, "migration")))
    throw new Error("Migration or supervisor state appeared during migration preparation");
  return {
    deviceId: enrollment.deviceId,
    baseline: {
      kind: "staged" as const,
      version: stage.version,
      sha256: stage.sha256,
      sourceSha: stage.sourceSha,
    },
    runtimeProvenance: "verified" as const,
    migration: "not_performed" as const,
    nativeOwnership: "not_verified" as const,
  };
}

async function reconstructLegacyRelease(config: string, version: string) {
  if (compareAgentVersion(version, version) !== "same_as_server")
    throw new Error("Unknown or non-stable legacy version");
  const windows = process.platform === "win32";
  const tools = windows ? createWindowsReconstructionTools() : createLinuxReconstructionTools();
  const command = windows ? windowsGhAttestationCommand : systemGhAttestationCommand;
  return prepareReconstructedLegacy(config, version, {
    ...tools,
    async acquire(exactVersion) {
      const retained: { bytes?: Buffer; evidence?: ReleaseAttestationEvidence } = {};
      const verified = await verifyLegacyRelease(
        exactVersion,
        fetch,
        async (file, sha256, sourceSha, fetcher) => {
          retained.evidence = await captureVerifiedReleaseAttestation(
            file,
            sha256,
            sourceSha,
            fetcher,
            command,
          );
          retained.bytes = await readFile(file);
        },
      );
      if (!retained.bytes || !retained.evidence)
        throw new Error("Missing verified legacy artifact");
      return {
        version: verified.offeredVersion,
        sha256: verified.sha256,
        integrity: verified.integrity,
        sourceSha: verified.sourceSha,
        bytes: retained.bytes,
        evidence: retained.evidence,
      };
    },
  });
}

/** One explicit owner maintenance operation. Never reinstalls or overwrites the
 * old package; a separately verified reconstructed fallback is retained. */
async function upgradeExistingSystemd(configPath: string, legacyVersion: string) {
  createLinuxReconstructionTools(); // fail before permission changes if tools are unsafe
  secureExistingSystemdEnrollment(configPath);
  const config = resolve(configPath);
  const fallback = pathExists(join(dirname(config), "legacy-reconstruction"))
    ? verifyReconstructedLegacy(config)
    : await reconstructLegacyRelease(config, legacyVersion);
  if (fallback.version !== legacyVersion)
    throw new Error("Retained fallback version does not match requested legacy version");
  const prepared = await prepareAgentMigration(
    config,
    legacyVersion,
    fetch,
    (file, sha, source, fetcher) =>
      verifyPublicReleaseAttestation(file, sha, source, fetcher, systemGhAttestationCommand),
  );
  const result = await migrateSystemdUserService(
    config,
    prepared.deviceId,
    prepared.baseline,
    true,
  );
  if (result.migration === "migrated") setAutomaticUpdate(config, true);
  return {
    ...result,
    automaticUpdates: result.migration === "migrated",
    fallback: "reconstructed",
  };
}

async function upgradeExistingWindows(configPath: string, legacyVersion: string) {
  inspectWindowsLegacyMigration(configPath, legacyVersion);
  const config = resolve(configPath);
  const fallback = pathExists(join(dirname(config), "legacy-reconstruction"))
    ? verifyReconstructedLegacy(config)
    : await reconstructLegacyRelease(config, legacyVersion);
  if (fallback.version !== legacyVersion)
    throw new Error("Retained fallback version does not match requested legacy version");
  const prepared = await prepareAgentMigration(
    config,
    legacyVersion,
    fetch,
    (file, sha, source, fetcher) =>
      verifyPublicReleaseAttestation(file, sha, source, fetcher, windowsGhAttestationCommand),
  );
  return migrateWindowsLegacyTask(config, legacyVersion, prepared.baseline);
}

function runHistoricalUpdateCommand(argv: string[], configPath: string) {
  if (argv.length !== 3 || !argv[2])
    throw new Error(
      "Usage: ssh-mcp-pro-agent update verify-legacy|reconstruct-legacy VERSION (no activation)",
    );
  return argv[1] === "verify-legacy"
    ? verifyLegacyRelease(argv[2])
    : reconstructLegacyRelease(configPath, argv[2]);
}

function runNativeUpgradeCommand(argv: string[], configPath: string) {
  if (
    argv.length !== 4 ||
    argv[2] !== "--maintenance" ||
    !argv[3] ||
    compareAgentVersion(argv[3], argv[3]) !== "same_as_server"
  )
    throw new Error(
      "Usage: ssh-mcp-pro-agent update upgrade-systemd|upgrade-windows --maintenance INSTALLED_VERSION",
    );
  return argv[1] === "upgrade-windows"
    ? upgradeExistingWindows(configPath, argv[3])
    : upgradeExistingSystemd(configPath, argv[3]);
}

function runSystemdMaintenanceCommand(argv: string[], configPath: string) {
  if (argv.length !== 7 || argv[2] !== "--maintenance")
    throw new Error(
      "Usage: ssh-mcp-pro-agent update migrate-systemd --maintenance DEVICE VERSION SHA256 SOURCE_SHA",
    );
  const { deviceId, baseline } = parseSupervisorArguments(argv.slice(3), "migrate-systemd");
  return migrateSystemdUserService(configPath, deviceId, baseline);
}

export async function runAgentUpdateCommand(
  argv: string[],
  installedVersion: string,
  configPath: string,
) {
  switch (argv[1]) {
    case "recover-windows-restart-policy":
    case "recover-windows-disabled-migration":
    case "recover-windows-migration":
      if (
        argv.length !== 4 ||
        argv[2] !== "--maintenance" ||
        !argv[3] ||
        compareAgentVersion(argv[3], argv[3]) !== "same_as_server"
      )
        throw new Error(
          "Usage: ssh-mcp-pro-agent update " + argv[1] + " --maintenance INSTALLED_VERSION",
        );
      if (argv[1] === "recover-windows-restart-policy")
        return recoverWindowsDisabledOriginalMigration(configPath, argv[3], true);
      return argv[1] === "recover-windows-disabled-migration"
        ? recoverWindowsDisabledOriginalMigration(configPath, argv[3])
        : recoverWindowsPrecutoverMigration(configPath, argv[3]);
    case "recover-windows":
      if (argv.length !== 4 || argv[2] !== "--maintenance" || !argv[3])
        throw new Error("Usage: ssh-mcp-pro-agent update recover-windows --maintenance LEASE_ID");
      return prepareWindowsOwnerRecovery(configPath, argv[3]);
    case "recover-systemd":
      if (argv.length !== 4 || argv[2] !== "--maintenance" || !argv[3])
        throw new Error("Usage: ssh-mcp-pro-agent update recover-systemd --maintenance LEASE_ID");
      return prepareSystemdOwnerRecovery(configPath, argv[3]);
    case "verify-legacy":
    case "reconstruct-legacy":
      return runHistoricalUpdateCommand(argv, configPath);
    case "refresh-systemd":
      if (
        argv.length !== 4 ||
        argv[2] !== "--maintenance" ||
        !argv[3] ||
        compareAgentVersion(argv[3], argv[3]) !== "same_as_server"
      )
        throw new Error("Usage: ssh-mcp-pro-agent update refresh-systemd --maintenance VERSION");
      return refreshSystemdSupervisor(configPath, argv[3]);
    case "upgrade-systemd":
    case "upgrade-windows":
      return runNativeUpgradeCommand(argv, configPath);
    case "migrate-systemd":
      return runSystemdMaintenanceCommand(argv, configPath);
    default:
      return runSimpleUpdateCommand(argv, installedVersion, configPath);
  }
}

async function prepareWindowsTask(configPath: string, installedVersion: string) {
  if (process.platform !== "win32" || !process.env.SystemRoot)
    throw new Error("Fresh native task installation requires Windows");
  const prepared = await prepareAgentMigration(configPath, installedVersion);
  const stage = await inspectStagedRuntime(configPath, prepared.baseline.version, true);
  if (stage.sha256 !== prepared.baseline.sha256 || stage.sourceSha !== prepared.baseline.sourceSha)
    throw new Error("Prepared runtime identity changed");
  const args = [
    prepared.deviceId,
    prepared.baseline.version,
    prepared.baseline.sha256,
    prepared.baseline.sourceSha,
  ];
  const task = buildWindowsTaskHost(
    process.execPath,
    stage.runtimePath,
    args,
    process.env.SystemRoot,
    resolve(configPath),
  );
  setAutomaticUpdate(configPath, true);
  return {
    ...task,
    deviceId: prepared.deviceId,
    version: prepared.baseline.version,
    baseline: prepared.baseline,
    automaticUpdates: true,
    activation: "not_performed",
  };
}

async function installWindows(configPath: string, installedVersion: string) {
  const controller = createWindowsTaskController();
  if (controller.inspect()) throw new Error("Existing agent task requires maintenance migration");
  controller.assertNoKnownAgents();
  const prepared = await prepareWindowsTask(configPath, installedVersion);
  return installFreshWindowsSupervisor(
    configPath,
    prepared.deviceId,
    prepared.baseline,
    { execute: prepared.execute, arguments: prepared.arguments },
    () => {
      setAutomaticUpdate(configPath, true);
    },
    controller,
  );
}

const verifyWithSystemGh: typeof verifyPublicReleaseAttestation = (file, sha, source, fetcher) =>
  verifyPublicReleaseAttestation(file, sha, source, fetcher, systemGhAttestationCommand);

/** Installers ask this before choosing automatic updates: it proves releases can
 * be verified here, with the GitHub CLI the supervisor will use, and changes nothing. */
async function preflightAutomaticUpdates(installedVersion: string) {
  const linux = process.platform === "linux";
  await assertAttestationSupport(linux ? systemGhAttestationCommand : undefined);
  return linux
    ? verifyAgentRuntimeUpdate(installedVersion, fetch, verifyWithSystemGh)
    : verifyAgentRuntimeUpdate(installedVersion);
}

async function installSystemd(configPath: string, installedVersion: string) {
  if (process.platform !== "linux")
    throw new Error("Fresh supervisor installation requires Linux user systemd");
  const staged = await prepareAgentMigration(
    configPath,
    installedVersion,
    fetch,
    verifyWithSystemGh,
  );
  return installFreshSystemdSupervisor(configPath, staged.deviceId, staged.baseline, () => {
    setAutomaticUpdate(configPath, true);
  });
}

function migrationStatus(configPath: string) {
  const state = readNativeMigrationRecord(configPath);
  return {
    deviceId: state.deviceId,
    phase: state.phase,
    recoveryFrom: state.recoveryFrom,
    platform: state.legacy.platform,
    baseline: state.baseline,
    serviceState: "not_verified" as const,
  };
}

const simpleUpdateUsage =
  "Usage: ssh-mcp-pro-agent update status|check|verify|verify-runtime|stage|prepare-migration|migration-status|inspect-systemd|backup-systemd|reconstruction-status|auto-preflight|install-systemd|install-windows|prepare-windows-task|auto-enable|auto-disable|auto-status";

function runReleaseCommand(
  command: string | undefined,
  installedVersion: string,
  configPath: string,
) {
  switch (command) {
    case "check":
      return checkAgentUpdate(installedVersion);
    case "verify":
      return verifyAgentUpdate(installedVersion);
    case "verify-runtime":
      return verifyAgentRuntimeUpdate(installedVersion);
    case "stage":
      return stageAgentRuntimeUpdate(configPath, installedVersion);
    case "prepare-migration":
      return prepareAgentMigration(configPath, installedVersion);
    default:
      throw new Error(simpleUpdateUsage);
  }
}

async function runSimpleUpdateCommand(
  argv: string[],
  installedVersion: string,
  configPath: string,
) {
  if (argv.length !== 2) throw new Error(simpleUpdateUsage);
  switch (argv[1]) {
    case "auto-preflight":
      return preflightAutomaticUpdates(installedVersion);
    case "install-windows":
      return installWindows(configPath, installedVersion);
    case "prepare-windows-task":
      return prepareWindowsTask(configPath, installedVersion);
    case "install-systemd":
      return installSystemd(configPath, installedVersion);
    case "auto-enable":
      return setAutomaticUpdate(configPath, true);
    case "auto-disable":
      return setAutomaticUpdate(configPath, false);
    case "status":
      return readAgentUpdateStatus(configPath, installedVersion);
    case "auto-status":
      return { automaticUpdates: automaticUpdateEnabled(configPath), channel: "stable" };
    case "reconstruction-status":
      return verifyReconstructedLegacy(configPath);
    case "backup-systemd":
      return backupSystemdMigration(configPath);
    case "inspect-systemd":
      return inspectSystemdMigration(configPath);
    case "migration-status":
      return migrationStatus(configPath);
    default:
      return runReleaseCommand(argv[1], installedVersion, configPath);
  }
}
