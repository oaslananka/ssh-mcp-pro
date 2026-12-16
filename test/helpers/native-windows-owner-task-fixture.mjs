// Hosted-only test task. A fixed product task name is necessary to exercise
// the real owner command; refuse all preexisting tasks, including foreign ones.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import {
  createWindowsTaskController,
  waitForWindowsReadiness,
} from "../../dist/remote/agent-windows-install.js";
import { createWindowsTaskMaintenance } from "../../dist/remote/agent-windows-task-maintenance.js";
import { readWindowsSupervisorState } from "../../dist/remote/agent-windows-status.js";
import { assertPrivateSupervisorPaths } from "../../dist/remote/agent-supervisor-permissions.js";
import { assertWindowsOwnedTree } from "../../dist/remote/agent-windows-tree-permissions.js";

export function assertHostedRunner() {
  assert.equal(process.platform, "win32");
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  assert(process.env.SystemRoot);
}
function powershell(script, env) {
  return execFileSync(
    join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, ...env },
      encoding: "utf8",
      timeout: 30000,
      maxBuffer: 65536,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}
function assertFixtureRoot(root) {
  assert(lstatSync(root).isDirectory());
  const actual = realpathSync.native(root);
  assert.equal(actual.toLowerCase(), root.toLowerCase());
  assert.equal(dirname(actual).toLowerCase(), realpathSync.native(tmpdir()).toLowerCase());
  const leaf = basename(actual);
  const prefix = "ssh-native-windows-crash-";
  assert(leaf.startsWith(prefix) && leaf.length === prefix.length + 6);
}
export function protectRoot(root) {
  assertHostedRunner();
  assertFixtureRoot(root);
  powershell(
    String.raw`
$ErrorActionPreference='Stop'
$path=$env:SSH_MCP_FIXTURE_ROOT
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$acl=[Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($sid)
$acl.SetAccessRuleProtection($true,$false)
foreach($principal in @($sid,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'),[Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))){
 $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($principal,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
}
[IO.Directory]::SetAccessControl($path,$acl)
`,
    { SSH_MCP_FIXTURE_ROOT: root },
  );
  assertPrivateSupervisorPaths([{ path: root, kind: "directory" }]);
}
// The pinned setup-node runner executable may reside in a shared tool cache.
// Retain its exact bytes in the protected fixture root, with inherited private
// ACLs; never change the cache or override the product's tool ownership check.
export function prepareFixtureNode(root) {
  assertHostedRunner();
  assertFixtureRoot(root);
  const source = realpathSync.native(process.execPath);
  const bytes = readFileSync(source);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const node = join(root, "node.exe");
  writeFileSync(node, bytes, { flag: "wx", mode: 0o600, flush: true });
  assertPrivateSupervisorPaths([
    { path: root, kind: "directory" },
    { path: node, kind: "file" },
  ]);
  assert.equal(createHash("sha256").update(readFileSync(node)).digest("hex"), digest);
  assertWindowsOwnedTree(node, "tool", false);
  console.log("PASS: exact fixture Node bytes and native tool ownership verified");
  return node;
}
async function waitFor(check, message, timeout = 120000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(250);
  }
  throw Error(message);
}
export function taskFixture(root, config, deviceId, baseline, action) {
  assertHostedRunner();
  assertFixtureRoot(root);
  assert.equal(config, join(root, "agent.json"));
  const controller = createWindowsTaskController();
  const maintenance = createWindowsTaskMaintenance();
  assert.equal(controller.inspect(), null, "Existing standard task; refusing fixture");
  controller.assertNoKnownAgents();
  let digest;
  const ready = join(root, "worker-ready"),
    error = join(root, "worker-error"),
    stopped = join(root, "worker-stopped");
  function assertOwned() {
    const task = maintenance.capture();
    assert.deepEqual(task.action, action);
    assert.equal(task.definitionSha256, digest, "Fixture task definition changed");
    assert.equal(task.enabled, true);
    return task;
  }
  // The scheduler abruptly stops only the exact task created in this fixture.
  // Verify owner, immutable XML digest and exact current instance in one call.
  function nativeOperation(operation, enginePid) {
    powershell(
      String.raw`
$ErrorActionPreference='Stop'
$req=ConvertFrom-Json $env:SSH_MCP_FIXTURE_TASK
$name='ssh-mcp-pro-agent'
$task=Get-ScheduledTask -TaskName $name -TaskPath '\'
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$owner=[Security.Principal.NTAccount]::new($task.Principal.UserId).Translate([Security.Principal.SecurityIdentifier]).Value
if($owner -cne $sid -or $task.Principal.LogonType -ne 3 -or $task.Principal.RunLevel -ne 0){throw 'Unexpected fixture task principal'}
$xml=[Text.Encoding]::UTF8.GetBytes((Export-ScheduledTask -TaskName $name -TaskPath '\'))
$sha=[Security.Cryptography.SHA256]::Create()
try{$digest=[BitConverter]::ToString($sha.ComputeHash($xml)).Replace('-','').ToLowerInvariant()}finally{$sha.Dispose()}
if($digest -cne $req.digest){throw 'Fixture task definition changed'}
$service=New-Object -ComObject Schedule.Service
$service.Connect()
$instances=@($service.GetRunningTasks(0)|Where-Object {$_.Path -eq ('\'+$name)})
if($req.operation -eq 'crash'){
 if($instances.Count -ne 1 -or [int]$instances[0].EnginePID -ne $req.enginePid -or $task.State -ne 'Running'){throw 'Fixture task instance changed'}
 Stop-ScheduledTask -TaskName $name -TaskPath '\'
}elseif($req.operation -eq 'remove'){
 if($instances.Count -ne 0 -or $task.State -ne 'Ready'){throw 'Fixture task is not stopped'}
 Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false
}else{throw 'Unknown fixture operation'}
`,
      { SSH_MCP_FIXTURE_TASK: JSON.stringify({ operation, digest, enginePid }) },
    );
  }
  async function waitStopped() {
    await waitFor(() => {
      const task = assertOwned();
      return task.state === "Ready" && task.enginePid === 0;
    }, "Fixture task did not stop");
  }
  controller.register(action);
  const created = maintenance.capture();
  assert.deepEqual(created.action, action);
  digest = created.definitionSha256;
  assertOwned();
  maintenance.assertWriteAccess(created);
  assert.deepEqual(
    maintenance.capture(),
    created,
    "Read-only write-authority probe changed the task",
  );
  console.log("PASS: native Windows task write authority verified without mutation");
  return {
    start() {
      const task = assertOwned();
      assert.equal(task.state, "Ready");
      for (const p of [ready, error, stopped]) if (existsSync(p)) rmSync(p);
      controller.start(action);
    },
    async awaitReady() {
      await waitFor(() => existsSync(ready) || existsSync(error), "Fixture readiness timeout");
      if (existsSync(error)) throw Error(readFileSync(error, "utf8"));
      const result = await waitForWindowsReadiness(config, deviceId, baseline, action, controller);
      assert.equal(result.service, "connected");
    },
    async crash() {
      const task = assertOwned();
      const observed = readWindowsSupervisorState(config);
      assert(observed && observed.hostPid === task.enginePid && observed.phase === "ready");
      const job = controller.inspectJob(observed.jobName);
      assert(
        job.pids.includes(task.enginePid) && job.pids.includes(observed.pid) && job.assigned >= 3,
      );
      nativeOperation("crash", task.enginePid);
      await waitStopped();
    },
    async gracefulStop() {
      const task = assertOwned();
      assert.equal(task.state, "Running");
      const observed = readWindowsSupervisorState(config);
      assert(observed && observed.hostPid === task.enginePid);
      writeFileSync(join(root, ".supervisor-stop-" + observed.jobName.slice(-32)), "", {
        flag: "wx",
        mode: 0o600,
      });
      await waitStopped();
      assert(existsSync(stopped), "Fixture did not confirm graceful stop");
    },
    async awaitRejected(pattern) {
      await waitFor(() => existsSync(error) || existsSync(ready), "Fixture rejection timeout");
      assert(existsSync(error), "Fixture unexpectedly connected");
      assert.match(readFileSync(error, "utf8"), pattern);
      await waitStopped();
    },
    definitionDigest: () => assertOwned().definitionSha256,
    async cleanup() {
      const task = assertOwned();
      if (task.state === "Running") {
        nativeOperation("crash", task.enginePid);
        await waitStopped();
      }
      nativeOperation("remove", 0);
      assert.equal(controller.inspect(), null);
    },
  };
}
