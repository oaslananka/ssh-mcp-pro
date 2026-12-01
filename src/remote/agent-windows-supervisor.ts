import { consumeWindowsRecoveryRequest } from "./agent-supervisor-recovery-request.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { createWindowsTaskMaintenance } from "./agent-windows-task-maintenance.js";
import { publishWindowsSupervisorState } from "./agent-windows-status.js";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { assertNoExternalWindowsAgents } from "./agent-windows-process-scan.js";
import { createWindowsContainment, validJobName } from "./agent-windows-containment.js";
import { windowsJobCompile } from "./agent-windows-job-native.js";
import { runLocalSupervisor } from "./agent-supervisor-service.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import { parseSupervisorArguments } from "./agent-supervisor-arguments.js";

function isLocalDrivePath(path: string): boolean {
  const drive = path.charCodeAt(0);
  return (
    ((drive >= 65 && drive <= 90) || (drive >= 97 && drive <= 122)) && path.slice(1, 3) === ":\\"
  );
}

function localPath(path: string, leaf?: string): string {
  if (
    path.length > 32767 ||
    !isLocalDrivePath(path) ||
    Array.from(path).some((char) => char.charCodeAt(0) < 32 || char === '"' || char === "%") ||
    (leaf && win32.basename(path).toLowerCase() !== leaf)
  )
    throw new Error("Expected a trusted absolute local Windows path");
  return win32.normalize(path);
}
function quote(value: string): string {
  return "'" + value.replaceAll("'", "''") + "'";
}

/** Internal task action builder. Paths refer to an already trusted installed
 * Node and supervisor package. Does not register or modify a task. */
export function buildWindowsTaskHost(
  nodePath: string,
  entryPath: string,
  argv: readonly string[],
  systemRoot: string,
  configPath?: string,
) {
  parseSupervisorArguments(argv, "supervise-windows");
  const node = localPath(nodePath, "node.exe");
  const entry = localPath(entryPath);
  if (!["agent-bin.js", "agent.mjs"].includes(win32.basename(entry).toLowerCase()))
    throw new Error("Expected a verified agent launcher path");
  const root = localPath(systemRoot);
  const command = [
    windowsJobCompile,
    '$env:SSHAUTOMATOR_JOB_NAME="Local\\ssh-mcp-pro-"+[guid]::NewGuid().ToString("N")',
    "[SshMcpNativeJob]::EnterHost($env:SSHAUTOMATOR_JOB_NAME)",
    "$env:SSHAUTOMATOR_JOB_HOST_PID=[string]$PID",
    "Remove-Item Env:NODE_OPTIONS,Env:NODE_PATH,Env:SSHAUTOMATOR_SUPERVISOR_NONCE -ErrorAction SilentlyContinue",
    ...(configPath ? ["$env:SSHAUTOMATOR_AGENT_CONFIG=" + quote(localPath(configPath))] : []),
    "& " + [node, entry, "supervise-windows", ...argv].map(quote).join(" "),
    "exit $LASTEXITCODE",
  ].join("\n");
  const args =
    "-NoLogo -NoProfile -NonInteractive -EncodedCommand " +
    Buffer.from(command, "utf16le").toString("base64");
  if (args.length > 30000) throw new Error("Native task action is too long");
  return {
    execute: win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    arguments: args,
  };
}

/** Read only the exact generated task action. Never execute decoded text. */
export function inspectWindowsRecoveryAction(
  action: { execute: string; arguments: string },
  configPath: string,
  deviceId: string,
  systemRoot: string,
) {
  const error = () => new Error("Unsupported or changed native supervisor task definition");
  const prefix = "-NoLogo -NoProfile -NonInteractive -EncodedCommand ";
  if (action.arguments.length > 30000 || !action.arguments.startsWith(prefix)) throw error();
  const script = Buffer.from(action.arguments.slice(prefix.length), "base64").toString("utf16le");
  const line = script.split("\n").at(-2) ?? "";
  const values = [...line.matchAll(/'((?:[^']|'')*)'/gu)].map((match) =>
    match[1]!.replaceAll("''", "'"),
  );
  const [node, entry, command, ...argv] = values;
  if (
    !node ||
    !entry ||
    command !== "supervise-windows" ||
    argv.length !== 4 ||
    argv[0] !== deviceId ||
    win32.basename(entry).toLowerCase() !== "agent.mjs"
  )
    throw error();
  const { baseline } = parseSupervisorArguments(argv, "recover-windows");
  const expected = buildWindowsTaskHost(node, entry, argv, systemRoot, configPath);
  if (expected.execute !== action.execute || expected.arguments !== action.arguments) throw error();
  return { node, entry, baseline };
}

