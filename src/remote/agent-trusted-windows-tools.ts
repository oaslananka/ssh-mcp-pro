import {
  assertWindowsOwnedTree,
  windowsRoot,
  canonical,
} from "./agent-windows-tree-permissions.js";
import { execFile } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { compareAgentVersion } from "./package-version.js";
import type { ReconstructionRunner } from "./agent-legacy-reconstruction.js";
import type { AttestationCommand } from "./agent-update-attestation.js";

function trustedFile(path: string): string {
  const file = canonical(path);
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1) throw new Error("Invalid Windows reconstruction tool");
  assertWindowsOwnedTree(file, "tool", false);
  return file;
}
function programFiles(): string {
  const value = process.env.ProgramFiles;
  if (!value) throw new Error("Windows Program Files directory unavailable");
  return canonical(value);
}
export const windowsGhAttestationCommand: AttestationCommand = async (args, env) => {
  const gh = trustedFile(join(programFiles(), "GitHub CLI", "gh.exe"));
  const clean: NodeJS.ProcessEnv = { ...env, PATH: join(windowsRoot(), "System32") };
  delete clean.SSL_CERT_FILE;
  delete clean.SSL_CERT_DIR;
  const { stdout } = await promisify(execFile)(gh, args, {
    env: clean,
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
};
export function createWindowsReconstructionTools(): { node: string; npm: ReconstructionRunner } {
  const node = trustedFile(join(programFiles(), "nodejs", "node.exe"));
  if (node.toLowerCase() !== canonical(process.execPath).toLowerCase())
    throw new Error("Use the trusted Program Files Node distribution for reconstruction");
  const root = join(dirname(node), "node_modules", "npm");
  assertWindowsOwnedTree(root, "tool");
  const metadata = z
    .object({ name: z.literal("npm"), version: z.string().max(64) })
    .parse(JSON.parse(readFileSync(join(root, "package.json"), "utf8")));
  if (
    !["same_as_server", "newer_than_server"].includes(
      compareAgentVersion(metadata.version, "11.16.0"),
    )
  )
    throw new Error("Legacy reconstruction requires trusted npm 11.16.0 or later");
  const cli = trustedFile(join(root, "bin", "npm-cli.js"));
  trustedFile(join(programFiles(), "GitHub CLI", "gh.exe"));
  return {
    node,
    npm: async (args, cwd, env) => {
      assertWindowsOwnedTree(root, "tool");
      trustedFile(node);
      const systemRoot = windowsRoot();
      const home = env.HOME;
      if (!home || !env.TMPDIR) throw new Error("Missing isolated reconstruction environment");
      const clean = {
        ...env,
        PATH: join(systemRoot, "System32"),
        SystemRoot: systemRoot,
        WINDIR: systemRoot,
        ComSpec: join(systemRoot, "System32", "cmd.exe"),
        USERPROFILE: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        TEMP: env.TMPDIR,
        TMP: env.TMPDIR,
      };
      try {
        const { stdout } = await promisify(execFile)(node, [cli, ...args], {
          cwd,
          env: clean,
          timeout: 180_000,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
        });
        return stdout;
      } catch {
        throw new Error("Trusted npm reconstruction step failed: " + args[0]);
      }
    },
  };
}
