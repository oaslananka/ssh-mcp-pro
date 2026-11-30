import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import { matchesWindowsReadiness, readWindowsSupervisorState } from "./agent-windows-status.js";
import { windowsJobCompile } from "./agent-windows-job-native.js";
import type { StagedReference } from "./agent-update-journal.js";

export type WindowsTaskAction = { execute: string; arguments: string };
const taskSchema = z.strictObject({
  state: z.string(),
  execute: z.string(),
  arguments: z.string(),
  principalMatches: z.boolean(),
  enginePid: z.number().int().nonnegative(),
});
const jobSchema = z.object({
  flags: z.number().int(),
  assigned: z.number().int().positive(),
  pids: z.array(z.number().int().positive()).max(256),
  consolePids: z.array(z.number().int().positive()).max(256),
});
type TaskSnapshot = z.infer<typeof taskSchema>;
const nativeScript = String.raw`
$ErrorActionPreference='Stop'
$req=ConvertFrom-Json $env:SSH_MCP_TASK_REQUEST
$name=$req.name
function Find-Task {
  $matches=@(Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue)
  if($matches.Count -gt 1){throw 'Ambiguous native task'}
  if($matches.Count -eq 1){return $matches[0]}
}
function Same-Owner($task){
  $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $account=New-Object Security.Principal.NTAccount($task.Principal.UserId)
  return ($account.Translate([Security.Principal.SecurityIdentifier]).Value -eq $sid -and $task.Principal.LogonType -eq 3 -and $task.Principal.RunLevel -eq 0)
}
function Require-Action($task){
  if(-not $task -or -not (Same-Owner $task) -or @($task.Actions).Count -ne 1 -or $task.Actions[0].Execute -cne $req.action.execute -or $task.Actions[0].Arguments -cne $req.action.arguments){throw 'Native task ownership or action changed'}
}
$task=Find-Task
switch($req.operation){
 'inspect' {
  if(-not $task){'null';break}
  $action=@($task.Actions)
  $engine=0
  if($task.State -eq 'Running'){
    $service=New-Object -ComObject Schedule.Service
    $service.Connect()
    $instances=@($service.GetRunningTasks(0)|Where-Object {$_.Path -eq ('\'+$name)})
    if($instances.Count -eq 1){$engine=[int]$instances[0].EnginePID}
  }
  $owner=(Same-Owner $task)
  if($action.Count -ne 1){throw 'Unexpected native task actions'}
  @{state=$task.State.ToString();execute=[string]$action[0].Execute;arguments=[string]$action[0].Arguments;principalMatches=$owner;enginePid=$engine}|ConvertTo-Json -Compress
 }
 'scan' {
  $pattern='(?i)(?:ssh-mcp-pro-agent(?:\.cmd)?|agent-bin\.js|agent\.mjs|ssh-mcp-pro(?:@[\w.-]+)?)(?:"|\s)+(?:run|remote|supervise-windows)\b'
  $other=@(Get-CimInstance Win32_Process|Where-Object {$_.ProcessId -ne $req.pid -and $_.CommandLine -match $pattern})
  if($other.Count -gt 0){throw 'Another known agent process exists; stop the foreground agent first'}
 }
 'register' {
  if($task){throw 'Existing agent task requires maintenance migration'}
  $identity=[Security.Principal.WindowsIdentity]::GetCurrent().Name
  $principal=New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
  $action=New-ScheduledTaskAction -Execute $req.action.execute -Argument $req.action.arguments
  $trigger=New-ScheduledTaskTrigger -AtLogOn -User $identity
  $settings=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -StartWhenAvailable -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'ssh-mcp-pro verified agent supervisor' | Out-Null
 }
 'start' {
  Require-Action $task
  if($task.State -ne 'Ready'){throw 'Native task is not ready for an exclusive start'}
  Start-ScheduledTask -TaskName $name -TaskPath '\'
 }
 default {throw 'Unsupported task operation'}
}
`;
function powershell(): string {
  if (process.platform !== "win32" || !process.env.SystemRoot)
    throw new Error("Native task setup requires Windows");
  return join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}
