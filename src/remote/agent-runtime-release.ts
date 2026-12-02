import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { compareAgentVersion } from "./package-version.js";
import { fetchMetadata, fetchGitHubReleaseAsset } from "./agent-update-http.js";
import { verifyPublicReleaseAttestation } from "./agent-update-attestation.js";
import { retainVerifiedRuntime, inspectStagedRuntime } from "./agent-update-stage.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
const api = "https://api.github.com/repos/oaslananka/ssh-mcp-pro";
const tagPrefix = "ssh-mcp-pro-v";
const maxPackage = 32 * 1024 * 1024;
const sha256Digest = /^sha256:[a-f0-9]{64}$/u;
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

export async function discoverRelease(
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
    publishedAt: release.data.published_at,
    filename,
    ...asset,
  };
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
  return retainReleaseCandidate(configPath, candidate, fetcher, verify);
}

async function retainReleaseCandidate(
  configPath: string,
  candidate: Awaited<ReturnType<typeof discoverRelease>>,
  fetcher: typeof fetch,
  verify: typeof verifyPublicReleaseAttestation,
  requireEmbeddedVersion = false,
) {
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
    requireEmbeddedVersion,
  );
  return { ...staged, runtimeProvenance: "verified" as const };
}

/** Owner-opted-in devices enter deterministic release waves. No new service,
 * device identifier disclosure or randomized retries. Manual staging is unaffected.
 * Local clock and trusted release publication metadata determine eligibility;
 * this is not a telemetry-driven fleet stop mechanism. */
export function automaticRolloutEligible(
  deviceId: string,
  release: { offeredVersion: string; publishedAt: string },
  now = Date.now(),
): boolean {
  const age = now - Date.parse(release.publishedAt);
  if (!Number.isFinite(age) || age < 0) return false;
  const day = 24 * 60 * 60 * 1000;
  if (age >= 2 * day) return true;
  const fraction = age < day ? 0.1 : 0.5;
  const bucket =
    createHash("sha256")
      .update(JSON.stringify([deviceId, release.offeredVersion]))
      .digest()
      .readUInt32BE(0) / 0x100000000;
  return bucket < fraction;
}

/** A stable offer is selected before downloading. Failed exact candidates
 * are not retried automatically; a newer release may still be offered. */
export async function stageAutomaticRuntime(
  configPath: string,
  installedVersion: string,
  failed: { version: string; sha256: string; sourceSha: string } | undefined,
  deviceId: string,
  fetcher: typeof fetch = fetch,
  verify: typeof verifyPublicReleaseAttestation = verifyPublicReleaseAttestation,
) {
  const config = resolve(configPath);
  assertPrivateSupervisorPaths([
    { path: dirname(config), kind: "directory" },
    { path: config, kind: "file" },
  ]);
  const candidate = await discoverRelease(installedVersion, fetcher, true);
  if (candidate.status === "current") return null;
  if (failed?.version === candidate.offeredVersion) return null;
  if (!automaticRolloutEligible(deviceId, candidate)) return null;
  const directory = join(dirname(resolve(configPath)), "updates", candidate.offeredVersion);
  if (pathExists(directory)) {
    const staged = await inspectStagedRuntime(configPath, candidate.offeredVersion, true);
    if (staged.sha256 !== candidate.sha256 || staged.sourceSha !== candidate.sourceSha)
      throw new Error("Existing automatic update stage conflicts with release");
    await verify(staged.runtimePath, staged.sha256, staged.sourceSha, fetcher);
    return staged;
  }
  return retainReleaseCandidate(configPath, candidate, fetcher, verify, true);
}

export function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}
