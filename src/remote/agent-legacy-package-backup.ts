import { createHash } from "node:crypto";
import {
  type Stats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  writeSync,
  fsyncSync,
  readlinkSync,
  realpathSync,
  readdirSync,
  symlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { compareAgentVersion } from "./package-version.js";

const maxFiles = 30_000;
const maxBytes = 512 * 1024 * 1024;
const maxFile = 256 * 1024 * 1024;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const bindingSchema = z.strictObject({
  deviceId: z.string().min(1).max(256),
  enrollmentFingerprint: digest,
  definitionSha256: digest,
});
type Binding = z.infer<typeof bindingSchema>;
const manifestSchema = z.strictObject({
  schema: z.literal(1),
  binding: bindingSchema,
  version: z.string().max(128),
  sha256: digest,
  files: z.number().int().positive().max(maxFiles),
  bytes: z.number().int().positive().max(maxBytes),
});
type Manifest = z.infer<typeof manifestSchema>;

function ownerControlled(info: Stats, privatePath: boolean): void {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const owners = privatePath ? [uid] : [0, uid];
  if (!owners.includes(info.uid) || (info.mode & (privatePath ? 0o077 : 0o022)) !== 0)
    throw new Error("Legacy backup path is not owner controlled");
}

function canonicalDirectory(path: string, privatePath: boolean): void {
  const info = lstatSync(path);
  if (!info.isDirectory() || realpathSync(path) !== path)
    throw new Error("Legacy backup requires a real directory");
  ownerControlled(info, privatePath);
}

function readFlags(): number {
  return (
    constants.O_RDONLY |
    (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
  );
}
function checkOpened(path: string, fd: number, limit: number, privatePath: boolean) {
  const info = fstatSync(fd);
  const entry = lstatSync(path);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.size > limit ||
    entry.dev !== info.dev ||
    entry.ino !== info.ino ||
    !entry.isFile()
  )
    throw new Error("Invalid legacy backup file");
  ownerControlled(info, privatePath);
  return info;
}
function readBounded(path: string, limit: number, privatePath: boolean): Buffer {
  const fd = openSync(path, readFlags());
  try {
    const info = checkOpened(path, fd, limit, privatePath);
    const buffer = Buffer.alloc(info.size + 1);
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    if (count !== info.size) throw new Error("Legacy backup file changed");
    return buffer.subarray(0, count);
  } finally {
    closeSync(fd);
  }
}

function syncDirectory(path: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

type Inventory = {
  hash: ReturnType<typeof createHash>;
  files: number;
  bytes: number;
  entries: number;
};
function addEntry(inventory: Inventory, entry: unknown): void {
  if (++inventory.entries > maxFiles) throw new Error("Legacy backup entry limit exceeded");
  inventory.hash.update(JSON.stringify(entry) + "\n");
}
function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const count = writeSync(fd, bytes, offset, bytes.length - offset);
    if (count < 1) throw new Error("Cannot write legacy backup");
    offset += count;
  }
}
function hashFile(
  source: string,
  dest: string | undefined,
  inventory: Inventory,
  name: string,
  privatePath: boolean,
): void {
  const input = openSync(source, readFlags());
  let output: number | undefined;
  try {
    const info = checkOpened(source, input, maxFile, privatePath);
    if (inventory.bytes + info.size > maxBytes)
      throw new Error("Legacy backup size limit exceeded");
    const executable = process.platform === "win32" ? false : (info.mode & 0o111) !== 0;
    if (dest) output = openSync(dest, "wx", executable ? 0o700 : 0o600);
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(Math.min(Math.max(info.size, 1), 1024 * 1024));
    let total = 0;
    for (;;) {
      const count = readSync(input, buffer, 0, buffer.length, null);
      if (count === 0) break;
      total += count;
      if (total > info.size) throw new Error("Legacy backup file grew");
      const chunk = buffer.subarray(0, count);
      hash.update(chunk);
      if (output !== undefined) writeAll(output, chunk);
    }
    if (total !== info.size || fstatSync(input).mtimeMs !== info.mtimeMs)
      throw new Error("Legacy backup file changed");
    if (output !== undefined) fsyncSync(output);
    inventory.files++;
    inventory.bytes += total;
    addEntry(inventory, [name, "file", executable, total, hash.digest("hex")]);
  } finally {
    if (output !== undefined) closeSync(output);
    closeSync(input);
  }
}
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}
function copyLink(
  root: string,
  path: string,
  destination: string | undefined,
  inventory: Inventory,
  name: string,
): void {
  const target = readlinkSync(path);
  if (
    isAbsolute(target) ||
    !inside(root, resolve(dirname(path), target)) ||
    !inside(root, realpathSync(path))
  )
    throw new Error("Unsupported external legacy package link");
  if (destination) symlinkSync(target, destination);
  addEntry(inventory, [name, "link", target]);
}
function walk(
  root: string,
  path: string,
  destination: string | undefined,
  inventory: Inventory,
  privatePath: boolean,
  depth = 0,
): void {
  if (depth > 64) throw new Error("Legacy backup directory nesting limit exceeded");
  canonicalDirectory(path, privatePath);
  if (destination) mkdirSync(destination, { mode: 0o700 });
  addEntry(inventory, [relative(root, path), "directory"]);
  for (const child of readdirSync(path).sort()) {
    const source = join(path, child);
    const dest = destination ? join(destination, child) : undefined;
    const name = relative(root, source);
    const info = lstatSync(source);
    if (info.isDirectory()) walk(root, source, dest, inventory, privatePath, depth + 1);
    else if (info.isFile()) hashFile(source, dest, inventory, name, privatePath);
    else if (info.isSymbolicLink()) copyLink(root, source, dest, inventory, name);
    else throw new Error("Unsupported legacy package entry");
  }
  if (destination) syncDirectory(destination);
}
function checkRunnableLayout(node: string, pkg: string, privatePath: boolean): void {
  for (const path of [node, join(pkg, "dist", "agent-bin.js")]) {
    const info = lstatSync(path);
    if (!info.isFile() || info.nlink !== 1 || realpathSync(path) !== path || info.size === 0)
      throw new Error("Invalid legacy executable or agent entry");
    ownerControlled(info, privatePath);
  }
  if (process.platform !== "win32" && (lstatSync(node).mode & 0o100) === 0)
    throw new Error("Legacy Node executable is not runnable by its owner");
}

