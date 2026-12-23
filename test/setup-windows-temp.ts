import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";

// Private Windows fixtures inherit the process temp directory. Some machines
// grant an untrusted SID mutation rights on %TEMP%, and the supervisor ACL
// check correctly rejects that ancestor. Keep each Vitest worker under its own
// user-owned LocalAppData root so setup does not rewrite a shared directory ACL
// while other workers are creating or removing fixtures.
const ready = "__SSH_MCP_VITEST_TEMP__";

if (process.platform === "win32" && process.env[ready] !== "1") {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData || !isAbsolute(localAppData)) {
    throw new Error("LOCALAPPDATA is required for Windows tests");
  }
  const root = join(localAppData, "ssh-mcp-pro-vitest-tmp", String(process.pid));
  mkdirSync(root, { recursive: true });
  const script = [
    "$ErrorActionPreference='Stop'",
    "$path=$env:SSH_MCP_TEST_TEMP_ROOT",
    "$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User",
    "$acl=[Security.AccessControl.DirectorySecurity]::new()",
    "$acl.SetOwner($sid)",
    "$acl.SetAccessRuleProtection($true,$false)",
    "foreach($principal in @($sid,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'),[Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))){",
    " $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($principal,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))",
    "}",
    "[IO.Directory]::SetAccessControl($path,$acl)",
  ].join("\n");
  execFileSync(
    join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, SSH_MCP_TEST_TEMP_ROOT: root },
      timeout: 20_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const canonical = realpathSync.native(root);
  // The directory above has a protected ACL for this user, SYSTEM, and Administrators.
  // Point the process temp variables at that private root so fixtures do not inherit
  // a machine TEMP that grants mutation rights to an untrusted SID.
  for (const name of ["TMP", "TEMP", "TMPDIR"]) {
    process.env[name] = canonical;
  }
  process.env[ready] = "1";
}
