import { assertWindowsOwnedTree } from "./agent-windows-tree-permissions.js";
import {
  captureRegistrySignatures,
  verifyRetainedRegistrySignatures,
  type RegistryReference,
} from "./agent-reconstruction-registry.js";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, lstatSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { compareAgentVersion } from "./package-version.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import {
  inspectReconstructedTree,
  reconstructedNodeName,
  retainReconstructedTree,
  readLegacyPrivateFile,
  syncLegacyDirectory,
} from "./agent-legacy-package-backup.js";
import type { ReleaseAttestationEvidence } from "./agent-update-attestation.js";

export type ReconstructionRunner = (
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
) => Promise<string>;
type Artifact = {
  version: string;
  sha256: string;
  integrity: string;
  sourceSha: string;
  bytes: Buffer;
  evidence: ReleaseAttestationEvidence;
};
export interface ReconstructionDependencies {
  acquire(version: string): Promise<Artifact>;
  npm: ReconstructionRunner;
  node: string;
  registryFetch?: typeof fetch;
}
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const integritySchema = z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/u);
const stable = z
  .string()
  .refine((version) => compareAgentVersion(version, version) === "same_as_server");
const referenceSchema = z.strictObject({
  version: stable,
  releaseSha256: digest,
  sourceSha: z.string().regex(/^[a-f0-9]{40}$/u),
  integrity: integritySchema,
});
const manifestSchema = referenceSchema.extend({
  schema: z.literal(1),
  layout: z.literal("reconstructed"),
  deviceId: z.string().min(1).max(256),
  enrollmentFingerprint: digest,
  lockSha256: digest,
  packageCount: z.number().int().min(1).max(2000),
  sha256: digest,
  files: z.number().int().positive().max(30_000),
  bytes: z
    .number()
    .int()
    .positive()
    .max(512 * 1024 * 1024),
});
type Manifest = z.infer<typeof manifestSchema>;
type Reference = z.infer<typeof referenceSchema>;
const lockEntry = z.object({
  version: z.string().max(128).optional(),
  name: z.string().max(256).optional(),
  resolved: z.string().max(2048).optional(),
  integrity: integritySchema.optional(),
  link: z.boolean().optional(),
  inBundle: z.boolean().optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
});
const lockSchema = z.object({
  lockfileVersion: z.literal(3),
  packages: z.record(z.string(), lockEntry),
});
const auditSchema = z.object({
  missing: z.array(z.unknown()).length(0),
  invalid: z.array(z.unknown()).length(0),
  verified: z.array(z.object({ name: z.string(), version: z.string() })).min(1),
});
const maxLock = 4 * 1024 * 1024;
const maxAudit = 16 * 1024 * 1024;
function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}
function assertFresh(parent: string): void {
  for (const path of ["legacy-reconstruction", "migration", "updates/supervisor"])
    if (exists(join(parent, path)))
      throw new Error("Existing reconstruction or migration state requires explicit recovery");
}
function packageName(key: string): string {
  const parts = key.split("/");
  let name = "";
  for (let i = 0; i < parts.length;) {
    if (parts[i++] !== "node_modules") throw new Error("Unsupported reconstruction lock path");
    const segment = parts[i++] ?? "";
    const valid = (value: string) => /^[a-z0-9][a-z0-9._-]{0,213}$/u.test(value);
    if (segment.startsWith("@")) {
      const tail = parts[i++] ?? "";
      if (!valid(segment.slice(1)) || !valid(tail))
        throw new Error("Invalid reconstruction lock package name");
      name = segment + "/" + tail;
    } else {
      if (!valid(segment)) throw new Error("Invalid reconstruction lock package name");
      name = segment;
    }
  }
  return name;
}
function checkRegistryEntry(key: string, entry: z.infer<typeof lockEntry>): RegistryReference {
  const name = packageName(key);
  const version = entry.version;
  if (
    !version ||
    !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.+-]+)?$/u.test(version) ||
    entry.link ||
    entry.inBundle ||
    (entry.name !== undefined && entry.name !== name) ||
    !entry.integrity ||
    entry.resolved !==
      "https://registry.npmjs.org/" + name + "/-/" + name.split("/").at(-1) + "-" + version + ".tgz"
  )
    throw new Error("Unsupported or untrusted reconstruction lock entry");
  return { name, version, integrity: entry.integrity, resolved: entry.resolved };
}
function validateLock(bytes: Buffer, ref: Reference) {
  const lock = lockSchema.safeParse(JSON.parse(bytes.toString("utf8")));
  if (!lock.success) throw new Error("Invalid reconstruction lock");
  const entries = lock.data.packages;
  const direct = entries["node_modules/ssh-mcp-pro"];
  const root = entries[""]?.dependencies;
  const count = Object.keys(entries).length - 1;
  if (
    !root ||
    Object.keys(root).length !== 1 ||
    root["ssh-mcp-pro"] !== ref.version ||
    direct?.version !== ref.version ||
    direct.integrity !== ref.integrity ||
    count < 1 ||
    count > 2000
  )
    throw new Error("Reconstruction lock does not match verified legacy release");
  const references: RegistryReference[] = [];
  for (const [key, entry] of Object.entries(entries))
    if (key) references.push(checkRegistryEntry(key, entry));
  return { count, references };
}
function validateArtifact(artifact: Artifact, version: string): Reference {
  const ref = referenceSchema.parse({
    version: artifact.version,
    releaseSha256: artifact.sha256,
    sourceSha: artifact.sourceSha,
    integrity: artifact.integrity,
  });
  if (
    ref.version !== version ||
    artifact.bytes.length < 1 ||
    artifact.bytes.length > 32 * 1024 * 1024 ||
    hash(artifact.bytes) !== ref.releaseSha256 ||
    "sha512-" + createHash("sha512").update(artifact.bytes).digest("base64") !== ref.integrity ||
    artifact.evidence.sha256 !== ref.releaseSha256 ||
    artifact.evidence.sourceSha !== ref.sourceSha
  )
    throw new Error("Verified legacy artifact identity mismatch");
  return ref;
}
function assertInstalledAgent(project: string, version: string, privatePath: boolean): void {
  const file = join(project, "node_modules", "ssh-mcp-pro", "package.json");
  const metadata = z
    .object({ name: z.literal("ssh-mcp-pro"), version: stable })
    .parse(JSON.parse(readLegacyPrivateFile(file, 1024 * 1024, privatePath).toString("utf8")));
  if (metadata.version !== version)
    throw new Error("Reconstructed agent version differs from verified release");
}