function inventoryPackage(
  node: string,
  pkg: string,
  destination: string | undefined,
  privatePath: boolean,
  nodeName = "node",
) {
  const inventory: Inventory = { hash: createHash("sha256"), files: 0, bytes: 0, entries: 0 };
  hashFile(
    node,
    destination ? join(destination, nodeName) : undefined,
    inventory,
    nodeName,
    privatePath,
  );
  walk(pkg, pkg, destination ? join(destination, "package") : undefined, inventory, privatePath);
  return { sha256: inventory.hash.digest("hex"), files: inventory.files, bytes: inventory.bytes };
}
function readVersion(pkg: string, privatePath: boolean): string {
  const value = z
    .object({ name: z.literal("ssh-mcp-pro"), version: z.string().max(128) })
    .parse(
      JSON.parse(readBounded(join(pkg, "package.json"), 1024 * 1024, privatePath).toString("utf8")),
    );
  if (compareAgentVersion(value.version, value.version) !== "same_as_server")
    throw new Error("Invalid legacy package version");
  return value.version;
}
function sameBinding(a: Binding, b: Binding): boolean {
  return (
    a.deviceId === b.deviceId &&
    a.enrollmentFingerprint === b.enrollmentFingerprint &&
    a.definitionSha256 === b.definitionSha256
  );
}

/** Preserves the installed package tree and Node binary without executing them.
 * Only internal relative links are retained. The exclusive private directory
 * remains on interruption; a missing manifest is not a recoverable backup.
 * The installed runtime's trust boundary is the local OS owner, not a new
 * release attestation. OS shared libraries are not included.
 */
