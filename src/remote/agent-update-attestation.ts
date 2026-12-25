import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { fetchBounded, ReleaseSourceUnavailableError } from "./agent-update-http.js";

const repository = "oaslananka/ssh-mcp-pro";
const repositoryId = "1283304039";
const ownerId = "285490571";
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const commit = z.string().regex(/^[a-f0-9]{40}$/u);
const attestationResponse = z.object({
  attestations: z
    .array(z.object({ bundle: z.record(z.string(), z.unknown()) }))
    .min(1)
    .max(30),
});
const verificationResponse = z
  .array(
    z.object({
      verificationResult: z.object({
        signature: z.object({
          certificate: z.object({
            sourceRepositoryIdentifier: z.string(),
            sourceRepositoryOwnerIdentifier: z.string(),
          }),
        }),
      }),
    }),
  )
  .min(1);

const evidenceSchema = z.strictObject({
  schema: z.literal(1),
  sha256: digest,
  sourceSha: commit,
  roots: z
    .string()
    .min(1)
    .max(4 * 1024 * 1024),
  bundles: z
    .string()
    .min(1)
    .max(2 * 1024 * 1024),
});
export type ReleaseAttestationEvidence = z.infer<typeof evidenceSchema>;
export type AttestationCommand = (args: string[], env: NodeJS.ProcessEnv) => Promise<string>;

function isolatedEnvironment(directory: string): NodeJS.ProcessEnv {
  // Do not inherit tokens, credential helpers, debug settings or alternate GitHub hosts.
  const env: NodeJS.ProcessEnv = {};
  for (const name of [
    "PATH",
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
  ]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return {
    ...env,
    GH_CONFIG_DIR: directory,
    GH_HOST: "github.com",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
    // Telemetry detaches a `gh send-telemetry` child that outlives gh and stays
    // in the supervisor's cgroup, which then fails containment.
    GH_TELEMETRY: "false",
    DO_NOT_TRACK: "true",
  };
}

const runCommand: AttestationCommand = async (args, env) => {
  const { stdout } = await promisify(execFile)("gh", args, {
    env,
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
};

async function inIsolatedDirectory<T>(
  operation: (directory: string, env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "ssh-mcp-attestation-"));
  try {
    return await operation(directory, isolatedEnvironment(directory));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** A cheap local question before any download: is there a GitHub CLI that can
 * verify attestations? A missing or too old one fails here. */
export async function assertAttestationSupport(
  command: AttestationCommand = runCommand,
): Promise<void> {
  await inIsolatedDirectory((_directory, env) => command(["attestation", "verify", "--help"], env));
}

async function verifyEvidence(
  filename: string,
  evidence: ReleaseAttestationEvidence,
  directory: string,
  env: NodeJS.ProcessEnv,
  command: AttestationCommand,
): Promise<void> {
  const bundlePath = join(directory, "bundle.jsonl");
  const rootPath = join(directory, "trusted-root.jsonl");
  await writeFile(rootPath, evidence.roots, { flag: "wx", mode: 0o600 });
  await writeFile(bundlePath, evidence.bundles, { flag: "wx", mode: 0o600 });
  const result = verificationResponse.safeParse(
    JSON.parse(
      await command(
        [
          "attestation",
          "verify",
          filename,
          "--repo",
          repository,
          "--bundle",
          bundlePath,
          "--custom-trusted-root",
          rootPath,
          "--signer-workflow",
          repository + "/.github/workflows/release.yml",
          "--source-digest",
          evidence.sourceSha,
          "--source-ref",
          "refs/heads/main",
          "--deny-self-hosted-runners",
          "--predicate-type",
          "https://slsa.dev/provenance/v1",
          "--format",
          "json",
        ],
        env,
      ),
    ),
  );
  if (
    !result.success ||
    !result.data.some(({ verificationResult }) => {
      const cert = verificationResult.signature.certificate;
      return (
        cert.sourceRepositoryIdentifier === repositoryId &&
        cert.sourceRepositoryOwnerIdentifier === ownerId
      );
    })
  )
    throw new Error("Verified attestation does not match the trusted repository identity");
}

/** Obtain fresh independent TUF roots and public attestations, then verify.
 * The local OS must already trust its installed GitHub CLI executable.
 * The returned evidence is for protected local retention, never remote input.
 */
export async function captureVerifiedReleaseAttestation(
  filename: string,
  sha256: string,
  sourceSha: string,
  fetcher: typeof fetch = fetch,
  command: AttestationCommand = runCommand,
): Promise<ReleaseAttestationEvidence> {
  const subject = digest.parse(sha256);
  const source = commit.parse(sourceSha);
  const url = "https://api.github.com/repos/" + repository + "/attestations/sha256:" + subject;
  const response = attestationResponse.safeParse(
    JSON.parse((await fetchBounded(url, 2 * 1024 * 1024, fetcher)).toString("utf8")),
  );
  if (!response.success) throw new Error("Missing or invalid public release attestations");
  return inIsolatedDirectory(async (directory, env) => {
    const roots = await command(["attestation", "trusted-root"], env).catch((error: unknown) => {
      // A missing gh is a local fault; a gh that ran and failed got no roots.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
      throw new ReleaseSourceUnavailableError("Independent trusted root acquisition failed", {
        cause: error,
      });
    });
    if (!roots.trim()) throw new Error("Independent trusted root acquisition failed");
    const evidence = evidenceSchema.parse({
      schema: 1,
      sha256: subject,
      sourceSha: source,
      roots,
      bundles:
        response.data.attestations.map((entry) => JSON.stringify(entry.bundle)).join("\n") + "\n",
    });
    await verifyEvidence(filename, evidence, directory, env, command);
    return evidence;
  });
}

export async function verifyPublicReleaseAttestation(
  filename: string,
  sha256: string,
  sourceSha: string,
  fetcher: typeof fetch = fetch,
  command: AttestationCommand = runCommand,
): Promise<void> {
  await captureVerifiedReleaseAttestation(filename, sha256, sourceSha, fetcher, command);
}

/** Offline replay requires evidence previously acquired and stored by the
 * trusted local supervisor. Never accept a root supplied with a release.
 * Historical verification cannot detect revocations since root acquisition.
 */
export async function verifyRetainedReleaseAttestation(
  filename: string,
  sha256: string,
  sourceSha: string,
  retained: unknown,
  command: AttestationCommand = runCommand,
): Promise<void> {
  const evidence = retainedEvidence(sha256, sourceSha, retained);
  await inIsolatedDirectory((directory, env) =>
    verifyEvidence(filename, evidence, directory, env, command),
  );
}

function retainedEvidence(sha256: string, sourceSha: string, retained: unknown) {
  const evidence = evidenceSchema.parse(retained);
  if (evidence.sha256 !== digest.parse(sha256) || evidence.sourceSha !== commit.parse(sourceSha))
    throw new Error("Retained attestation identity does not match the runtime");
  return evidence;
}

/** Explicit online maintenance only. The caller must first establish the
 * immutable retained backup and its authorization. Reacquire independent
 * proof for exactly the same artifact and source, without modifying the
 * historical evidence. Never use this during offline replay or rollback. */
export async function refreshVerifiedReleaseAttestation(
  filename: string,
  sha256: string,
  sourceSha: string,
  retained: unknown,
  fetcher: typeof fetch = fetch,
  command: AttestationCommand = runCommand,
): Promise<ReleaseAttestationEvidence> {
  retainedEvidence(sha256, sourceSha, retained);
  return captureVerifiedReleaseAttestation(filename, sha256, sourceSha, fetcher, command);
}