function writePrivate(path: string, value: string | Buffer): void {
  writeFileSync(path, value, { flag: "wx", mode: 0o600, flush: true });
}
function result(manifest: Manifest) {
  return {
    schema: manifest.schema,
    layout: manifest.layout,
    deviceId: manifest.deviceId,
    version: manifest.version,
    sourceSha: manifest.sourceSha,
    releaseSha256: manifest.releaseSha256,
    integrity: manifest.integrity,
    lockSha256: manifest.lockSha256,
    packageCount: manifest.packageCount,
    sha256: manifest.sha256,
    files: manifest.files,
    bytes: manifest.bytes,
    migration: "not_performed" as const,
    verification: "retained_integrity" as const,
  };
}
function readManifest(path: string): Manifest {
  return manifestSchema.parse(JSON.parse(readLegacyPrivateFile(path, 8192).toString("utf8")));
}
function readLock(path: string): Buffer {
  return readLegacyPrivateFile(path, maxLock, false);
}
const installFlags = [
  "--ignore-scripts",
  "--bin-links=false",
  "--allow-directory=none",
  "--allow-file=none",
  "--allow-git=none",
  "--allow-remote=none",
  "--no-audit",
  "--no-fund",
];
function validateAudit(output: string, version: string): void {
  const audit = auditSchema.safeParse(JSON.parse(output));
  if (
    !audit.success ||
    !audit.data.verified.some((entry) => entry.name === "ssh-mcp-pro" && entry.version === version)
  )
    throw new Error("Legacy reconstruction signature verification incomplete");
}
function createWorkspace(work: string, version: string) {
  const project = join(work, "project");
  const home = join(work, "home");
  mkdirSync(project, { mode: 0o700 });
  mkdirSync(home, { mode: 0o700 });
  const userconfig = join(work, "user.npmrc"),
    globalconfig = join(work, "global.npmrc");
  writePrivate(userconfig, "");
  writePrivate(globalconfig, "");
  writePrivate(
    join(project, "package.json"),
    JSON.stringify({
      name: "ssh-mcp-legacy-reconstruction",
      version: "1.0.0",
      private: true,
      dependencies: { "ssh-mcp-pro": version },
    }),
  );
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    TMPDIR: work,
    PATH: "/usr/bin:/bin",
    LC_ALL: "C",
    npm_config_userconfig: userconfig,
    npm_config_globalconfig: globalconfig,
    npm_config_cache: join(work, "cache"),
    npm_config_registry: "https://registry.npmjs.org/",
    npm_config_fetch_retries: "0",
    npm_config_fetch_timeout: "20000",
    npm_config_update_notifier: "false",
    npm_config_umask: "0077",
  };
  return { project, env };
}
async function installVerifiedClosure(
  work: string,
  version: string,
  ref: Reference,
  npm: ReconstructionRunner,
  registryFetch: typeof fetch,
) {
  const { project, env } = createWorkspace(work, version);
  await npm(["install", "--package-lock-only", ...installFlags], project, env);
  const lock = readLock(join(project, "package-lock.json"));
  const { count, references } = validateLock(lock, ref);
  const registryReceipt = await captureRegistrySignatures(references, registryFetch);
  await npm(["ci", ...installFlags], project, env);
  if (!lock.equals(readLock(join(project, "package-lock.json"))))
    throw new Error("Reconstruction lock changed during installation");
  assertInstalledAgent(project, version, false);
  const audit = await npm(
    ["audit", "signatures", "--json", "--include-attestations", "--ignore-scripts"],
    project,
    env,
  );
  if (Buffer.byteLength(audit) > maxAudit)
    throw new Error("Reconstruction signature evidence exceeds size limit");
  validateAudit(audit, version);
  if (!lock.equals(readLock(join(project, "package-lock.json"))))
    throw new Error("Reconstruction lock changed during verification");
  return { project, lock, count, audit, registryReceipt };
}

