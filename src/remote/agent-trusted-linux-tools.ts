import { execFile } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, realpathSync, type Stats } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { compareAgentVersion } from "./package-version.js";
import type { AttestationCommand } from "./agent-update-attestation.js";
import type { ReconstructionRunner } from "./agent-legacy-reconstruction.js";

function requireOwner(info: Stats, uid: number): void {
  if (![0, uid].includes(info.uid) || (info.mode & 0o022) !== 0)
    throw new Error("Local reconstruction tool is not owner controlled");
}

function assertToolPath(path: string, uid: number, executable: boolean): void {
  if (resolve(path) !== path || realpathSync(path) !== path)
    throw new Error("Redirected local reconstruction tool");
  let current = path;
  let first = true;
  for (;;) {
    const info = lstatSync(current);
    requireOwner(info, uid);
    if (first && executable ? !info.isFile() || (info.mode & 0o111) === 0 : !info.isDirectory())
      throw new Error("Invalid local reconstruction tool path");
    first = false;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

/** All npm executable code and transitive tool files must be controlled by
 * the device user or root. This is local OS trust, not a Node release proof. */
function assertNpmTree(root: string, uid: number): void {
  assertToolPath(root, uid, false);
  const pending = [root];
  let count = 0;
  while (pending.length > 0) {
    const path = pending.pop()!;
    if (++count > 30_000) throw new Error("Local npm tool tree exceeds entry limit");
    const info = lstatSync(path);
    requireOwner(info, uid);
    if (info.isDirectory()) {
      for (const entry of readdirSync(path)) pending.push(join(path, entry));
    } else if (!info.isFile() || info.nlink !== 1) {
      throw new Error("Unsupported redirected or linked npm tool file");
    }
  }
}

const TRUSTED_LINUX_GH_PATHS = ["/usr/bin/gh", "/usr/local/bin/gh"] as const;

export function resolveTrustedSystemGh(): string {
  if (process.platform !== "linux") throw new Error("Trusted system GitHub CLI requires Linux");
  for (const candidate of TRUSTED_LINUX_GH_PATHS) {
    try {
      assertToolPath(candidate, 0, true);
      return candidate;
    } catch {
      // Try next trusted root-owned system location.
    }
  }
  throw new Error("Trusted system GitHub CLI is required at /usr/bin/gh or /usr/local/bin/gh");
}

export function assertTrustedSystemGh(): void {
  resolveTrustedSystemGh();
}

export const systemGhAttestationCommand: AttestationCommand = async (args, env) => {
  const ghPath = resolveTrustedSystemGh();
  const safePath = ghPath === "/usr/bin/gh" ? "/usr/bin:/bin" : "/usr/local/bin:/usr/bin:/bin";
  const clean: NodeJS.ProcessEnv = { ...env, PATH: safePath };
  delete clean.SSL_CERT_FILE;
  delete clean.SSL_CERT_DIR;
  const result = await promisify(execFile)(ghPath, args, {
    env: clean,
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return result.stdout;
};

/** Require npm shipped alongside the running trusted Node executable, not a
 * command selected by caller-controlled PATH or npm configuration. */
export function createLinuxReconstructionTools(): { node: string; npm: ReconstructionRunner } {
  if (process.platform !== "linux") throw new Error("Legacy reconstruction requires Linux");
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0)
    throw new Error("Legacy reconstruction requires the device user, not root");
  const node = realpathSync(process.execPath);
  assertToolPath(node, uid, true);
  const root = join(dirname(dirname(node)), "lib", "node_modules", "npm");
  assertNpmTree(root, uid);
  const cli = join(root, "bin", "npm-cli.js");
  const metadata = z
    .object({ name: z.literal("npm"), version: z.string().max(64) })
    .parse(JSON.parse(readFileSync(join(root, "package.json"), "utf8")));
  if (
    !["same_as_server", "newer_than_server"].includes(
      compareAgentVersion(metadata.version, "11.16.0"),
    )
  )
    throw new Error("Legacy reconstruction requires trusted npm 11.16.0 or later");
  if (!lstatSync(cli).isFile()) throw new Error("Trusted npm CLI is missing");
  assertTrustedSystemGh();
  const npm: ReconstructionRunner = async (args, cwd, env) => {
    // Recheck on each invocation. No arbitrary shell or inherited npm settings.
    assertToolPath(node, uid, true);
    assertNpmTree(root, uid);
    try {
      const result = await promisify(execFile)(node, [cli, ...args], {
        cwd,
        env,
        timeout: 180_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      return result.stdout;
    } catch {
      throw new Error("Trusted npm reconstruction step failed: " + args[0]);
    }
  };
  return { node, npm };
}
