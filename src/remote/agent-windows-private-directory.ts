import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";

// Establish the same ACL contract as the update supervisor at creation time.
// Never rewrite an existing directory or its access rules.
// The environment variable name is retained for existing enrollment callers.
const createWindowsDirectory = [
  "$ErrorActionPreference='Stop'",
  "$PSModuleAutoLoadingPreference='None'",
  "$path=$env:SSH_MCP_ENROLLMENT_DIRECTORY",
  "if ([IO.Directory]::Exists($path) -or [IO.File]::Exists($path)) { throw 'Directory appeared before creation' }",
  "$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User",
  "$acl=[Security.AccessControl.DirectorySecurity]::new()",
  "$acl.SetOwner($sid)",
  "$acl.SetAccessRuleProtection($true,$false)",
  "foreach($principal in @($sid,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'),[Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))){",
  " $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($principal,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))",
  "}",
  "[IO.Directory]::CreateDirectory($path,$acl) | Out-Null",
].join("\n");

export function preparePrivateWindowsDirectory(
  directory: string,
  purpose: "enrollment" | "browser host",
): void {
  if (!lstatSync(directory, { throwIfNoEntry: false })) {
    const parent = dirname(directory);
    if (
      !lstatSync(parent).isDirectory() ||
      realpathSync.native(parent).toLowerCase() !== parent.toLowerCase()
    )
      throw new Error(
        (purpose === "enrollment" ? "Enrollment" : "Browser host") +
          " requires an existing, non-redirected parent directory",
      );
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot || !isAbsolute(systemRoot))
      throw new Error("Windows system directory unavailable");
    try {
      execFileSync(
        join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", createWindowsDirectory],
        {
          env: { ...process.env, SSH_MCP_ENROLLMENT_DIRECTORY: directory },
          timeout: 10000,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ETIMEDOUT") {
        throw new Error("Windows " + purpose + " directory creation timed out");
      }
      throw new Error("Could not create a private Windows " + purpose + " directory");
    }
  }
  assertPrivateSupervisorPaths([{ path: directory, kind: "directory" }]);
}