function native(command: string, env: NodeJS.ProcessEnv): string {
  return execFileSync(
    powershell(),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
    {
      env: { ...process.env, ...env },
      encoding: "utf8",
      timeout: 30000,
      maxBuffer: 128 * 1024,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
}
export interface WindowsTaskController {
  inspect(): TaskSnapshot | null;
  assertNoKnownAgents(): void;
  register(action: WindowsTaskAction): void;
  start(action: WindowsTaskAction): void;
  inspectJob(jobName: string): z.infer<typeof jobSchema>;
}
export function createWindowsTaskController(name = "ssh-mcp-pro-agent"): WindowsTaskController {
  if (name !== "ssh-mcp-pro-agent" && !/^ssh-mcp-pro-fixture-[a-f0-9-]{36}$/u.test(name))
    throw new Error("Unsupported native task name");
  const operation = (operation: string, action?: WindowsTaskAction) =>
    native(nativeScript, {
      SSH_MCP_TASK_REQUEST: JSON.stringify({ name, operation, action, pid: process.pid }),
    });
  return {
    inspect: () => taskSchema.nullable().parse(JSON.parse(operation("inspect"))),
    assertNoKnownAgents: () => {
      operation("scan");
    },
    register: (action) => {
      operation("register", action);
    },
    start: (action) => {
      operation("start", action);
    },
    inspectJob: (jobName) =>
      jobSchema.parse(
        JSON.parse(
          native(
            windowsJobCompile +
              "[SshMcpNativeJob]::Inspect($env:SSH_MCP_TASK_JOB) | ConvertTo-Json -Compress",
            { SSH_MCP_TASK_JOB: jobName },
          ),
        ),
      ),
  };
}
function assertAbsent(controller: WindowsTaskController): void {
  if (controller.inspect()) throw new Error("Existing agent task requires maintenance migration");
  controller.assertNoKnownAgents();
}
function sameAction(task: TaskSnapshot | null, action: WindowsTaskAction): task is TaskSnapshot {
  return (
    !!task &&
    task.principalMatches &&
    task.execute === action.execute &&
    task.arguments === action.arguments
  );
}
/** Register an absent task for an enrolled device. Never replaces an existing
 * native task, and confirms the signed supervisor connection, not just Running. */
export async function installFreshWindowsSupervisor(
  configPath: string,
  deviceId: string,
  baseline: StagedReference,
  action: WindowsTaskAction,
  enableAuto: () => void,
  controller = createWindowsTaskController(),
  timeoutMs = 90_000,
) {
  const config = resolve(configPath);
  assertPrivateSupervisorPaths([
    { path: dirname(config), kind: "directory" },
    { path: config, kind: "file" },
  ]);
  assertAbsent(controller);
  enableAuto();
  assertAbsent(controller);
  controller.register(action);
  controller.start(action);
  return waitForWindowsReadiness(config, deviceId, baseline, action, controller, timeoutMs);
}

export async function waitForWindowsReadiness(
  config: string,
  deviceId: string,
  baseline: StagedReference,
  action: WindowsTaskAction,
  controller: WindowsTaskController,
  timeoutMs = 90_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = controller.inspect();
    if (!sameAction(task, action)) throw new Error("Native task identity changed");
    if (task.state === "Running" && task.enginePid > 0) {
      const state = readWindowsSupervisorState(config);
      if (state?.phase === "ready" && state.hostPid === task.enginePid) {
        const job = controller.inspectJob(state.jobName);
        if (matchesWindowsReadiness(state, deviceId, baseline, task.enginePid, job)) {
          const after = controller.inspect();
          if (
            sameAction(after, action) &&
            after.state === "Running" &&
            after.enginePid === task.enginePid
          )
            return {
              service: "connected" as const,
              version: baseline.version,
              automaticUpdates: true as const,
            };
        }
      }
    }
    await delay(500);
  }
  throw new Error(
    "Native task did not confirm a signed connection; enrollment and task are preserved for local recovery",
  );
}