/** A unique per-invocation marker, only within the private enrollment directory.
 * No file contents are read and redirected or nonempty markers are ignored. */
export function watchWindowsStop(path: string, controller: AbortController): () => void {
  const timer = setInterval(() => {
    try {
      const entry = lstatSync(path);
      if (entry.isFile() && entry.nlink === 1 && entry.size === 0) controller.abort();
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
        controller.abort();
    }
  }, 250);
  return () => clearInterval(timer);
}

function consumeRecovery(configPath: string, deviceId: string): string | undefined {
  return consumeWindowsRecoveryRequest(
    join(dirname(configPath), "updates", "supervisor"),
    () => readSupervisorEnrollment(configPath, deviceId),
    () => {
      const task = createWindowsTaskMaintenance().capture();
      if (task.state !== "Running" || !task.enabled || task.enginePid !== process.ppid)
        throw new Error("Recovery requires the authorized native task instance");
      return task.definitionSha256;
    },
  );
}

const defaults = {
  createContainment: createWindowsContainment,
  jobName: () => process.env.SSHAUTOMATOR_JOB_NAME,
  configPath: () =>
    process.env.SSHAUTOMATOR_AGENT_CONFIG ?? join(homedir(), ".sshautomator", "agent.json"),
  assertPrivate: assertPrivateSupervisorPaths,
  watchStop: watchWindowsStop,
  run: runLocalSupervisor,
  report: (state: string) => process.stdout.write("Supervisor: " + state + "\n"),
  publishState: publishWindowsSupervisorState,
  assertNoOtherAgents: () => assertNoExternalWindowsAgents(),
  consumeRecovery,
};

function parseWindowsRecoveryArguments(argv: string[]) {
  const last = argv.at(-1);
  const expectedId = last?.startsWith("--recover-lease=")
    ? last.slice("--recover-lease=".length)
    : undefined;
  if (
    expectedId !== undefined &&
    (expectedId.length !== 36 ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(expectedId))
  )
    throw new Error(
      "Usage: supervise-windows DEVICE VERSION SHA256 SOURCE_SHA [--offline] [--recover-lease=UUID]",
    );
  return {
    options: parseSupervisorArguments(
      expectedId === undefined ? argv : argv.slice(0, -1),
      "supervise-windows",
    ),
    expectedId,
  };
}

/** Only callable under the dedicated job host. Explicit recovery additionally
 * requires the exact old lease, same-logon native proof and external exclusion.
 * Ordinary scheduled task actions never embed recovery authorization. */
