import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { unfoldDarwinSystemAlias } from "./darwin-system-paths.js";

type PrivatePath = { path: string; kind: "file" | "directory" };

const windowsAclCheck = [
  "$ErrorActionPreference='Stop'",
  "$PSModuleAutoLoadingPreference='None'",
  "$id=[Security.Principal.WindowsIdentity]::GetCurrent().User",
  "$trusted=@($id.Value,'S-1-5-18','S-1-5-32-544')",
  // TrustedInstaller owns standard Windows volume roots. Ancestors may
  // permit traversal/read and creation of unrelated entries, but must not
  // permit untrusted accounts to replace an existing entry or alter its ACL.
  "$ancestorTrusted=$trusted+@('S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')",
  "if ($env:SSH_MCP_PRIVATE_ANCESTOR_OF) {",
  "  $sections=[Security.AccessControl.AccessControlSections]::Access -bor [Security.AccessControl.AccessControlSections]::Owner",
  "  $ancestors=@(); $parent=[IO.Directory]::GetParent($env:SSH_MCP_PRIVATE_ANCESTOR_OF)",
  "  while ($null -ne $parent) { $ancestors=@($parent.FullName)+$ancestors; $parent=$parent.Parent }",
  "  foreach ($ancestor in $ancestors) {",
  "    $attrs=[IO.File]::GetAttributes($ancestor)",
  "    if (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or ($attrs -band [IO.FileAttributes]::Directory) -eq 0) { throw 'Redirected ancestor' }",
  "    $acl=[IO.Directory]::GetAccessControl($ancestor,$sections)",
  "    $raw=[Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)",
  "    if ($ancestorTrusted -notcontains $raw.Owner.Value -or $null -eq $raw.DiscretionaryAcl -or $raw.DiscretionaryAcl.Count -eq 0) { throw 'Untrusted ancestor' }",
  // GENERIC_ALL | GENERIC_WRITE | WRITE_OWNER | WRITE_DAC | DELETE |
  // FILE_WRITE_ATTRIBUTES | FILE_DELETE_CHILD | FILE_WRITE_EA.
  "    foreach ($ace in $raw.DiscretionaryAcl) {",
  "      if ($ace.AceType -notin @('AccessAllowed','AccessDenied')) { throw 'Unsupported ancestor ACL entry' }",
  "      if (([int]$ace.AceFlags -band 8) -ne 0) { continue }",
  "      if ($ace.AceType -eq 'AccessAllowed' -and $ancestorTrusted -notcontains $ace.SecurityIdentifier.Value -and ($ace.AccessMask -band 0x500D0150) -ne 0) { throw 'Untrusted ancestor mutation' }",
  "    }",
  "  }",
  "}",
  "if ([string]::IsNullOrEmpty($env:SSH_MCP_PRIVATE_PATHS)) { throw 'Missing ACL paths' }",
  "$paths=$env:SSH_MCP_PRIVATE_PATHS.Split([char]10); foreach ($path in $paths) {",
  "  $sections=[Security.AccessControl.AccessControlSections]::Access -bor [Security.AccessControl.AccessControlSections]::Owner",
  "  $attrs=[IO.File]::GetAttributes($path)",
  "  if (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Redirected path' }",
  "  $acl=if (($attrs -band [IO.FileAttributes]::Directory) -ne 0) { [IO.Directory]::GetAccessControl($path,$sections) } else { [IO.File]::GetAccessControl($path,$sections) }",
  "  if ($trusted -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value) { throw 'Untrusted owner' }",
  "  $raw=[Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)",
  "  if ($null -eq $raw.DiscretionaryAcl -or $raw.DiscretionaryAcl.Count -eq 0) { throw 'Missing private ACL' }",
  "  foreach ($ace in $raw.DiscretionaryAcl) { if ($ace.AceType -notin @('AccessAllowed','AccessDenied')) { throw 'Unsupported ACL entry' }; if ($ace.AceType -eq 'AccessAllowed' -and $trusted -notcontains $ace.SecurityIdentifier.Value) { throw 'Untrusted access' } }",
  "}",
].join("\n");

