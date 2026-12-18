// This hosted-only proof registers a uniquely named inert task, never starts
// it, and never accesses an enrolled device or an existing product task.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { createWindowsTaskMaintenance } from "../../dist/remote/agent-windows-task-maintenance.js";
import { assertHostedRunner } from "./native-windows-owner-task-fixture.mjs";

assertHostedRunner();
const name = "ssh-mcp-pro-fixture-" + randomUUID();
const shell = join(
  process.env.SystemRoot,
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);
function run(script) {
  return execFileSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, SSH_MCP_FIXTURE: name },
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 65_536,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
function definition(xml) {
  const bytes = Buffer.from(xml, "utf8");
  return {
    definition: bytes.toString("base64"),
    definitionSha256: createHash("sha256").update(bytes).digest("hex"),
  };
}
const maintenance = createWindowsTaskMaintenance(name);
let created = false;
try {
  run(String.raw`
$ErrorActionPreference='Stop'
$name=$env:SSH_MCP_FIXTURE
if(Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue){throw 'Fixture already exists'}
$action=New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/d /c exit 0'
$principal=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$settings=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $action -Principal $principal -Settings $settings|Out-Null
`);
  created = true;
  const original = maintenance.capture();
  assert.equal(original.state, "Ready");
  assert.equal(original.enginePid, 0);
  maintenance.assertWriteAccess(original);
  assert.throws(() => maintenance.assertDisabledOriginal(original, original));
  maintenance.stop(original);
  const stopped = maintenance.capture();
  assert.equal(stopped.state, "Disabled");
  assert.equal(stopped.enginePid, 0);
  maintenance.assertDisabledOriginal(stopped, original);
  maintenance.assertRestartPolicy(stopped);
  assert.throws(() =>
    maintenance.assertDisabledOriginal(stopped, { ...original, definitionSha256: "0".repeat(64) }),
  );
  const xml = Buffer.from(original.definition, "base64").toString("utf8");
  const different = xml.replace("cmd.exe", "not-the-original.exe");
  assert.notEqual(different, xml);
  assert.throws(() => maintenance.assertDisabledOriginal(stopped, definition(different)));
  // The input parser refuses DTDs even when the supplied digest is correct.
  const dtd = xml.replace("?>", '?><!DOCTYPE Task [<!ENTITY probe "fixture">]>');
  assert.notEqual(dtd, xml);
  assert.throws(() => maintenance.assertDisabledOriginal(stopped, definition(dtd)));
  assert.deepEqual(maintenance.capture(), stopped);
  // Exercise the real native replacement, with an inert encoded argument as
  // long as the observed owner fallback, but do not enable or start the task.
  const prefix = "-NoLogo -NoProfile -NonInteractive -EncodedCommand ";
  const argument =
    prefix +
    Buffer.from(
      "exit 0 #" + "x".repeat(Math.floor(((29979 - prefix.length) * 3) / 8) - 8),
      "utf16le",
    ).toString("base64");
  const action = { execute: shell, arguments: argument };
  maintenance.replace(stopped, action);
  const after = maintenance.capture();
  assert.deepEqual(after.action, action);
  assert.equal(after.enabled, false);
  const replacedXml = Buffer.from(after.definition, "base64").toString("utf8");
  assert.match(replacedXml, /<Count>999<\/Count>/u);
  assert.match(replacedXml, /<Interval>PT1M<\/Interval>/u);
  assert.equal(after.enginePid, 0);
  assert.throws(() => maintenance.assertDisabledOriginal(after, original));
  console.log(
    "PASS: native disabled-original equality, mismatch rejection, and inert task replacement",
  );
} finally {
  if (created) {
    run(String.raw`
$ErrorActionPreference='Stop'
$name=$env:SSH_MCP_FIXTURE
Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false
if(Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue){throw 'Fixture not removed'}
`);
  }
}