export async function runWindowsSupervisor(
  argv: string[],
  deps: Omit<typeof defaults, "publishState" | "assertNoOtherAgents" | "consumeRecovery"> & {
    publishState?: typeof publishWindowsSupervisorState;
    consumeRecovery?: typeof consumeRecovery;
    assertNoOtherAgents?: typeof defaults.assertNoOtherAgents;
  } = defaults,
): Promise<void> {
  const { options, expectedId: explicitRecovery } = parseWindowsRecoveryArguments(argv);
  const containment = deps.createContainment();
  const job = deps.jobName();
  if (!validJobName(job)) throw new Error("Invalid native Windows job identity");
  const configPath = deps.configPath();
  deps.assertPrivate([
    { path: dirname(configPath), kind: "directory" },
    { path: configPath, kind: "file" },
  ]);
  const requested = deps.consumeRecovery?.(configPath, options.deviceId);
  if (requested && explicitRecovery) throw new Error("Conflicting recovery authorizations");
  const expectedId = requested ?? explicitRecovery;
  const request = join(dirname(configPath), ".supervisor-stop-" + job.slice(-32));
  const controller = new AbortController();
  const stopWatching = deps.watchStop(request, controller);
  try {
    deps.report("local stop request path: " + request);
    await deps.run({
      ...options,
      configPath,
      containment,
      ...(expectedId === undefined
        ? {}
        : {
            recovery: {
              expectedId,
              proveOwnership: (previous) =>
                containment.assertRecoveryOwnership(
                  previous,
                  deps.assertNoOtherAgents ?? defaults.assertNoOtherAgents,
                ),
            },
          }),
      signal: controller.signal,
      report: (phase) => {
        deps.publishState?.(configPath, {
          schema: 1,
          deviceId: options.deviceId,
          baseline: options.baseline,
          jobName: job,
          pid: process.pid,
          hostPid: process.ppid,
          phase,
        });
        deps.report(phase);
      },
    });
  } finally {
    stopWatching();
  }
}

/** Run a verified reconstructed legacy runtime in the same native job
 * containment. Its old readiness acknowledgement is not a signed new proof. */
export function buildWindowsLegacyTaskHost(
  nodePath: string,
  entryPath: string,
  configPath: string,
  deviceId: string,
  systemRoot: string,
) {
  if (!/^[a-zA-Z0-9_-]{1,256}$/u.test(deviceId)) throw new Error("Invalid legacy device identity");
  const node = localPath(nodePath, "node.exe");
  const entry = localPath(entryPath, "agent-bin.js");
  const config = localPath(configPath);
  const marker = win32.join(win32.dirname(config), "windows-legacy-ready.json");
  const command = [
    windowsJobCompile,
    '$env:SSHAUTOMATOR_JOB_NAME="Local\\ssh-mcp-pro-"+[guid]::NewGuid().ToString("N")',
    "[SshMcpNativeJob]::EnterHost($env:SSHAUTOMATOR_JOB_NAME)",
    "Remove-Item Env:NODE_OPTIONS,Env:NODE_PATH,Env:SSHAUTOMATOR_SUPERVISOR_NONCE -ErrorAction SilentlyContinue",
    "$env:SSHAUTOMATOR_AGENT_CONFIG=" + quote(config),
    "$marker=" + quote(marker),
    "$device=" + quote(deviceId),
    "$temp=$marker+'.'+[guid]::NewGuid().ToString('N')+'.tmp'",
    "$ErrorActionPreference='Continue'",
    "try {",
    "  Remove-Item -LiteralPath $marker -ErrorAction SilentlyContinue",
    "  & " + [node, entry, "run"].map(quote).join(" ") + " 2>&1 | ForEach-Object {",
    "    $line=[string]$_",
    "    if($line -ceq ('Agent connected: '+$device)){",
    "      $state=@{deviceId=$device;hostPid=$PID;jobName=$env:SSHAUTOMATOR_JOB_NAME}|ConvertTo-Json -Compress",
    "      [IO.File]::WriteAllText($temp,$state,[Text.UTF8Encoding]::new($false))",
    "      Move-Item -LiteralPath $temp -Destination $marker -Force -ErrorAction Stop",
    "    } elseif($line.StartsWith('Agent connection lost;') -or $line.StartsWith('Agent WebSocket connection closed')){Remove-Item -LiteralPath $marker -ErrorAction SilentlyContinue}",
    "    Write-Output $line",
    "  }",
    "  exit $LASTEXITCODE",
    "} finally {Remove-Item -LiteralPath $marker,$temp -ErrorAction SilentlyContinue}",
  ].join("\n");
  const args =
    "-NoLogo -NoProfile -NonInteractive -EncodedCommand " +
    Buffer.from(command, "utf16le").toString("base64");
  if (args.length > 30000) throw new Error("Native legacy task action is too long");
  return {
    execute: win32.join(
      localPath(systemRoot),
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
    arguments: args,
  };
}
