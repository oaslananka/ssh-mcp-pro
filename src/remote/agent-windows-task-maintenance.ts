import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { WindowsTaskAction } from "./agent-windows-install.js";

const actionSchema = z.strictObject({
  execute: z.string().min(1).max(32767),
  arguments: z.string().max(30000),
});
const snapshotSchema = z.strictObject({
  action: actionSchema,
  state: z.enum(["Ready", "Running", "Disabled"]),
  enabled: z.boolean(),
  enginePid: z.number().int().nonnegative(),
  definition: z.string().min(1).max(1398104),
});
export type WindowsTaskSnapshot = z.infer<typeof snapshotSchema> & { definitionSha256: string };
export type WindowsLegacyIdentity = { node: string; entry: string };
const taskScript = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$req=ConvertFrom-Json $env:SSH_MCP_TASK_MAINTENANCE
$name=$req.name
function Current-Task {
 $task=Get-ScheduledTask -TaskName $name -TaskPath '\'
 $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
 $account=[Security.Principal.NTAccount]::new($task.Principal.UserId)
 if($account.Translate([Security.Principal.SecurityIdentifier]).Value -ne $sid -or $task.Principal.LogonType -ne 3 -or $task.Principal.RunLevel -ne 0 -or @($task.Actions).Count -ne 1){throw 'Unexpected task principal or actions'}
 if($task.Actions[0].WorkingDirectory){throw 'Unexpected task working directory'}
 return $task
}
function Definition {
 return [Text.Encoding]::UTF8.GetBytes((Export-ScheduledTask -TaskName $name -TaskPath '\'))
}
function Digest([byte[]]$bytes){
 $hash=[Security.Cryptography.SHA256]::Create()
 try{return [BitConverter]::ToString($hash.ComputeHash($bytes)).Replace('-','').ToLowerInvariant()}finally{$hash.Dispose()}
}
function Instances {
 $s=New-Object -ComObject Schedule.Service
 $s.Connect()
 return @($s.GetRunningTasks(0)|Where-Object {$_.Path -eq ('\'+$name)})
}
function Require-Expected {
 $task=Current-Task
 if((Digest (Definition)) -cne $req.digest){throw 'Native task definition changed'}
 return $task
}
# Compare only the exact exported original task with Enabled removed.
# DTDs and external XML resolution are forbidden; no definition is executed.
function Parse-TaskXml([byte[]]$bytes) {
 $settings=[Xml.XmlReaderSettings]::new()
 $settings.DtdProcessing=[Xml.DtdProcessing]::Prohibit
 $settings.XmlResolver=$null
 $settings.MaxCharactersInDocument=1048576
 $stream=[IO.StringReader]::new([Text.UTF8Encoding]::new($false,$true).GetString($bytes))
 $reader=[Xml.XmlReader]::Create($stream,$settings)
 try {
  $doc=[Xml.XmlDocument]::new()
  $doc.XmlResolver=$null
  $doc.Load($reader)
  return ,$doc
 }finally{$reader.Dispose();$stream.Dispose()}
}
function Remove-Enabled($doc,[bool]$expected) {
 $ns=[Xml.XmlNamespaceManager]::new($doc.NameTable)
 $ns.AddNamespace('t','http://schemas.microsoft.com/windows/2004/02/mit/task')
 if($doc.SelectNodes('/t:Task/t:Settings',$ns).Count -ne 1){throw 'Invalid preserved task settings'}
 $nodes=$doc.SelectNodes('/t:Task/t:Settings/t:Enabled',$ns)
 if($nodes.Count -gt 1){throw 'Ambiguous task enablement'}
 if($nodes.Count -eq 0){
  if(-not $expected){throw 'Explicit disabled state required'}
 }else{
  $node=$nodes[0]
  $value=$node.InnerText
  if($value -cne 'true' -and $value -cne 'false'){throw 'Invalid task enablement'}
  if(($value -ceq 'true') -ne $expected){throw 'Unexpected preserved task enablement'}
  $null=$node.ParentNode.RemoveChild($node)
 }
}
function Assert-DisabledOriginal {
 $task=Require-Expected
 Assert-Stopped $task
 $old=[Convert]::FromBase64String($env:SSH_MCP_TASK_ORIGINAL)
 if((Digest $old) -cne $req.originalDigest){throw 'Preserved task digest differs'}
 $before=Parse-TaskXml $old
 $after=Parse-TaskXml (Definition)
 Remove-Enabled $before $true
 Remove-Enabled $after $false
 if($before.OuterXml -cne $after.OuterXml){throw 'Disabled original task XML differs'}
 $null=Require-Expected
 'matched'
}
function Assert-TaskWriteAccess {
 $null=Require-Expected
 $service=New-Object -ComObject Schedule.Service
 $service.Connect()
 $descriptor=$service.GetFolder('\').GetTask($name).GetSecurityDescriptor(7)
 $raw=[Security.AccessControl.RawSecurityDescriptor]::new($descriptor)
 $bytes=New-Object byte[] $raw.BinaryLength
 $raw.GetBinaryForm($bytes,0)
 Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class SshMcpTaskAccess {
 [StructLayout(LayoutKind.Sequential)]
 struct Mapping { public uint Read, Write, Execute, All; }
 [DllImport("advapi32.dll", SetLastError=true)]
 [return: MarshalAs(UnmanagedType.Bool)]
 static extern bool DuplicateToken(IntPtr token, int level, out IntPtr duplicate);
 [DllImport("advapi32.dll", SetLastError=true)]
 [return: MarshalAs(UnmanagedType.Bool)]
 static extern bool AccessCheck(byte[] descriptor, IntPtr token, uint desired,
   ref Mapping mapping, byte[] privileges, ref uint length, out uint granted,
   [MarshalAs(UnmanagedType.Bool)] out bool allowed);
 [DllImport("kernel32.dll", SetLastError=true)]
 [return: MarshalAs(UnmanagedType.Bool)]
 static extern bool CloseHandle(IntPtr handle);
 public static bool CanMaintain(byte[] descriptor) {
   IntPtr duplicate;
   using (WindowsIdentity identity = WindowsIdentity.GetCurrent()) {
     if (!DuplicateToken(identity.Token, 2, out duplicate))
       throw new Win32Exception(Marshal.GetLastWin32Error());
   }
   try {
     Mapping mapping = new Mapping { Read=0x120089, Write=0x120116, Execute=0x1200a0, All=0x1f01ff };
     uint desired = mapping.Read | mapping.Write | mapping.Execute;
     byte[] privileges = new byte[1024];
     uint length = (uint)privileges.Length, granted;
     bool allowed;
     if (!AccessCheck(descriptor, duplicate, desired, ref mapping, privileges, ref length, out granted, out allowed))
       throw new Win32Exception(Marshal.GetLastWin32Error());
     return allowed && (granted & desired) == desired;
   } finally { CloseHandle(duplicate); }
 }
}
'@
 if(-not [SshMcpTaskAccess]::CanMaintain($bytes)){'denied';return}
 $null=Require-Expected
 'allowed'
}
function Assert-Stopped($task){
 if($task.Settings.Enabled -or @(Instances).Count -ne 0 -or $task.State -ne 'Disabled'){throw 'Task is not exclusively stopped and disabled'}
}
function Find-Tree([int]$engine){
 $all=@(Get-CimInstance Win32_Process)
 $root=@($all|Where-Object ProcessId -eq $engine)
 if($root.Count -ne 1){throw 'Task engine process unavailable'}
 $tree=[Collections.Generic.List[object]]::new()
 $tree.Add($root[0])
 for($i=0;$i -lt $tree.Count;$i++){
  if($tree.Count -gt 256){throw 'Task process tree exceeds bound'}
  foreach($child in ($all|Where-Object ParentProcessId -eq $tree[$i].ProcessId)){
   if($child.CreationDate -lt $tree[$i].CreationDate){continue}
   if($tree.ProcessId -contains $child.ProcessId){throw 'Invalid task process tree'}
   $tree.Add($child)
  }
 }
 return $tree.ToArray()
}
function Check-Legacy($tree,$task){
 $engine=$tree[0]
 $cmd=Join-Path $env:SystemRoot 'System32\cmd.exe'
 $console=Join-Path $env:SystemRoot 'System32\conhost.exe'
 if($engine.ExecutablePath -ine $cmd -or $engine.CommandLine -ine ('"cmd.exe" '+$task.Actions[0].Arguments)){throw 'Legacy task engine identity changed'}
 $agent=@($tree|Where-Object {$_.ExecutablePath -ieq $req.legacy.node})
 if($agent.Count -ne 1 -or $agent[0].ParentProcessId -ne $engine.ProcessId){throw 'Legacy agent process identity unavailable'}
 $line=[regex]::Match($agent[0].CommandLine,'^(?:"node"|node|"[^"]+\\node\.exe")\s+"([^"]+)"\s+run\s*$',[Text.RegularExpressions.RegexOptions]::IgnoreCase)
 if(-not $line.Success -or [IO.Path]::GetFullPath($line.Groups[1].Value) -ine $req.legacy.entry){throw 'Legacy agent command differs from expected entry'}
 foreach($p in $tree){
  if($p.ProcessId -eq $engine.ProcessId -or $p.ProcessId -eq $agent[0].ProcessId){continue}
  if($p.ExecutablePath -ine $console){throw 'Legacy task has active or unsupported child work'}
 }
}
function Stop-Exact {
 $task=Require-Expected
 $instances=@(Instances)
 if($instances.Count -gt 1 -or ($instances.Count -eq 0 -and $task.State -eq 'Running')){throw 'Task instance cannot be established'}
 $engine=if($instances.Count -eq 1){[int]$instances[0].EnginePID}else{0}
 if($engine -ne $req.enginePid){throw 'Task instance changed'}
 $handles=[Collections.Generic.List[Diagnostics.Process]]::new()
 try{
  if($instances.Count -eq 1){
   $tree=@(Find-Tree $instances[0].EnginePID)
   if($req.legacy){Check-Legacy $tree $task}
   elseif($tree[0].ExecutablePath -ine $task.Actions[0].Execute){throw 'Trial task engine identity changed'}
   foreach($entry in $tree){
    $p=[Diagnostics.Process]::GetProcessById($entry.ProcessId)
    $null=$p.Handle
    if($p.HasExited -or [Math]::Abs(($p.StartTime-$entry.CreationDate).TotalSeconds) -gt 2 -or $p.MainModule.FileName -ine $entry.ExecutablePath){$p.Dispose();throw 'Task process identity changed'}
    $handles.Add($p)
   }
  }
  $null=Require-Expected
  if($task.Settings.Enabled){Disable-ScheduledTask -TaskName $name -TaskPath '\' | Out-Null}
  if($instances.Count -eq 1){Stop-ScheduledTask -TaskName $name -TaskPath '\'}
  foreach($p in $handles){if(-not $p.WaitForExit(15000)){throw 'Captured task process did not exit'}}
  Assert-Stopped (Current-Task)
 }finally{foreach($p in $handles){$p.Dispose()}}
}
switch($req.operation){
 'capture' {
  $task=Current-Task
  $instances=@(Instances)
  if($instances.Count -gt 1){throw 'Multiple task instances'}
  $engine=if($instances.Count -eq 1){[int]$instances[0].EnginePID}else{0}
  @{action=@{execute=[string]$task.Actions[0].Execute;arguments=[string]$task.Actions[0].Arguments};state=$task.State.ToString();enabled=[bool]$task.Settings.Enabled;enginePid=$engine;definition=[Convert]::ToBase64String((Definition))}|ConvertTo-Json -Compress
 }
 'check-write' {Assert-TaskWriteAccess}
 'check-disabled-original' {Assert-DisabledOriginal}
 'check-restart' {
  $task=Require-Expected
  Assert-Stopped $task
  if($task.Settings.RestartCount -ne 999 -or $task.Settings.RestartInterval -cne 'PT1M'){throw 'Unexpected installer restart policy'}
  'confirmed'
 }
 'stop' {Stop-Exact}
 'replace' {
  $task=Require-Expected
  Assert-Stopped $task
  $action=ConvertFrom-Json $env:SSH_MCP_TASK_REPLACEMENT
  $new=New-ScheduledTaskAction -Execute $action.execute -Argument $action.arguments
  # Set-ScheduledTask can retain the old RestartOnFailure interval without
  # its required Count (0x80041319). Carry both values across together.
  $restart=@{}
  if($task.Settings.RestartCount -gt 0){
   $restart.RestartCount=$task.Settings.RestartCount
   $restart.RestartInterval=[Xml.XmlConvert]::ToTimeSpan($task.Settings.RestartInterval)
  }
  $settings=New-ScheduledTaskSettingsSet @restart -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -StartWhenAvailable -MultipleInstances IgnoreNew
  $settings.Enabled=$false
  Set-ScheduledTask -TaskName $name -TaskPath '\' -Action $new -Settings $settings | Out-Null
  $after=Current-Task
  Assert-Stopped $after
  if($after.Actions[0].Execute -cne $action.execute -or $after.Actions[0].Arguments -cne $action.arguments){throw 'Native task selection not confirmed'}
 }
 'start' {
  $task=Require-Expected
  Assert-Stopped $task
  Enable-ScheduledTask -TaskName $name -TaskPath '\' | Out-Null
  $after=Current-Task
  if($after.State -eq 'Ready'){Start-ScheduledTask -TaskName $name -TaskPath '\'}
  elseif($after.State -ne 'Running'){throw 'Native task start not confirmed'}
 }
 default {throw 'Unknown task maintenance operation'}
}
`;
export function createWindowsTaskMaintenance(name = "ssh-mcp-pro-agent") {
  if (process.platform !== "win32" || !process.env.SystemRoot)
    throw new Error("Windows task maintenance requires Windows");
  if (name !== "ssh-mcp-pro-agent" && !/^ssh-mcp-pro-fixture-[a-f0-9-]{36}$/u.test(name))
    throw new Error("Unsupported native task name");
  const shell = join(
    process.env.SystemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  function operation(
    operation: string,
    digest?: string,
    legacy?: WindowsLegacyIdentity,
    replacement?: WindowsTaskAction,
    enginePid?: number,
    original?: { definition: string; definitionSha256: string },
  ) {
    return execFileSync(
      shell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", taskScript],
      {
        env: {
          ...process.env,
          SSH_MCP_TASK_MAINTENANCE: JSON.stringify({
            name,
            operation,
            digest,
            legacy,
            enginePid,
            originalDigest: original?.definitionSha256,
          }),
          ...(original ? { SSH_MCP_TASK_ORIGINAL: original.definition } : {}),
          SSH_MCP_TASK_REPLACEMENT: replacement
            ? JSON.stringify(actionSchema.parse(replacement))
            : "",
        },
        timeout: 60_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      },
    ).trim();
  }
  function capture(): WindowsTaskSnapshot {
    const state = snapshotSchema.parse(JSON.parse(operation("capture")));
    const bytes = Buffer.from(state.definition, "base64");
    if (bytes.length > 1024 * 1024 || bytes.toString("base64") !== state.definition)
      throw new Error("Invalid native task definition");
    return { ...state, definitionSha256: createHash("sha256").update(bytes).digest("hex") };
  }
  return {
    capture,
    assertWriteAccess(snapshot: WindowsTaskSnapshot) {
      let result: string;
      try {
        result = operation("check-write", snapshot.definitionSha256);
      } catch {
        throw new Error(
          "Native task write authority could not be established; inspect the task permissions before maintenance",
        );
      }
      if (result !== "allowed")
        throw new Error(
          "Current Windows token lacks task maintenance rights; use an authorized local administrator session",
        );
    },
    assertRestartPolicy(snapshot: WindowsTaskSnapshot) {
      if (operation("check-restart", snapshot.definitionSha256) !== "confirmed")
        throw new Error("Installer restart policy could not be verified");
    },
    assertDisabledOriginal(
      snapshot: WindowsTaskSnapshot,
      original: { definition: string; definitionSha256: string },
    ) {
      if (snapshot.enabled || snapshot.state !== "Disabled" || snapshot.enginePid !== 0)
        throw new Error("Recovery requires a stopped, disabled original task");
      // A single Windows environment value is bounded by the OS. Refuse
      // oversized definitions rather than relaxing the equality check.
      if (original.definition.length > 24_000)
        throw new Error("Preserved Windows task definition exceeds recovery comparison bound");
      if (
        operation(
          "check-disabled-original",
          snapshot.definitionSha256,
          undefined,
          undefined,
          undefined,
          original,
        ) !== "matched"
      )
        throw new Error("Disabled original Windows task definition could not be verified");
    },
    stop: (snapshot: WindowsTaskSnapshot, legacy?: WindowsLegacyIdentity) => {
      operation("stop", snapshot.definitionSha256, legacy, undefined, snapshot.enginePid);
    },
    replace: (snapshot: WindowsTaskSnapshot, action: WindowsTaskAction) => {
      operation("replace", snapshot.definitionSha256, undefined, action);
    },
    start: (snapshot: WindowsTaskSnapshot) => {
      operation("start", snapshot.definitionSha256);
    },
  };
}