/** Build a fresh dependency closure from a verified historical archive.
 * No legacy installation, unit, enrollment or supervisor state is changed.
 * The private retained tree is a reconstruction, not an exact legacy backup. */
export async function prepareReconstructedLegacy(
  configPath: string,
  version: string,
  deps: ReconstructionDependencies,
) {
  stable.parse(version);
  const config = resolve(configPath);
  const parent = dirname(config);
  assertPrivateSupervisorPaths([
    { path: parent, kind: "directory" },
    { path: config, kind: "file" },
  ]);
  const enrolled = readSupervisorEnrollment(config);
  assertFresh(parent);
  const work = mkdtempSync(join(parent, ".reconstruction-"));
  try {
    const artifact = await deps.acquire(version);
    const ref = validateArtifact(artifact, version);
    const { project, lock, count, audit, registryReceipt } = await installVerifiedClosure(
      work,
      version,
      ref,
      deps.npm,
      deps.registryFetch ?? fetch,
    );
    writePrivate(join(project, "release.tgz"), artifact.bytes);
    writePrivate(join(project, "release-attestation.json"), JSON.stringify(artifact.evidence));
    writePrivate(join(project, "signature-audit.json"), audit);
    writePrivate(join(project, "registry-signatures.json"), JSON.stringify(registryReceipt));
    assertFresh(parent);
    if (readSupervisorEnrollment(config, enrolled.deviceId).fingerprint !== enrolled.fingerprint)
      throw new Error("Enrollment changed during legacy reconstruction");
    const target = join(parent, "legacy-reconstruction");
    const inventory = retainReconstructedTree(target, deps.node, project);
    const manifest = manifestSchema.parse({
      ...ref,
      schema: 1,
      layout: "reconstructed",
      deviceId: enrolled.deviceId,
      enrollmentFingerprint: enrolled.fingerprint,
      lockSha256: hash(lock),
      packageCount: count,
      ...inventory,
    });
    writePrivate(join(target, "manifest.json"), JSON.stringify(manifest));
    syncLegacyDirectory(target);
    syncLegacyDirectory(parent);
    return verifyReconstructedLegacy(config);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function verifyReconstructedLegacy(configPath: string) {
  const config = resolve(configPath);
  const parent = dirname(config);
  const target = join(parent, "legacy-reconstruction");
  const path = join(target, "manifest.json");
  assertPrivateSupervisorPaths([
    { path: parent, kind: "directory" },
    { path: config, kind: "file" },
    { path: target, kind: "directory" },
    { path, kind: "file" },
  ]);
  const enrolled = readSupervisorEnrollment(config);
  const manifest = readManifest(path);
  if (
    readdirSync(target).sort().join(",") !==
    ["manifest.json", reconstructedNodeName, "package"].join(",")
  )
    throw new Error("Legacy reconstruction integrity mismatch");
  if (
    enrolled.deviceId !== manifest.deviceId ||
    enrolled.fingerprint !== manifest.enrollmentFingerprint
  )
    throw new Error("Reconstruction enrollment binding mismatch");
  if (process.platform === "win32") assertWindowsOwnedTree(target, "private");
  const inventory = inspectReconstructedTree(target);
  if (
    inventory.sha256 !== manifest.sha256 ||
    inventory.bytes !== manifest.bytes ||
    inventory.files !== manifest.files
  )
    throw new Error("Legacy reconstruction integrity mismatch");
  const project = join(target, "package");
  assertInstalledAgent(project, manifest.version, true);
  const lock = readLegacyPrivateFile(join(project, "package-lock.json"), maxLock);
  const { count, references } = validateLock(lock, manifest);
  if (
    hash(lock) !== manifest.lockSha256 ||
    count !== manifest.packageCount ||
    hash(readLegacyPrivateFile(join(project, "release.tgz"), 32 * 1024 * 1024)) !==
      manifest.releaseSha256
  )
    throw new Error("Legacy reconstruction integrity mismatch");
  verifyRetainedRegistrySignatures(
    JSON.parse(
      readLegacyPrivateFile(join(project, "registry-signatures.json"), maxLock).toString("utf8"),
    ),
    references,
  );
  validateAudit(
    readLegacyPrivateFile(join(project, "signature-audit.json"), maxAudit).toString("utf8"),
    manifest.version,
  );
  return result(manifest);
}
