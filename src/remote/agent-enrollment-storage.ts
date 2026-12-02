import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ensurePemKeyPair } from "./crypto.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";

// Establish the same ACL contract as the update supervisor at creation time.
// Never rewrite an existing directory or its access rules.
const createWindowsDirectory = [
  "$ErrorActionPreference='Stop'",
  "$path=$env:SSH_MCP_ENROLLMENT_DIRECTORY",
  "$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User",
  "$acl=[Security.AccessControl.DirectorySecurity]::new()",
  "$acl.SetOwner($sid)",
  "$acl.SetAccessRuleProtection($true,$false)",
  "foreach($principal in @($sid,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'),[Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))){",
  " $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($principal,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))",
  "}",
  "[IO.Directory]::CreateDirectory($path,$acl) | Out-Null",
].join("\n");

function prepareWindowsDirectory(directory: string): void {
  if (!lstatSync(directory, { throwIfNoEntry: false })) {
    const parent = dirname(directory);
    if (
      !lstatSync(parent).isDirectory() ||
      realpathSync.native(parent).toLowerCase() !== parent.toLowerCase()
    )
      throw new Error("Enrollment requires an existing, non-redirected parent directory");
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
        throw new Error("Windows enrollment directory creation timed out");
      }
      throw new Error("Could not create a private Windows enrollment directory");
    }
  }
  assertPrivateSupervisorPaths([{ path: directory, kind: "directory" }]);
}

export function assertWindowsEnrollmentStorage(config: string, key: string): void {
  if (process.platform !== "win32") return;
  assertPrivateSupervisorPaths([
    { path: dirname(resolve(config)), kind: "directory" },
    { path: key, kind: "file" },
    { path: config, kind: "file" },
  ]);
}

export function prepareAgentEnrollmentKey(config: string, key: string) {
  if (process.platform === "win32") {
    const directory = dirname(resolve(config));
    prepareWindowsDirectory(directory);
    const existing = [key, config].filter((file) => lstatSync(file, { throwIfNoEntry: false }));
    assertPrivateSupervisorPaths(existing.map((path) => ({ path, kind: "file" })));
  }
  const pair = ensurePemKeyPair(key);
  if (process.platform === "win32") assertPrivateSupervisorPaths([{ path: key, kind: "file" }]);
  return pair;
}
