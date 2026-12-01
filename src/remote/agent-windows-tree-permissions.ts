import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";

const aclScript = String.raw`
$ErrorActionPreference='Stop'
$root=Get-Item -LiteralPath $env:SSH_MCP_TREE -Force
$private=$env:SSH_MCP_TREE_MODE -eq 'private'
$trusted=@([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544')
if(-not $private){$trusted+=([Security.Principal.NTAccount]::new('NT SERVICE','TrustedInstaller')).Translate([Security.Principal.SecurityIdentifier]).Value}
function Check-Entry($entry,$driveRoot=$false){
 if($entry.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Redirected tool or backup path'}
 $sections=[Security.AccessControl.AccessControlSections]::Access -bor [Security.AccessControl.AccessControlSections]::Owner
 $acl=if($entry.PSIsContainer){[IO.Directory]::GetAccessControl($entry.FullName,$sections)}else{[IO.File]::GetAccessControl($entry.FullName,$sections)}
 if($trusted -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value){throw 'Untrusted tree owner'}
 $raw=[Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
 if($null -eq $raw.DiscretionaryAcl -or $raw.DiscretionaryAcl.Count -eq 0){throw 'Missing ACL'}
 foreach($ace in $raw.DiscretionaryAcl){
  if($ace.AceType -notin @('AccessAllowed','AccessDenied')){throw 'Unsupported ACL'}
  if($ace.AceType -ne 'AccessAllowed' -or (([int]$ace.AceFlags -band 8) -ne 0) -or $trusted -contains $ace.SecurityIdentifier.Value){continue}
  # Write data/append, EA, attributes, delete child, delete, write DAC/owner,
  # generic write/all. Drive-root creation of unrelated siblings is harmless.
  $mask=0x500D0156
  if($driveRoot){$mask=0x500D0140}
  if($private -or ($ace.AccessMask -band $mask)){throw 'Untrusted tree access'}
 }
}
$stack=[Collections.Generic.Stack[object]]::new()
$stack.Push($root)
$count=0
while($stack.Count){
 $entry=$stack.Pop()
 if(++$count -gt 30000){throw 'Tree entry limit exceeded'}
 Check-Entry $entry
 if($env:SSH_MCP_TREE_RECURSIVE -eq 'yes' -and $entry.PSIsContainer){
  foreach($child in (Get-ChildItem -LiteralPath $entry.FullName -Force)){ $stack.Push($child) }
 }
}
if(-not $private){
 $parent=if($root.PSIsContainer){$root.Parent}else{$root.Directory}
 while($parent){Check-Entry $parent ($null -eq $parent.Parent);$parent=$parent.Parent}
}
`;
export function windowsRoot(): string {
  if (process.platform !== "win32" || !process.env.SystemRoot)
    throw new Error("Windows reconstruction requires Windows");
  return process.env.SystemRoot;
}
export function canonical(path: string): string {
  const absolute = resolve(path);
  const actual = realpathSync.native(absolute);
  if (actual.toLowerCase() !== absolute.toLowerCase())
    throw new Error("Redirected Windows tool or backup path");
  return actual;
}
export function assertWindowsOwnedTree(
  path: string,
  mode: "private" | "tool",
  recursive = true,
): void {
  const absolute = canonical(path);
  try {
    execFileSync(
      join(windowsRoot(), "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", aclScript],
      {
        env: {
          ...process.env,
          SSH_MCP_TREE: absolute,
          SSH_MCP_TREE_MODE: mode,
          SSH_MCP_TREE_RECURSIVE: recursive ? "yes" : "no",
        },
        timeout: 90_000,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        stdio: "pipe",
      },
    );
  } catch {
    throw new Error("Windows tool or backup tree must be owner controlled");
  }
}
