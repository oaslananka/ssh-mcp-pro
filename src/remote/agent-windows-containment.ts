import { execFileSync } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { windowsLogonProofCompile } from "./agent-windows-logon-proof-native.js";
import { windowsJobCompile } from "./agent-windows-job-native.js";
import { isDeepStrictEqual } from "node:util";
import {
  windowsLeaseSessionSchema,
  windowsLogonProofSchema,
  type NativeLeaseIdentity,
} from "./agent-supervisor-lease.js";
import type { NativeContainment } from "./agent-systemd-containment.js";

export function validJobName(value: unknown): value is string {
  const prefix = "Local\\ssh-mcp-pro-";
  return (
    typeof value === "string" &&
    value.length === prefix.length + 32 &&
    value.startsWith(prefix) &&
    [...value.slice(prefix.length)].every((char) => "0123456789abcdef".includes(char))
  );
}

const snapshotSchema = z.strictObject({
  session: windowsLeaseSessionSchema,
  flags: z.number().int().nonnegative().max(0xffffffff),
  assigned: z.number().int().positive().max(256),
  pids: z.array(z.number().int().positive()).min(1).max(256),
  probePid: z.number().int().positive(),
  consolePids: z.array(z.number().int().positive()).max(256),
});
const previousJobSchema = z.strictObject({
  session: windowsLeaseSessionSchema,
  errorCode: z.number().int().nonnegative(),
});
type WindowsLogonProof = z.infer<typeof windowsLogonProofSchema>;
type WindowsSession = z.infer<typeof windowsLeaseSessionSchema>;
type WindowsLeaseIdentity = Extract<NativeLeaseIdentity, { kind: "windows-job" }>;

interface WindowsEvidence {
  pid: number;
  parentPid: number;
  hostPid: string | undefined;
  jobName: string | undefined;
  inspect(): unknown;
  createLogonProof(): unknown;
  verifyLogonProof(proof: WindowsLogonProof): unknown;
  probePrevious(job: string): unknown;
}

function nativeEvidence(): WindowsEvidence {
  if (process.platform !== "win32") throw new Error("Native job containment requires Windows");
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot))
    throw new Error("Windows system directory unavailable");
  const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  function query(
    command: string,
    env: NodeJS.ProcessEnv = process.env,
    compile = windowsJobCompile,
  ): unknown {
    const output = execFileSync(
      powershell,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        compile + command + " | ConvertTo-Json -Depth 4 -Compress",
      ],
      {
        env,
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return JSON.parse(output);
  }
  return {
    pid: process.pid,
    parentPid: process.ppid,
    hostPid: process.env.SSHAUTOMATOR_JOB_HOST_PID,
    jobName: process.env.SSHAUTOMATOR_JOB_NAME,
    inspect: () => query("[SshMcpNativeJob]::Inspect($env:SSHAUTOMATOR_JOB_NAME)"),
    createLogonProof: () =>
      query("[SshMcpLogonProof]::CreateLogonProof()", process.env, windowsLogonProofCompile),
    verifyLogonProof: (proof) =>
      query(
        "[SshMcpLogonProof]::VerifyLogonProof($env:SSH_MCP_LOGON_CIPHERTEXT,$env:SSH_MCP_LOGON_DIGEST)",
        {
          ...process.env,
          SSH_MCP_LOGON_CIPHERTEXT: proof.ciphertext,
          SSH_MCP_LOGON_DIGEST: proof.digest,
        },
        windowsLogonProofCompile,
      ),
    probePrevious: (job) =>
      query("[SshMcpNativeJob]::ProbePrevious($env:SSH_MCP_PREVIOUS_JOB)", {
        ...process.env,
        SSH_MCP_PREVIOUS_JOB: job,
      }),
  };
}

/** Validates the named outer job inherited from the dedicated native host.
 * This proves membership in that job, not absence of external legacy agents.
 * The host must create and retain its own noninheritable job handle first. */
export function createWindowsContainment(
  evidence: WindowsEvidence = nativeEvidence(),
): NativeContainment & {
  leaseIdentity(): WindowsLeaseIdentity;
  assertRecoveryOwnership(
    previous: NativeLeaseIdentity,
    assertOtherAgentsAbsent: () => void,
  ): WindowsLeaseIdentity;
} {
  if (
    !validJobName(evidence.jobName) ||
    evidence.hostPid !== String(evidence.parentPid) ||
    evidence.parentPid <= 0 ||
    evidence.parentPid === evidence.pid
  )
    throw new Error("Cannot establish native Windows host ownership");
  let session: WindowsSession | undefined;
  let logonProof: WindowsLogonProof | undefined;
  function assertIdle(): void {
    const snapshot = snapshotSchema.parse(evidence.inspect());
    if (session && !isDeepStrictEqual(snapshot.session, session))
      throw new Error("Native Windows session changed");
    session = snapshot.session;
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
  function leaseIdentity(): WindowsLeaseIdentity {
    assertIdle();
    if (evidence.jobName !== jobName || !session)
      throw new Error("Native Windows job identity changed");
    logonProof ??= windowsLogonProofSchema.parse(evidence.createLogonProof());
    return { kind: "windows-job", jobName, session: { ...session }, logonProof: { ...logonProof } };
  }
  function assertPreviousAbsent(
    previous: WindowsLeaseIdentity,
    current: WindowsLeaseIdentity,
  ): void {
    const probe = previousJobSchema.parse(evidence.probePrevious(previous.jobName));
    if (!isDeepStrictEqual(probe.session, current.session))
      throw new Error("Native Windows probe session changed");
    if (probe.errorCode !== 2)
      throw new Error("Previous native Windows job absence not established");
  }
  function assertLogonProof(previous: WindowsLeaseIdentity): void {
    const parsed = windowsLogonProofSchema.safeParse(previous.logonProof);
    if (!parsed.success || evidence.verifyLogonProof(parsed.data) !== true)
      throw new Error("Previous native Windows logon proof unavailable or invalid");
  }
  function assertRecoveryOwnership(
    previous: NativeLeaseIdentity,
    scan: () => void,
  ): WindowsLeaseIdentity {
    const current = leaseIdentity();
    if (
      previous.kind !== "windows-job" ||
      !previous.session ||
      !isDeepStrictEqual(previous.session, current.session) ||
      previous.jobName === current.jobName ||
      !validJobName(previous.jobName)
    )
      throw new Error(
        "Native Windows recovery requires a distinct job and matching session binding",
      );
    assertLogonProof(previous);
    assertPreviousAbsent(previous, current);
    scan();
    const confirmed = leaseIdentity();
    if (!isDeepStrictEqual(confirmed, current))
      throw new Error("Native Windows recovery identity changed");
    assertLogonProof(previous);
    assertPreviousAbsent(previous, confirmed);
    return confirmed;
  }
  return { assertIdle, assertRelease: assertIdle, leaseIdentity, assertRecoveryOwnership };
}
