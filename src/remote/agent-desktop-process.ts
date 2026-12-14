import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import { desktopUnavailable } from "./agent-desktop.js";

/** Only fixed system directories are searched; PATH is not trusted for desktop helpers. */
const TRUSTED_DIRECTORIES = [
  "/usr/bin",
  "/bin",
  "/usr/local/bin",
  "/usr/sbin",
  "/opt/homebrew/bin",
];

export function findTrustedExecutable(name: string): string | undefined {
  for (const directory of TRUSTED_DIRECTORIES) {
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next trusted directory.
    }
  }
  return undefined;
}

export function requireExecutable(name: string, hint: string): string {
  const found = findTrustedExecutable(name);
  if (!found) throw desktopUnavailable(`${name} is not installed on this device. ${hint}`);
  return found;
}

/** Run a helper with an argument vector (never a shell) and bounded output. */
export function runHelper(
  file: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number | undefined } = {},
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        env: options.env ?? process.env,
        timeout: options.timeoutMs ?? 20_000,
        maxBuffer: 8 * 1024 * 1024,
        encoding: "buffer",
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.toString("utf8").trim().split("\n").at(-1)?.slice(0, 300) ?? "";
          reject(
            desktopUnavailable(
              `${file.split("/").at(-1) ?? file} failed${detail ? ": " + detail : ""}`,
            ),
          );
          return;
        }
        resolve(stdout);
      },
    );
  });
}
