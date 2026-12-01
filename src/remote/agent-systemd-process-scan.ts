import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

function missing(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH")
  );
}

/** Detect known same-user agent launch paths. This is deliberately not a
 * claim that an arbitrary renamed or externally delegated process is absent.
 * The device owner must separately establish maintenance exclusivity. */
export function assertNoKnownAgents(uid: number, allowedPid?: number): void {
  for (const name of readdirSync("/proc")) {
    if (!/^[0-9]+$/u.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid || pid === allowedPid) continue;
    try {
      const root = "/proc/" + name;
      if (lstatSync(root).uid !== uid) continue;
      const args = readFileSync(join(root, "cmdline")).toString("utf8").split("\0");
      if (
        args.some((arg) =>
          ["ssh-mcp-pro-agent", "agent-bin.js", "agent.mjs"].includes(basename(arg)),
        )
      )
        throw new Error("Another known agent process exists");
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
}
