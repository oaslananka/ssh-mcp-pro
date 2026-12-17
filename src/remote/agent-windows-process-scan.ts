import { execFileSync } from "node:child_process";
import { isAbsolute, join, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { createWindowsContainment } from "./agent-windows-containment.js";
import type { NativeLeaseIdentity } from "./agent-supervisor-lease.js";

const shells = ["powershell.exe", "powershell", "pwsh.exe", "pwsh"];
const nodes = ["node.exe", "node"];
const launchers = [...shells, ...nodes, "cmd.exe", "cmd"];
const knownMarkers = ["ssh-mcp-pro-agent", "agent-bin.js", "ssh-mcp-pro@", "ssh-mcp-pro remote"];
const ambiguousMarkers = ["agent.mjs"];

export function classifyWindowsAgentProcess(
  name: string,
  commandLine: string | null,
): "known" | "ambiguous" | "none" {
  const image = name.toLowerCase();
  if (image.includes("ssh-mcp-pro-agent")) return "known";
  if (!commandLine?.trim()) return launchers.includes(image) ? "ambiguous" : "none";
  const line = commandLine
    .toLowerCase()
    .replaceAll('"', " ")
    .replaceAll("\t", " ")
    .split(" ")
    .filter(Boolean)
    .join(" ");
  if (knownMarkers.some((marker) => line.includes(marker))) return "known";
  if (ambiguousMarkers.some((marker) => line.includes(marker))) return "ambiguous";
  // Treat opaque interpreter arguments conservatively, including abbreviations.
  if (shells.includes(image) && [" -e", " --e", " /e"].some((arg) => line.includes(arg)))
    return "ambiguous";
  if (
    nodes.includes(image) &&
    [" -e", " --eval", " -p", " --print"].some((arg) => line.includes(arg))
  )
    return "ambiguous";
  return "none";
}

/** Only the separate desktop Ops installation, with a matching native image and
 * its own script under this user's LocalAppData. Unknown owners remain ambiguous. */
export function isOpsDesktopRuntime(
  row: {
    owner: string;
    name: string;
    commandLine: string | null;
    executablePath?: string | null | undefined;
  },
  local: string | undefined,
) {
  if (
    row.owner !== "same" ||
    row.name.toLowerCase() !== "node.exe" ||
    !local ||
    !win32.isAbsolute(local) ||
    !row.executablePath ||
    !row.commandLine
  )
    return false;
  const app = win32.join(local, "ops-node");
  const node = row.executablePath;
  if (
    win32.dirname(win32.dirname(node)).toLowerCase() !== win32.join(app, "runtime").toLowerCase() ||
    win32.basename(node).toLowerCase() !== "node.exe" ||
    !/^v[0-9]+\.[0-9]+\.[0-9]+$/u.test(win32.basename(win32.dirname(node)))
  )
    return false;
  const expected = '"' + node + '" "' + win32.join(app, "agent.mjs") + '" run';
  return row.commandLine.toLowerCase() === expected.toLowerCase();
}

const candidateSchema = z.strictObject({
  pid: z.number().int().positive().max(0xffffffff),
  kind: z.enum(["known", "ambiguous"]),
  owner: z.enum(["same", "other", "unknown"]),
});
const scanSchema = z.array(candidateSchema).max(8192);
const nativeRowSchema = z.strictObject({
  pid: candidateSchema.shape.pid,
  name: z.string().min(1).max(1024),
  executablePath: z.string().max(32767).nullable().optional(),
  commandLine: z.string().max(32767).nullable(),
  owner: candidateSchema.shape.owner,
});
type WindowsIdentity = Extract<NativeLeaseIdentity, { kind: "windows-job" }>;
export interface WindowsProcessEvidence {
  identity(): WindowsIdentity;
  scan(userSid: string): unknown;
}

// Broad native prefilter, then the same classifier used by the unit tests.
// The bounded command lines stay in the local process, never in diagnostics.
const scanScript = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$req=ConvertFrom-Json $env:SSH_MCP_RECOVERY_SCAN
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if($null -ne $req.sid -and $sid -cne $req.sid){throw 'Native scan owner changed'}
$rows=[Collections.Generic.List[object]]::new()
foreach($p in @(Get-CimInstance -ClassName Win32_Process)){
 if($p.ProcessId -eq $PID -or $p.ProcessId -eq $req.pid -or $p.ProcessId -eq $req.hostPid){continue}
 $name=([string]$p.Name).ToLowerInvariant()
 $line=if($null -eq $p.CommandLine){$null}else{[string]$p.CommandLine}
 $text=([string]$line).ToLowerInvariant()
 if($name -notin @($req.launchers) -and -not $name.Contains('ssh-mcp-pro-agent') -and -not $text.Contains('ssh-mcp-pro') -and -not $text.Contains('agent-bin.js') -and -not $text.Contains('agent.mjs')){continue}
 $owner='unknown'
 try {
  $result=Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid
  if($result.ReturnValue -eq 0 -and $result.Sid){$owner=if($result.Sid -ceq $sid){'same'}else{'other'}}
 }catch{}
 $rows.Add(@{pid=[long]$p.ProcessId;name=[string]$p.Name;commandLine=$line;executablePath=[string]$p.ExecutablePath;owner=$owner})
 if($rows.Count -gt 8192){throw 'Process scan exceeds bound'}
}
ConvertTo-Json -InputObject @($rows.ToArray()) -Depth 3 -Compress
`;

function scanWindowsAgentProcesses(userSid: string | null, hostPid: number) {
  const root = process.env.SystemRoot;
  if (process.platform !== "win32" || !root || !isAbsolute(root))
    throw new Error("Windows system directory unavailable");
  const shell = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    const output = execFileSync(
      shell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", scanScript],
      {
        env: {
          ...process.env,
          SSH_MCP_RECOVERY_SCAN: JSON.stringify({
            sid: userSid,
            pid: process.pid,
            hostPid,
            launchers,
          }),
        },
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const rows = z.array(nativeRowSchema).max(8192).parse(JSON.parse(output));
    return rows.flatMap((row) => {
      const { pid, name, commandLine, owner } = row;
      const kind = classifyWindowsAgentProcess(name, commandLine);
      if (kind === "ambiguous" && isOpsDesktopRuntime(row, process.env.LOCALAPPDATA)) return [];
      return kind === "none" ? [] : [{ pid, kind, owner }];
    });
  } catch {
    throw new Error("Native Windows process scan could not be established");
  }
}

function nativeEvidence(): WindowsProcessEvidence {
  const guard = createWindowsContainment();
  return {
    identity: guard.leaseIdentity,
    scan: (sid) => scanWindowsAgentProcesses(sid, process.ppid),
  };
}

/** Standalone owner maintenance: no job-host exception. The scanner derives
 * the effective owner SID in the same native invocation, excludes only its
 * own PID and the calling CLI, and refuses unknown or ambiguous candidates. */
export function assertNoWindowsPrecutoverAgents() {
  const [blocking] = scanWindowsAgentProcesses(null, 0).filter((item) => item.owner !== "other");
  if (blocking)
    throw new Error(
      "Known or ambiguous Windows agent process exists (PID " +
        blocking.pid +
        "); establish exclusive maintenance before retry",
    );
}

/** Recovery-only exclusion check within a verified native host. It covers known
 * and ambiguous launches for this user across sessions, plus unknown owners.
 * Arbitrarily renamed or externally delegated launches still require exclusive
 * maintenance established by the device owner. No PID exception is accepted.
 */
export function inspectExternalWindowsAgents(evidence: WindowsProcessEvidence = nativeEvidence()) {
  const before = evidence.identity();
  if (!before.session) throw new Error("Native Windows session binding is required");
  const parsed = scanSchema.safeParse(evidence.scan(before.session.userSid));
  if (!parsed.success) throw new Error("Invalid native Windows process scan result");
  if (!isDeepStrictEqual(before, evidence.identity()))
    throw new Error("Native Windows recovery identity changed during process scan");
  return parsed.data.filter((item) => item.owner !== "other");
}

export function assertNoExternalWindowsAgents(
  evidence: WindowsProcessEvidence = nativeEvidence(),
): void {
  const [blocking] = inspectExternalWindowsAgents(evidence);
  if (blocking)
    throw new Error(
      (blocking.kind === "known"
        ? "Another known agent process exists"
        : "Ambiguous Windows agent process exists") +
        " (PID " +
        blocking.pid +
        "); establish exclusive maintenance before recovery",
    );
}
