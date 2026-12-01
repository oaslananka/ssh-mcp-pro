import { execFileSync } from "node:child_process";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";

const script = String.raw`
$ErrorActionPreference='Stop'
$req=ConvertFrom-Json $env:SSH_MCP_LEASE_REPLACEMENT
$source=[IO.Path]::GetFullPath($req.source)
$target=[IO.Path]::GetFullPath($req.target)
if([IO.Path]::GetDirectoryName($source) -ine [IO.Path]::GetDirectoryName($target)){throw 'Replacement must be in the same directory'}
$drive=[IO.DriveInfo]::new([IO.Path]::GetPathRoot($target))
if($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS'){throw 'Recovery requires a local fixed NTFS volume'}
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class SshMcpLeaseReplace {
 [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
 [return: MarshalAs(UnmanagedType.Bool)]
 private static extern bool MoveFileEx(string source, string target, uint flags);
 public static void Replace(string source, string target) {
  // REPLACE_EXISTING | WRITE_THROUGH; deliberately no COPY_ALLOWED.
  if(!MoveFileEx(source,target,9)) throw new Win32Exception(Marshal.GetLastWin32Error());
 }
}
'@
[SshMcpLeaseReplace]::Replace($source,$target)
`;

/** Same-directory, flushed-file replacement, with no cross-volume copy fallback.
 * Windows does not provide a portable unprivileged directory fsync guarantee.
 * The caller retains the old evidence and must recheck both records afterwards.
 */
export function replaceWindowsLeaseFile(directory: string, temporary: string): void {
  if (process.platform !== "win32") throw new Error("Native Windows recovery requires Windows");
  const root = process.env.SystemRoot;
  if (!root || !isAbsolute(root)) throw new Error("Windows system directory unavailable");
  const target = join(resolve(directory), "supervisor.lock");
  const source = resolve(temporary);
  if (dirname(source) !== dirname(target))
    throw new Error("Recovery replacement must share the lease directory");
  assertPrivateSupervisorPaths([
    { path: directory, kind: "directory" },
    { path: source, kind: "file" },
    { path: target, kind: "file" },
  ]);
  try {
    execFileSync(
      join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      {
        env: { ...process.env, SSH_MCP_LEASE_REPLACEMENT: JSON.stringify({ source, target }) },
        timeout: 20_000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch {
    throw new Error(
      "Native Windows lease replacement could not be confirmed; inspect local recovery evidence",
    );
  }
}
