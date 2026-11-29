import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { compareAgentVersion } from "./package-version.js";

const repository = "oaslananka/ssh-mcp-pro";
const api = "https://api.github.com/repos/oaslananka/ssh-mcp-pro";
const registry = "https://registry.npmjs.org/ssh-mcp-pro";
const tagPrefix = "ssh-mcp-pro-v";
const maxMetadata = 2 * 1024 * 1024;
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

async function fetchBounded(url: string, limit: number, fetcher: typeof fetch): Promise<Buffer> {
  const response = await fetcher(url, {
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: {
      "User-Agent": "ssh-mcp-pro-agent-update",
      Accept: "application/json, application/octet-stream",
    },
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Update source unavailable (HTTP " + response.status + ")");
  }
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) > limit) {
    await response.body.cancel();
    throw new Error("Update response exceeds the permitted size");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error("Update response exceeds the permitted size");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  } finally {
    reader.releaseLock();
  }
}

async function fetchMetadata(url: string, fetcher: typeof fetch): Promise<unknown> {
  return JSON.parse((await fetchBounded(url, maxMetadata, fetcher)).toString("utf8")) as unknown;
}

function selectReleaseAsset(assets: z.infer<typeof releaseSchema>["assets"], filename: string) {
  const matchingAssets = assets.filter((asset) => asset.name === filename);
  const asset = matchingAssets[0];
  if (
    matchingAssets.length !== 1 ||
    !asset?.digest ||
    !sha256Digest.test(asset.digest) ||
    asset.size > maxPackage
  ) {
    throw new Error("Missing or invalid release asset digest/size");
  }
  return { size: asset.size, sha256: asset.digest.slice("sha256:".length) };
}

export async function checkAgentUpdate(installedVersion: string, fetcher: typeof fetch = fetch) {
  if (compareAgentVersion(installedVersion, installedVersion) !== "same_as_server")
    throw new Error("Unknown or non-stable installed agent version");
  const release = releaseSchema.safeParse(await fetchMetadata(api + "/releases/latest", fetcher));
  if (!release.success || !release.data.tag_name.startsWith(tagPrefix))
    throw new Error("Expected a published stable release");
  const tag = release.data.tag_name;
  const offeredVersion = tag.slice(tagPrefix.length);
  if (compareAgentVersion(offeredVersion, offeredVersion) !== "same_as_server")
    throw new Error("Expected a published stable release");
  const comparison = compareAgentVersion(installedVersion, offeredVersion);
  if (comparison === "newer_than_server") throw new Error("Refusing an agent downgrade");
  const filename = "ssh-mcp-pro-" + offeredVersion + ".tgz";
  const asset = selectReleaseAsset(release.data.assets, filename);
  const source = tagSchema.safeParse(await fetchMetadata(api + "/git/ref/tags/" + tag, fetcher));
  if (!source.success || source.data.ref !== "refs/tags/" + tag)
    throw new Error("Invalid release source commit");
  const npm = npmSchema.safeParse(await fetchMetadata(registry + "/" + offeredVersion, fetcher));
  const tarballUrl = registry + "/-/" + filename;
  if (!npm.success || npm.data.version !== offeredVersion || npm.data.dist.tarball !== tarballUrl) {
    throw new Error("Invalid npm package metadata");
  }
  return {
    installedVersion,
    offeredVersion,
    status: comparison === "same_as_server" ? ("current" as const) : ("available" as const),
    sourceSha: source.data.object.sha,
    filename,
    ...asset,
    integrity: npm.data.dist.integrity,
    tarballUrl,
    packageProvenance: "not_verified" as const,
    activation: "not_performed" as const,
  };
}

async function runProvenanceVerifier(args: string[]): Promise<void> {
  // Local operator preflight only: never invoked by a remotely supplied command.
  // No shell, user-provided arguments, or automatic installation of GitHub CLI.
  await promisify(execFile)("gh", args, {
    timeout: 60_000,
    windowsHide: true,
    env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" },
    maxBuffer: 1024 * 1024,
  });
}

export async function verifyAgentUpdate(
  installedVersion: string,
  fetcher: typeof fetch = fetch,
  verify: (args: string[]) => Promise<void> = runProvenanceVerifier,
) {
  const candidate = await checkAgentUpdate(installedVersion, fetcher);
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
      await verify([
        "attestation",
        "verify",
        filename,
        "--repo",
        repository,
        "--signer-workflow",
        repository + "/.github/workflows/release.yml",
        "--source-digest",
        candidate.sourceSha,
        "--source-ref",
        "refs/heads/main",
        "--deny-self-hosted-runners",
        "--predicate-type",
        "https://slsa.dev/provenance/v1",
      ]);
    } catch {
      throw new Error(
        "Package provenance verification failed; check GitHub CLI installation, authentication, and release attestations",
      );
    }
    return { ...candidate, packageProvenance: "verified" as const };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
