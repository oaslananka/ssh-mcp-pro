import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { compareAgentVersion } from "./package-version.js";
import { verifyPublicReleaseAttestation } from "./agent-update-attestation.js";

const maxRuntimeBytes = 32 * 1024 * 1024;
const manifestSchema = z.object({
  version: z
    .string()
    .refine(
      (value) => compareAgentVersion(value, value) === "same_as_server",
      "Invalid runtime version",
    ),
  sourceSha: z.string().regex(/^[a-f0-9]{40}$/u),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  size: z.number().int().positive().max(maxRuntimeBytes),
});
type Manifest = z.infer<typeof manifestSchema>;
type Candidate = Omit<Manifest, "version"> & { offeredVersion: string };
type Verifier = typeof verifyPublicReleaseAttestation;

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function checkDirectory(directory: string, privateDirectory: boolean): Promise<void> {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error("Update path must be a real directory");
  if (
    privateDirectory &&
    process.platform !== "win32" &&
    (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
  ) {
    throw new Error("Update directory must be private to the device user");
  }
}

async function updateRoot(configPath: string, create: boolean): Promise<string> {
  const config = await lstat(configPath);
  if (!config.isFile() || config.isSymbolicLink())
    throw new Error("Expected an existing local agent configuration file");
  const parent = dirname(configPath);
  await checkDirectory(parent, false);
  const parentInfo = await lstat(parent);
  if (
    process.platform !== "win32" &&
    (parentInfo.uid !== process.getuid?.() || (parentInfo.mode & 0o022) !== 0)
  )
    throw new Error("Agent configuration directory is not owner controlled");
  const root = join(parent, "updates");
  if (create) {
    try {
      await mkdir(root, { mode: 0o700 });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  }
  await checkDirectory(root, true);
  return root;
}

function validateVersion(version: string): void {
  if (compareAgentVersion(version, version) !== "same_as_server")
    throw new Error("Invalid runtime version");
}

function checkBytes(manifest: Manifest, bytes: Buffer): void {
  if (
    bytes.length !== manifest.size ||
    createHash("sha256").update(bytes).digest("hex") !== manifest.sha256
  )
    throw new Error("Staged runtime integrity mismatch");
}

async function validateOpenedFile(
  handle: FileHandle,
  file: string,
  limit: number,
): Promise<number> {
  const opened = await handle.stat();
  if (!opened.isFile() || opened.size > limit) throw new Error("Invalid staged runtime file");
  // Open first, validate the opened descriptor, then compare the directory entry.
  // No second pathname-based open occurs after this validation.
  const entry = await lstat(file);
  if (!entry.isFile() || entry.dev !== opened.dev || entry.ino !== opened.ino)
    throw new Error("Staged runtime file changed while opening");
  if (
    process.platform !== "win32" &&
    (opened.uid !== process.getuid?.() || (opened.mode & 0o077) !== 0)
  )
    throw new Error("Staged runtime file must be private to the device user");
  return opened.size;
}

async function readBoundedHandle(handle: FileHandle, size: number, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of handle.createReadStream({ autoClose: false, start: 0, end: limit })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += bytes.length;
    if (total > limit) throw new Error("Staged runtime file exceeds permitted size");
    chunks.push(bytes);
  }
  if (total !== size) throw new Error("Staged runtime file changed while reading");
  return Buffer.concat(chunks, total);
}

async function readRegularFile(file: string, limit: number): Promise<Buffer> {
  const flags =
    process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(file, flags);
  try {
    return await readBoundedHandle(handle, await validateOpenedFile(handle, file, limit), limit);
  } finally {
    await handle.close();
  }
}

async function durableWrite(file: string, data: Buffer | string): Promise<void> {
  const handle = await open(file, "wx", 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(directory: string): Promise<void> {
  // Windows does not expose directory fsync through Node. File contents are flushed;
  // the next read still requires complete metadata, matching bytes and provenance.
  if (process.platform === "win32") return;
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function checkEmbeddedVersion(bytes: Buffer, version: string): void {
  const expected = Buffer.from(
    "#!/usr/bin/env node\n// ssh-mcp-pro-agent-runtime-version: " + version + "\n",
    "utf8",
  );
  if (!bytes.subarray(0, expected.length).equals(expected))
    throw new Error("Runtime embedded version does not match selected version");
}

async function inspectStaged(directory: string, version: string, requireEmbeddedVersion = false) {
  await checkDirectory(directory, true);
  const manifest = manifestSchema.parse(
    JSON.parse((await readRegularFile(join(directory, "manifest.json"), 4096)).toString("utf8")),
  );
  if (manifest.version !== version) throw new Error("Staged runtime version mismatch");
  const runtimePath = join(directory, "agent.mjs");
  const bytes = await readRegularFile(runtimePath, maxRuntimeBytes);
  checkBytes(manifest, bytes);
  if (requireEmbeddedVersion) checkEmbeddedVersion(bytes, version);
  return { ...manifest, runtimePath, activation: "not_performed" as const };
}

/** Local identity and byte check, not provenance verification. Only use as a
 * final pre-launch check after independently verifying the exact reference. */
export async function inspectStagedRuntime(
  configPath: string,
  version: string,
  requireEmbeddedVersion = false,
) {
  validateVersion(version);
  const root = await updateRoot(configPath, false);
  return inspectStaged(join(root, version), version, requireEmbeddedVersion);
}

export async function readStagedRuntime(
  configPath: string,
  version: string,
  verify: Verifier = verifyPublicReleaseAttestation,
  requireEmbeddedVersion = false,
) {
  const staged = await inspectStagedRuntime(configPath, version, requireEmbeddedVersion);
  // A local manifest is not a signature. Recheck provenance whenever the stage is used.
  await verify(staged.runtimePath, staged.sha256, staged.sourceSha);
  checkBytes(staged, await readRegularFile(staged.runtimePath, maxRuntimeBytes));
  return staged;
}

export async function retainVerifiedRuntime(
  configPath: string,
  candidate: Candidate,
  bytes: Buffer,
  verify: Verifier = verifyPublicReleaseAttestation,
  requireEmbeddedVersion = false,
) {
  validateVersion(candidate.offeredVersion);
  const manifest = manifestSchema.parse({ ...candidate, version: candidate.offeredVersion });
  checkBytes(manifest, bytes);
  if (requireEmbeddedVersion) checkEmbeddedVersion(bytes, manifest.version);
  const root = await updateRoot(configPath, true);
  const finalPath = join(root, manifest.version);
  try {
    const existing = await inspectStaged(finalPath, manifest.version, requireEmbeddedVersion);
    if (existing.sha256 !== manifest.sha256 || existing.sourceSha !== manifest.sourceSha)
      throw new Error("Staged runtime conflict; existing version will not be overwritten");
    await verify(existing.runtimePath, existing.sha256, existing.sourceSha);
    checkBytes(existing, await readRegularFile(existing.runtimePath, maxRuntimeBytes));
    return existing;
  } catch (error) {
    if (!isMissing(error)) throw error;
    // Missing files inside an existing directory are not a license to overwrite it.
    try {
      await lstat(finalPath);
      throw new Error("Incomplete staged runtime conflict");
    } catch (existingError) {
      if (!isMissing(existingError)) throw existingError;
    }
  }
  const pending = await mkdtemp(join(root, ".pending-"));
  try {
    const runtimePath = join(pending, "agent.mjs");
    await durableWrite(runtimePath, bytes);
    await verify(runtimePath, manifest.sha256, manifest.sourceSha);
    checkBytes(manifest, await readRegularFile(runtimePath, maxRuntimeBytes));
    await durableWrite(join(pending, "manifest.json"), JSON.stringify(manifest) + "\n");
    await syncDirectory(pending);
    // Publish only the complete verified directory. A concurrent nonempty stage
    // cannot be replaced by rename. The old installed runtime is never touched.
    await rename(pending, finalPath);
    await syncDirectory(root);
    return {
      ...manifest,
      runtimePath: join(finalPath, "agent.mjs"),
      activation: "not_performed" as const,
    };
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
}
