import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertPrivateSupervisorPaths } from "../../src/remote/agent-supervisor-permissions.js";

// A fixture must establish the same private directory contract as the product.
export function privateLeaseFixture(prefix: string): string {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), prefix));
  try {
    if (process.platform === "win32") {
      const script = [
        "$ErrorActionPreference='Stop'",
        "$path=$env:SSH_MCP_TEST_LEASE_ROOT",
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
          env: { ...process.env, SSH_MCP_TEST_LEASE_ROOT: root },
          // Cold Windows runners can take longer to start PowerShell.
          // No interactive input is needed for the synthetic ACL fixture.
          timeout: 20_000,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    }
    assertPrivateSupervisorPaths([{ path: root, kind: "directory" }]);
    return root;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
