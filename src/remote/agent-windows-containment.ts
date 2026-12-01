import { execFileSync } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { windowsJobCompile } from "./agent-windows-job-native.js";
import type { NativeLeaseIdentity } from "./agent-supervisor-lease.js";
import type { NativeContainment } from "./agent-systemd-containment.js";

const snapshotSchema = z.strictObject({
  flags: z.number().int().nonnegative().max(0xffffffff),
  assigned: z.number().int().positive().max(256),
  pids: z.array(z.number().int().positive()).min(1).max(256),
  probePid: z.number().int().positive(),
  consolePids: z.array(z.number().int().positive()).max(256),
});
interface WindowsEvidence {
  pid: number;
  parentPid: number;
  hostPid: string | undefined;
  jobName: string | undefined;
  inspect(): unknown;
}

function nativeEvidence(): WindowsEvidence {
  if (process.platform !== "win32") throw new Error("Native job containment requires Windows");
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot))
    throw new Error("Windows system directory unavailable");
  const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return {
    pid: process.pid,
    parentPid: process.ppid,
    hostPid: process.env.SSHAUTOMATOR_JOB_HOST_PID,
    jobName: process.env.SSHAUTOMATOR_JOB_NAME,
    inspect() {
      const output = execFileSync(
        powershell,
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          windowsJobCompile +
            "[SshMcpNativeJob]::Inspect($env:SSHAUTOMATOR_JOB_NAME) | ConvertTo-Json -Compress",
        ],
        {
          encoding: "utf8",
          timeout: 15_000,
          maxBuffer: 64 * 1024,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      return JSON.parse(output);
    },
  };
}

/** Validates the named outer job inherited from the dedicated native host.
 * This proves membership in that job, not absence of external legacy agents.
 * The host must create and retain its own noninheritable job handle first. */
export function createWindowsContainment(
  evidence: WindowsEvidence = nativeEvidence(),
): NativeContainment & { leaseIdentity(): NativeLeaseIdentity } {
  if (
    !evidence.jobName ||
    !/^Local\\ssh-mcp-pro-[a-f0-9]{32}$/u.test(evidence.jobName) ||
    evidence.hostPid !== String(evidence.parentPid) ||
    evidence.parentPid <= 0 ||
    evidence.parentPid === evidence.pid
  )
    throw new Error("Cannot establish native Windows host ownership");
  function assertIdle(): void {
    const snapshot = snapshotSchema.parse(evidence.inspect());
    if (snapshot.flags !== 0x2000)
      throw new Error("Unsafe native Windows job containment settings");
    const expected = new Set([evidence.parentPid, evidence.pid, snapshot.probePid]);
    const actual = new Set(snapshot.pids);
    if (
      expected.size !== 3 ||
      actual.size !== snapshot.assigned ||
      [...expected].some((pid) => !actual.has(pid))
    )
      throw new Error("Incomplete native Windows job membership");
    for (const pid of snapshot.consolePids) {
      if (!actual.has(pid) || expected.has(pid))
        throw new Error("Invalid native console membership");
      expected.add(pid);
    }
    if (actual.size !== expected.size) throw new Error("Native job has a remaining process");
  }
  assertIdle();
  const jobName = evidence.jobName;
  return {
    assertIdle,
    assertRelease: assertIdle,
    leaseIdentity() {
      assertIdle();
      if (evidence.jobName !== jobName) throw new Error("Native Windows job identity changed");
      return { kind: "windows-job", jobName };
    },
  };
}