export function preserveLegacyPackage(
  destination: string,
  node: string,
  entry: string,
  binding: Binding,
): Manifest {
  const identity = bindingSchema.parse(binding);
  const pkg = dirname(dirname(entry));
  if (basename(pkg) !== "ssh-mcp-pro" || entry !== join(pkg, "dist", "agent-bin.js"))
    throw new Error("Unsupported legacy package entry");
  canonicalDirectory(pkg, false);
  checkRunnableLayout(node, pkg, false);
  canonicalDirectory(dirname(destination), true);
  if (realpathSync(node) !== node || inside(pkg, destination))
    throw new Error("Unsupported legacy backup location");
  const version = readVersion(pkg, false);
  try {
    mkdirSync(destination, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST")
      throw new Error("Existing legacy backup requires explicit recovery");
    throw error;
  }
  const copied = inventoryPackage(node, pkg, destination, false);
  const current = inventoryPackage(node, pkg, undefined, false);
  if (copied.sha256 !== current.sha256)
    throw new Error("Installed legacy package changed during backup");
  const manifest: Manifest = { schema: 1, binding: identity, version, ...copied };
  const fd = openSync(join(destination, "manifest.json"), "wx", 0o600);
  try {
    writeAll(fd, Buffer.from(JSON.stringify(manifest)));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectory(destination);
  syncDirectory(dirname(destination));
  return verifyLegacyPackage(destination, identity);
}

export function verifyLegacyPackage(destination: string, binding: Binding): Manifest {
  canonicalDirectory(destination, true);
  const manifest = manifestSchema.parse(
    JSON.parse(readBounded(join(destination, "manifest.json"), 8192, true).toString("utf8")),
  );
  if (!sameBinding(manifest.binding, bindingSchema.parse(binding)))
    throw new Error("Legacy backup binding mismatch");
  if (readdirSync(destination).sort().join(",") !== "manifest.json,node,package")
    throw new Error("Legacy backup integrity mismatch");
  const pkg = join(destination, "package");
  checkRunnableLayout(join(destination, "node"), pkg, true);
  const actual = inventoryPackage(join(destination, "node"), pkg, undefined, true);
  if (
    actual.sha256 !== manifest.sha256 ||
    actual.files !== manifest.files ||
    actual.bytes !== manifest.bytes ||
    readVersion(pkg, true) !== manifest.version
  )
    throw new Error("Legacy backup integrity mismatch");
  return manifest;
}

/** A rollback to the original unit is permitted only when its executable
 * tree still equals the protected copy. No implicit restoration or overwrite. */
export function verifyLegacySource(
  destination: string,
  node: string,
  entry: string,
  binding: Binding,
  expected: string,
): void {
  const manifest = verifyLegacyPackage(destination, binding);
  if (manifest.sha256 !== expected)
    throw new Error("Legacy backup digest differs from migration record");
  const pkg = dirname(dirname(entry));
  checkRunnableLayout(node, pkg, false);
  const actual = inventoryPackage(node, pkg, undefined, false);
  if (
    actual.sha256 !== manifest.sha256 ||
    actual.files !== manifest.files ||
    actual.bytes !== manifest.bytes ||
    readVersion(pkg, false) !== manifest.version
  )
    throw new Error("Original legacy package no longer matches the verified backup");
}

/** Retain a complete reconstructed npm project, not only the agent's package
 * subtree. Hoisted dependencies and evidence are part of the inventory. */
export const reconstructedNodeName = process.platform === "win32" ? "node.exe" : "node";

export function retainReconstructedTree(destination: string, node: string, project: string) {
  canonicalDirectory(dirname(destination), true);
  canonicalDirectory(project, false);
  checkRunnableLayout(node, join(project, "node_modules", "ssh-mcp-pro"), false);
  if (realpathSync(node) !== node || inside(project, destination))
    throw new Error("Unsupported reconstructed package location");
  try {
    mkdirSync(destination, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST")
      throw new Error("Existing reconstructed package requires explicit recovery");
    throw error;
  }
  const copied = inventoryPackage(node, project, destination, false, reconstructedNodeName);
  const current = inventoryPackage(node, project, undefined, false, reconstructedNodeName);
  const retained = inspectReconstructedTree(destination);
  if (copied.sha256 !== current.sha256 || copied.sha256 !== retained.sha256)
    throw new Error("Reconstructed package changed during retention");
  syncDirectory(destination);
  syncDirectory(dirname(destination));
  return retained;
}

export function inspectReconstructedTree(destination: string) {
  canonicalDirectory(destination, true);
  const project = join(destination, "package");
  const node = join(destination, reconstructedNodeName);
  checkRunnableLayout(node, join(project, "node_modules", "ssh-mcp-pro"), true);
  return inventoryPackage(node, project, undefined, true, reconstructedNodeName);
}

export function readLegacyPrivateFile(path: string, limit: number, privatePath = true): Buffer {
  return readBounded(path, limit, privatePath);
}

export function syncLegacyDirectory(path: string): void {
  syncDirectory(path);
}
