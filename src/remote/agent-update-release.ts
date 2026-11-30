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
import { lstatSync } from "node:fs";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import { z } from "zod";
import { compareAgentVersion } from "./package-version.js";
import { fetchBounded, fetchMetadata, fetchGitHubReleaseAsset } from "./agent-update-http.js";
import {
  captureVerifiedReleaseAttestation,
  verifyPublicReleaseAttestation,
  type ReleaseAttestationEvidence,
} from "./agent-update-attestation.js";
import { retainVerifiedRuntime } from "./agent-update-stage.js";

const api = "https://api.github.com/repos/oaslananka/ssh-mcp-pro";
const registry = "https://registry.npmjs.org/ssh-mcp-pro";
const tagPrefix = "ssh-mcp-pro-v";
const maxPackage = 32 * 1024 * 1024;
const sha256Digest = /^sha256:[a-f0-9]{64}$/u;
const sha512Integrity = /^sha512-[A-Za-z0-9+/]{86}==$/u;

const releaseSchema = z.object({
  tag_name: z.string(),
  draft: z.literal(false),
  prerelease: z.literal(false),
  published_at: z.iso.datetime(),
  assets: z.array(
    z.object({
      name: z.string(),
      size: z.number().int().positive(),
      digest: z.string().nullable().optional(),
    }),
  ),
});
const tagSchema = z.object({
  ref: z.string(),
  object: z.object({ type: z.literal("commit"), sha: z.string().regex(/^[a-f0-9]{40}$/u) }),
});
const npmSchema = z.object({
  name: z.literal("ssh-mcp-pro"),
  version: z.string(),
  dist: z.object({ tarball: z.string(), integrity: z.string().regex(sha512Integrity) }),
});

function selectReleaseAsset(
  assets: z.infer<typeof releaseSchema>["assets"],
  filename: string,
  runtime: boolean,
) {
  const matchingAssets = assets.filter((asset) => asset.name === filename);
  const asset = matchingAssets[0];
  if (
    matchingAssets.length !== 1 ||
    !asset?.digest ||
    !sha256Digest.test(asset.digest) ||
    asset.size > maxPackage
  ) {
    throw new Error(
      runtime
        ? "Missing or invalid runtime release asset digest/size"
        : "Missing or invalid release asset digest/size",
    );
  }
  return { size: asset.size, sha256: asset.digest.slice("sha256:".length) };
}

async function discoverRelease(
  installedVersion: string,
  fetcher: typeof fetch,
  runtime: boolean,
  exact = false,
) {
  if (compareAgentVersion(installedVersion, installedVersion) !== "same_as_server")
    throw new Error("Unknown or non-stable installed agent version");
  const endpoint = exact ? "/releases/tags/" + tagPrefix + installedVersion : "/releases/latest";
  const release = releaseSchema.safeParse(await fetchMetadata(api + endpoint, fetcher));
  if (!release.success || !release.data.tag_name.startsWith(tagPrefix))
    throw new Error("Expected a published stable release");
  const tag = release.data.tag_name;
  if (exact && tag !== tagPrefix + installedVersion)
    throw new Error("Mismatched historical release tag");
  const offeredVersion = tag.slice(tagPrefix.length);
  if (compareAgentVersion(offeredVersion, offeredVersion) !== "same_as_server")
    throw new Error("Expected a published stable release");
  const comparison = compareAgentVersion(installedVersion, offeredVersion);
  if (comparison === "newer_than_server") throw new Error("Refusing an agent downgrade");
  const filename = runtime
    ? "ssh-mcp-pro-agent-" + offeredVersion + ".mjs"
    : "ssh-mcp-pro-" + offeredVersion + ".tgz";
  const asset = selectReleaseAsset(release.data.assets, filename, runtime);
  const source = tagSchema.safeParse(await fetchMetadata(api + "/git/ref/tags/" + tag, fetcher));
  if (!source.success || source.data.ref !== "refs/tags/" + tag)
    throw new Error("Invalid release source commit");
  return {
    installedVersion,
    offeredVersion,
    tag,
    status: comparison === "same_as_server" ? ("current" as const) : ("available" as const),
    sourceSha: source.data.object.sha,
    filename,
    ...asset,
  };
}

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

/** Retain a verified newer runtime alongside the enrolled device, without activation. */
export async function stageAgentRuntimeUpdate(
  configPath: string,
  installedVersion: string,
  fetcher: typeof fetch = fetch,
  verify: typeof verifyPublicReleaseAttestation = verifyPublicReleaseAttestation,
) {
  const candidate = await discoverRelease(installedVersion, fetcher, true);
  if (candidate.status === "current") throw new Error("Agent is already current");
  const bytes = await fetchGitHubReleaseAsset(
    candidate.tag,
    candidate.filename,
    candidate.size,
    fetcher,
  );
  const staged = await retainVerifiedRuntime(
    configPath,
    candidate,
    bytes,
    (file, sha256, sourceSha) => verify(file, sha256, sourceSha, fetcher),
  );
  return { ...staged, runtimeProvenance: "verified" as const };
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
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
  const tools = createLinuxReconstructionTools();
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
            systemGhAttestationCommand,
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

export async function runAgentUpdateCommand(
  argv: string[],
  installedVersion: string,
  configPath: string,
) {
  if (argv[1] === "verify-legacy" || argv[1] === "reconstruct-legacy") {
    if (argv.length !== 3 || !argv[2])
      throw new Error(
        "Usage: ssh-mcp-pro-agent update verify-legacy|reconstruct-legacy VERSION (no activation)",
      );
    return argv[1] === "verify-legacy"
      ? verifyLegacyRelease(argv[2])
      : reconstructLegacyRelease(configPath, argv[2]);
  }
  if (argv[1] === "migrate-systemd") {
    if (argv.length !== 7 || argv[2] !== "--maintenance")
      throw new Error(
        "Usage: ssh-mcp-pro-agent update migrate-systemd --maintenance DEVICE VERSION SHA256 SOURCE_SHA",
      );
    const { deviceId, baseline } = parseSupervisorArguments(argv.slice(3), "migrate-systemd");
    return migrateSystemdUserService(configPath, deviceId, baseline);
  }
  return runSimpleUpdateCommand(argv, installedVersion, configPath);
}

async function runSimpleUpdateCommand(
  argv: string[],
  installedVersion: string,
  configPath: string,
) {
  if (argv.length !== 2)
    throw new Error(
      "Usage: ssh-mcp-pro-agent update check|verify|verify-runtime|stage|prepare-migration|migration-status|inspect-systemd|backup-systemd|reconstruction-status (no activation)",
    );
  switch (argv[1]) {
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
    case "reconstruction-status":
      return verifyReconstructedLegacy(configPath);
    case "backup-systemd":
      return backupSystemdMigration(configPath);
    case "inspect-systemd":
      return inspectSystemdMigration(configPath);
    case "migration-status": {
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
    default:
      throw new Error(
        "Usage: ssh-mcp-pro-agent update check|verify|verify-runtime|stage|prepare-migration|migration-status|inspect-systemd|backup-systemd|reconstruction-status (no activation)",
      );
  }
}