function assertWindowsAcl(paths: string[], ancestorOf?: string): void {
  // Win32 paths cannot contain a line feed. Reject ambiguous delimiters even
  // if a caller supplies a path from another filesystem.
  if ([...paths, ancestorOf ?? ""].some((path) => path.includes("\n")))
    throw new Error("Invalid Windows ACL path");
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot))
    throw new Error("Windows system directory unavailable");
  try {
    execFileSync(
      join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsAclCheck],
      {
        env: {
          ...process.env,
          SSH_MCP_PRIVATE_PATHS: paths.join("\n"),
          SSH_MCP_PRIVATE_ANCESTOR_OF: ancestorOf ?? "",
        },
        timeout: 10_000,
        windowsHide: true,
        // No interactive input is needed; do not leave a redirected stdin pipe open.
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ETIMEDOUT") {
      throw new Error("Windows private ACL verification timed out");
    }
    throw new Error("Windows supervisor path must have a private owner-controlled ACL");
  }
}

function validateLocalPath({ path, kind }: PrivatePath, ancestorMessage?: string): string {
  const absolute = unfoldDarwinSystemAlias(resolve(path));
  const entry = lstatSync(absolute);
  if (kind === "file" ? !entry.isFile() || entry.nlink !== 1 : !entry.isDirectory())
    throw new Error("Supervisor path must be a real " + kind);
  const actual = realpathSync.native(absolute);
  const canonical =
    process.platform === "win32"
      ? actual.toLowerCase() === absolute.toLowerCase()
      : actual === absolute;
  if (!canonical) throw new Error("Redirected supervisor path");
  if (process.platform !== "win32") {
    if (ancestorMessage) {
      const uid = process.getuid?.();
      if (
        uid === undefined ||
        (entry.uid !== 0 && entry.uid !== uid) ||
        ((entry.mode & 0o022) !== 0 && (entry.mode & 0o1000) === 0)
      )
        throw new Error(ancestorMessage);
    } else if (entry.uid !== process.getuid?.() || (entry.mode & 0o077) !== 0) {
      throw new Error("Supervisor path must be private to the device user");
    }
  }
  return absolute;
}

/** A creation parent may allow read/traversal; it must still be a real,
 * canonical Windows directory. Never follow a redirected creation parent. */
export function assertRealWindowsDirectory(directory: string): void {
  if (process.platform !== "win32")
    throw new Error("Windows directory validation requires Windows");
  validateLocalPath({ path: directory, kind: "directory" });
}

/** Fail closed on redirected paths or access granted to other local users.
 * Trusted OS administrators and the running device user are the trust boundary.
 */
export function assertPrivateSupervisorPaths(
  paths: PrivatePath[],
  windowsAncestorOf?: string,
): void {
  const validated = paths.map((entry) => validateLocalPath(entry));
  if (process.platform === "win32" && validated.length > 0)
    assertWindowsAcl(validated, windowsAncestorOf);
}

/** A missing leaf is optional; a redirected, inaccessible or unsafe existing entry is not. */
export function assertExistingPrivateSupervisorDirectory(directory: string): boolean {
  let validated: string;
  try {
    validated = validateLocalPath({ path: directory, kind: "directory" });
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      "syscall" in error &&
      error.code === "ENOENT" &&
      error.syscall === "lstat"
    )
      return false;
    throw error;
  }
  if (process.platform === "win32") assertWindowsAcl([validated], validated);
  return true;
}

/** Root/current-user owned sticky ancestors are permitted (for example /tmp). */
export function assertTrustedPosixAncestry(directory: string, message: string): void {
  if (process.platform === "win32") return;
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error(message);
  let parent = dirname(resolve(directory));
  for (;;) {
    validateLocalPath({ path: parent, kind: "directory" }, message);
    const next = dirname(parent);
    if (next === parent) break;
    parent = next;
  }
}
