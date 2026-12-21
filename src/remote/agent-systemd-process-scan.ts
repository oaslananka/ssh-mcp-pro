import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

function missing(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH")
  );
}

/** Generic filenames are ambiguous, not evidence that a process is safe.
 * Product-specific names take precedence; neither result permits recovery.
 */
export function classifyAgentArguments(args: readonly string[]): "known" | "ambiguous" | "none" {
  const names = args.map((arg) => basename(arg));
  if (names.includes("ssh-mcp-pro-agent") || names.includes("agent-bin.js")) return "known";
  if (names.includes("agent.mjs")) return "ambiguous";
  return "none";
}

const OWN_PATH_MARKERS = ["ssh-mcp-pro", "sshautomator", ".sshautomator"];

/** Extract the innermost systemd service unit that owns a process from its
 * cgroup file. Outer segments such as `user@1000.service` are the user manager,
 * not the unit that runs the process, so only the last segment counts. */
function serviceUnitOf(cgroup: string): string | undefined {
  for (const line of cgroup.split("\n")) {
    const leaf = line.trim().split("/").pop();
    if (leaf?.endsWith(".service")) return leaf;
  }
  return undefined;
}

/** A generic `agent.mjs` that belongs to another product's own systemd service
 * (for example another gateway's agent) is not one of our agents. Require two
 * independent pieces of evidence so a renamed copy of our agent is not
 * excused: the script lives outside every path we install into, and the
 * process runs in a systemd service unit that is not ours. */
/** Read one fixed file of a /proc/<pid> directory. */
function readProcFile(root: string, file: "cgroup" | "cmdline"): string {
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-fs-filename.detect-non-literal-fs-filename
  return readFileSync(join(root, file)).toString("utf8"); // nosemgrep
}

function isForeignManagedAgent(root: string, args: readonly string[]): boolean {
  const script = args.find((arg) => basename(arg) === "agent.mjs");
  if (!script?.startsWith("/")) return false;
  if (OWN_PATH_MARKERS.some((marker) => script.includes(marker))) return false;
  try {
    // root is /proc/<digits>, built from a validated numeric directory name.
    const unit = serviceUnitOf(readProcFile(root, "cgroup"));
    return unit !== undefined && !unit.startsWith("ssh-mcp-pro");
  } catch {
    return false;
  }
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
      const classification = classifyAgentArguments(args);
      if (classification === "known")
        throw new Error("Another known agent process exists (PID " + pid + ")");
      if (classification === "ambiguous" && !isForeignManagedAgent(root, args))
        throw new Error(
          "Ambiguous agent.mjs process exists (PID " +
            pid +
            "); establish exclusive maintenance before recovery. Process: " +
            (args.find((arg) => basename(arg) === "agent.mjs") ?? "agent.mjs") +
            ". If it belongs to another product, stop it only if you own it; otherwise run it as its own systemd service.",
        );
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
}
