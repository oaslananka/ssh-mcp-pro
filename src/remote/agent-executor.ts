import { ManagedProcessRegistry } from "./agent-managed-process.js";
import { runCommand, type AllowedExecutable, type ExecResult } from "./agent-command-runner.js";
import { inspectComputerFile, manageComputerFile } from "./agent-file-operations.js";
import { access, statfs } from "node:fs/promises";
import os from "node:os";
import { win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  appendBoundedOutput,
  finalizeBoundedOutput,
  type OutputAccumulator,
  readFileBounded,
  readFilePageBounded,
  readFileTailBounded,
} from "./agent-bounded-io.js";
import { isContainerAllowed, isServiceAllowed } from "./policy.js";
import { searchAuthorizedFileNames, type FileSearchInput } from "./agent-file-search.js";
import { searchAuthorizedFileContents, type ContentSearchInput } from "./agent-content-search.js";
import {
  withAuthorizedRead,
  writeAuthorizedFileAtomic,
  replaceAuthorizedText,
} from "./safe-file.js";
import { TOOL_CAPABILITY_MAP, isBrowserTool, isDesktopTool } from "./types.js";
import { createDesktopController } from "./agent-desktop-backends.js";
import type { DesktopController } from "./agent-desktop.js";
import {
  executeBrowserAction,
  type BrowserDispatchOutcome,
} from "./agent-browser-bridge-dispatch.js";
import type {
  ActionRequestEnvelope,
  ActionResultEnvelope,
  AgentPolicy,
  RemoteErrorCode,
} from "./types.js";
import { nowIso, randomToken, signEnvelope } from "./crypto.js";
import {
  assertSafeIdentifier,
  isLogFileTarget,
  managedResult,
  platformShell,
  posixSingleQuote,
  powerShell,
  requireByteCount,
  scalarActionArgument,
  type OutputChunkHandler,
} from "./agent-executor-helpers.js";

export { defaultHostMetadata } from "./agent-executor-helpers.js";

function cpuSample() {
  return os.cpus().reduce(
    (sum, { times }) => ({
      idle: sum.idle + times.idle,
      total: sum.total + times.idle + times.user + times.nice + times.sys + times.irq,
    }),
    { idle: 0, total: 0 },
  );
}

async function cpuUsage() {
  const start = cpuSample();
  await delay(200);
  const end = cpuSample();
  const total = end.total - start.total;
  const idle = end.idle - start.idle;
  return total > 0 && idle >= 0 && idle <= total
    ? Math.round((1000 * (total - idle)) / total) / 10
    : null;
}

async function windowsHealth() {
  const root = win32.parse(os.homedir()).root;
  const [cpu, disk] = await Promise.all([
    cpuUsage().catch(() => null),
    /^[a-z]:[\\/]$/iu.test(root) ? statfs(root).catch(() => null) : null,
  ]);
  return {
    UptimeSeconds: Math.floor(os.uptime()),
    CpuUsagePercent: cpu,
    HomeDrive: disk ? root : null,
    DiskTotalBytes: disk ? disk.blocks * disk.bsize : null,
    DiskAvailableBytes: disk ? disk.bavail * disk.bsize : null,
  };
}

/** Desktop results carry one image; stay below the 1 MiB agent WebSocket frame. */
const MAX_DESKTOP_RESULT_BYTES = 950_000;

export class AgentExecutor {
  private readonly processes = new ManagedProcessRegistry();
  private desktop: DesktopController | undefined;

  constructor(
    private policy: AgentPolicy,
    private readonly privateKeyPem: string,
    private readonly browserDispatch?: (
      action: ActionRequestEnvelope,
      timeoutMs: number,
    ) => Promise<BrowserDispatchOutcome>,
    private readonly onOutputChunk?: (
      action: ActionRequestEnvelope,
      stream: "stdout" | "stderr",
      chunk: Buffer,
    ) => void,
  ) {}

  get appliedPolicy(): AgentPolicy {
    return this.policy;
  }

  updatePolicy(policy: AgentPolicy): void {
    if (!policy.capabilities["shell.exec"]) this.processes.stopAll();
    if (!policy.capabilities["desktop.view"] && !policy.capabilities["desktop.control"]) {
      this.desktop?.dispose();
      this.desktop = undefined;
    }
    this.policy = policy;
  }

  hasManagedWork(): boolean {
    return this.processes.hasLiveProcesses();
  }

  dispose(): void {
    this.processes.dispose();
    this.desktop?.dispose();
    this.desktop = undefined;
  }

  async execute(action: ActionRequestEnvelope): Promise<ActionResultEnvelope> {
    const startedAt = nowIso();
    try {
      const result = await this.executeAllowed(action);
      return this.signResult({
        type: "action.result",
        action_id: action.action_id,
        agent_id: action.agent_id,
        nonce: randomToken(16),
        status: "ok",
        exit_code: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        started_at: startedAt,
        finished_at: nowIso(),
        truncated: result.truncated,
        ...(result.nextOffsetBytes === undefined
          ? {}
          : { next_offset_bytes: result.nextOffsetBytes }),
        signature: "",
      });
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? (error as { code: RemoteErrorCode }).code
          : "INTERNAL_ERROR";
      const message = error instanceof Error ? error.message : String(error);
      return this.signResult({
        type: "action.result",
        action_id: action.action_id,
        agent_id: action.agent_id,
        nonce: randomToken(16),
        status: "error",
        started_at: startedAt,
        finished_at: nowIso(),
        truncated: false,
        error_code: code,
        message,
        signature: "",
      });
    }
  }

  private async executeAllowed(action: ActionRequestEnvelope): Promise<ExecResult> {
    const requiredCapability = TOOL_CAPABILITY_MAP[action.tool];
    if (!requiredCapability) {
      throw Object.assign(new Error(`Unsupported action ${action.tool}`), {
        code: "UNSUPPORTED_PLATFORM" as const,
      });
    }
    if (action.capability !== requiredCapability) {
      throw Object.assign(
        new Error(
          `Tool ${action.tool} requires ${requiredCapability}, received ${action.capability}`,
        ),
        { code: "CAPABILITY_DENIED" as const },
      );
    }
    if (!this.policy.capabilities[requiredCapability]) {
      throw Object.assign(new Error(`Capability ${requiredCapability} is not enabled`), {
        code: "CAPABILITY_DENIED" as const,
      });
    }
    if (isBrowserTool(action.tool)) {
      return executeBrowserAction(
        action,
        this.policy.maxActionTimeoutSeconds,
        this.browserDispatch,
      );
    }
    if (isDesktopTool(action.tool)) {
      this.desktop ??= createDesktopController();
      const stdout = JSON.stringify(await this.desktop.execute(action.tool, action.args));
      if (Buffer.byteLength(stdout, "utf8") > MAX_DESKTOP_RESULT_BYTES) {
        throw Object.assign(new Error("Desktop result exceeds the transfer limit"), {
          code: "OUTPUT_TRUNCATED" as const,
        });
      }
      return { exitCode: 0, stdout, stderr: "", truncated: false };
    }
    const timeoutSeconds = Math.min(
      Number(action.args.timeout_seconds ?? this.policy.maxActionTimeoutSeconds),
      this.policy.maxActionTimeoutSeconds,
    );

    const streamChunk = this.onOutputChunk
      ? (stream: "stdout" | "stderr", chunk: Buffer) => this.onOutputChunk?.(action, stream, chunk)
      : undefined;

    switch (action.tool) {
      case "get_system_status":
        return this.getSystemStatus(timeoutSeconds);
      case "tail_logs":
        return this.tailLogs(
          scalarActionArgument(action.args.unit_or_file),
          timeoutSeconds,
          streamChunk,
        );
      case "restart_service":
        return this.restartService(
          scalarActionArgument(action.args.service ?? ""),
          timeoutSeconds,
          streamChunk,
        );
      case "docker_ps":
        return runCommand("docker", ["ps", "--format", "json"], {
          timeoutSeconds,
          maxOutputBytes: this.policy.maxOutputBytes,
          onChunk: streamChunk,
        });
      case "docker_logs":
        return this.dockerLogs(
          scalarActionArgument(action.args.container ?? ""),
          Number(action.args.lines ?? 100),
          timeoutSeconds,
          streamChunk,
        );
      case "docker_restart":
        return this.dockerRestart(
          scalarActionArgument(action.args.container ?? ""),
          timeoutSeconds,
          streamChunk,
        );
      case "file_search":
        return this.fileSearch(action.args);
      case "file_content_search":
        return this.fileContentSearch(action.args);
      case "file_read": {
        const hasPaging =
          action.args.offset_bytes !== undefined || action.args.max_bytes !== undefined;
        const offsetBytes = hasPaging
          ? requireByteCount(action.args.offset_bytes ?? 0, "offset_bytes", 0, 2_147_483_647)
          : 0;
        const maxBytes = hasPaging
          ? requireByteCount(
              action.args.max_bytes ?? this.policy.maxOutputBytes,
              "max_bytes",
              4,
              1_048_576,
            )
          : this.policy.maxOutputBytes;
        return this.fileRead(
          scalarActionArgument(action.args.path ?? ""),
          hasPaging ? { offsetBytes, maxBytes } : undefined,
        );
      }
      case "file_inspect":
        return this.jsonActionResult(await inspectComputerFile(this.policy, action.args));
      case "file_manage":
        if (action.args.operation === "copy" && !this.policy.capabilities["files.read"]) {
          throw Object.assign(new Error("Copying a file also requires files.read"), {
            code: "CAPABILITY_DENIED" as const,
          });
        }
        return this.jsonActionResult(await manageComputerFile(this.policy, action.args));
      case "file_replace":
        return this.fileReplace(action.args);
      case "file_write":
        return this.fileWrite(
          scalarActionArgument(action.args.path ?? ""),
          scalarActionArgument(action.args.content ?? ""),
        );
      case "process_start":
        return managedResult(
          await this.processes.start(
            action.user_id,
            action.agent_id,
            action.args,
            () => this.policy.capabilities["shell.exec"],
            streamChunk,
          ),
        );
      case "process_read":
        return managedResult(
          this.processes.read(action.user_id, action.agent_id, action.args, this.policy),
        );
      case "process_input":
        return managedResult(this.processes.input(action.user_id, action.agent_id, action.args));
      case "process_stop":
        return managedResult(this.processes.stop(action.user_id, action.agent_id, action.args));
      case "run_shell":
        return this.runShell(
          scalarActionArgument(action.args.command ?? ""),
          action.args.cwd ? scalarActionArgument(action.args.cwd) : undefined,
          timeoutSeconds,
          streamChunk,
        );
      case "run_shell_as_root":
        return this.runShellAsRoot(
          scalarActionArgument(action.args.command ?? ""),
          action.args.cwd ? scalarActionArgument(action.args.cwd) : undefined,
          timeoutSeconds,
          streamChunk,
        );
      default:
        throw Object.assign(new Error(`Unsupported action ${action.tool}`), {
          code: "UNSUPPORTED_PLATFORM" as const,
        });
    }
  }

  private async getSystemStatus(timeoutSeconds: number): Promise<ExecResult> {
    if (process.platform === "win32") {
      // Basic host facts do not require a shell, module loading or WMI.
      const result = Buffer.from(
        JSON.stringify({
          CsName: os.hostname(),
          OsName: os.type(),
          OsVersion: os.release(),
          CsTotalPhysicalMemory: os.totalmem(),
          ...(await windowsHealth()),
        }),
      );
      const stdout: OutputAccumulator = { bytes: 0, chunks: [], truncated: false };
      appendBoundedOutput(stdout, result, this.policy.maxOutputBytes);
      const bounded = finalizeBoundedOutput(stdout, this.policy.maxOutputBytes);
      return Promise.resolve({
        exitCode: 0,
        stdout: bounded.value.toString("utf8"),
        stderr: "",
        truncated: bounded.truncated,
      });
    }
    const command = [
      "uname -a",
      String.raw`{ if command -v uptime >/dev/null 2>&1; then uptime; elif [ -r /proc/uptime ]; then read -r seconds _ < /proc/uptime && printf 'Uptime: %s seconds\n' "$seconds"; else printf 'Uptime unavailable\n' >&2; exit 1; fi; }`,
      "df -h /",
    ].join(" && ");
    // A non-login shell respects the caller's PATH and avoids unexpected /etc/profile side effects.
    return runCommand("/bin/sh", ["-c", command], {
      timeoutSeconds,
      maxOutputBytes: this.policy.maxOutputBytes,
    });
  }

  private async tailLogs(
    target: string,
    timeoutSeconds: number,
    onChunk?: OutputChunkHandler,
  ): Promise<ExecResult> {
    if (!target) {
      throw Object.assign(new Error("unit_or_file is required"), {
        code: "POLICY_DENIED" as const,
      });
    }
    const isFileTarget = isLogFileTarget(target);
    if (isFileTarget) {
      return withAuthorizedRead(
        this.policy,
        target,
        "Log path is not allowed by local policy",
        "Log operation failed",
        async (file) => {
          const truncated = await readFileTailBounded(file, this.policy.maxOutputBytes);
          return {
            exitCode: 0,
            stdout: truncated.value.toString("utf8"),
            stderr: "",
            truncated: truncated.truncated,
          };
        },
      );
    }
    if (process.platform === "win32") {
      assertSafeIdentifier(target, "Log target");
      const escapedTarget = target.replaceAll("'", "''");
      return runCommand(
        "powershell.exe",
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Get-EventLog -LogName '${escapedTarget}' -Newest 100 | ConvertTo-Json -Compress`,
        ],
        { timeoutSeconds, maxOutputBytes: this.policy.maxOutputBytes, onChunk },
      );
    }
    assertSafeIdentifier(target, "Systemd unit");
    return runCommand("journalctl", ["-u", target, "-n", "100", "--no-pager"], {
      timeoutSeconds,
      maxOutputBytes: this.policy.maxOutputBytes,
      onChunk,
    });
  }

  private restartService(
    service: string,
    timeoutSeconds: number,
    onChunk?: OutputChunkHandler,
  ): Promise<ExecResult> {
    if (!service || !isServiceAllowed(this.policy, service)) {
      throw Object.assign(new Error("Service is not allowed by local policy"), {
        code: "POLICY_DENIED" as const,
      });
    }
    assertSafeIdentifier(service, "Service name");
    const shell: { command: AllowedExecutable; args: string[] } =
      process.platform === "win32"
        ? powerShell("Restart-Service -Name $args[0]", [service])
        : { command: "systemctl", args: ["restart", service] };
    return runCommand(shell.command, shell.args, {
      timeoutSeconds,
      maxOutputBytes: this.policy.maxOutputBytes,
      onChunk,
    });
  }

  private dockerLogs(
    container: string,
    lines: number,
    timeoutSeconds: number,
    onChunk?: OutputChunkHandler,
  ): Promise<ExecResult> {
    if (!container || !isContainerAllowed(this.policy, container)) {
      throw Object.assign(new Error("Container is not allowed by local policy"), {
        code: "POLICY_DENIED" as const,
      });
    }
    assertSafeIdentifier(container, "Container name");
    return runCommand("docker", ["logs", "--tail", String(Math.min(lines, 500)), container], {
      timeoutSeconds,
      maxOutputBytes: this.policy.maxOutputBytes,
      onChunk,
    });
  }

  private dockerRestart(
    container: string,
    timeoutSeconds: number,
    onChunk?: OutputChunkHandler,
  ): Promise<ExecResult> {
    if (!container || !isContainerAllowed(this.policy, container)) {
      throw Object.assign(new Error("Container is not allowed by local policy"), {
        code: "POLICY_DENIED" as const,
      });
    }
    assertSafeIdentifier(container, "Container name");
    return runCommand("docker", ["restart", container], {
      timeoutSeconds,
      maxOutputBytes: this.policy.maxOutputBytes,
      onChunk,
    });
  }

  private async fileSearch(args: Record<string, unknown>): Promise<ExecResult> {
    const result = await searchAuthorizedFileNames(this.policy, args as unknown as FileSearchInput);
    return {
      exitCode: 0,
      stdout: JSON.stringify(result),
      stderr: "",
      truncated: result.truncated,
    };
  }

  private async fileContentSearch(args: Record<string, unknown>): Promise<ExecResult> {
    const result = await searchAuthorizedFileContents(
      this.policy,
      args as unknown as ContentSearchInput,
    );
    return { exitCode: 0, stdout: JSON.stringify(result), stderr: "", truncated: result.truncated };
  }

  private jsonActionResult(value: Record<string, unknown>): ExecResult {
    const stdout = JSON.stringify(value);
    if (Buffer.byteLength(stdout, "utf8") > this.policy.maxOutputBytes) {
      throw Object.assign(new Error("File operation response exceeds the agent output limit"), {
        code: "POLICY_DENIED" as const,
      });
    }
    return { exitCode: 0, stdout, stderr: "", truncated: false };
  }

  private async fileRead(
    filePath: string,
    page?: { offsetBytes: number; maxBytes: number },
  ): Promise<ExecResult> {
    return withAuthorizedRead(
      this.policy,
      filePath,
      "Path is not allowed by local policy",
      "File read failed",
      async (file) => {
        const result = page
          ? await readFilePageBounded(
              file,
              page.offsetBytes,
              Math.min(page.maxBytes, this.policy.maxOutputBytes),
            )
          : await readFileBounded(file, this.policy.maxOutputBytes);
        return {
          exitCode: 0,
          stdout: result.value.toString("utf8"),
          stderr: "",
          truncated: result.truncated,
          ...("nextOffsetBytes" in result && typeof result.nextOffsetBytes === "number"
            ? { nextOffsetBytes: result.nextOffsetBytes }
            : {}),
        };
      },
    );
  }

  private async fileReplace(args: Record<string, unknown>): Promise<ExecResult> {
    if (!this.policy.capabilities["files.read"]) {
      throw Object.assign(new Error("file_replace also requires files.read"), {
        code: "CAPABILITY_DENIED" as const,
      });
    }
    const result = await replaceAuthorizedText(this.policy, {
      path: scalarActionArgument(args.path),
      oldText: scalarActionArgument(args.old_text),
      newText: scalarActionArgument(args.new_text),
      dryRun: args.dry_run === undefined ? true : args.dry_run,
      expectedSha256:
        args.expected_sha256 === undefined ? undefined : scalarActionArgument(args.expected_sha256),
    });
    return { exitCode: 0, stdout: JSON.stringify(result), stderr: "", truncated: false };
  }

  private async fileWrite(filePath: string, content: string): Promise<ExecResult> {
    await writeAuthorizedFileAtomic(
      this.policy,
      filePath,
      content,
      "Path is not allowed by local policy",
      "File write failed",
    );
    return { exitCode: 0, stdout: "written", stderr: "", truncated: false };
  }

  private async runShell(
    command: string,
    cwd: string | undefined,
    timeoutSeconds: number,
    onChunk?: OutputChunkHandler,
  ): Promise<ExecResult> {
    if (cwd) await access(cwd);
    const shell = platformShell(command);
    return runCommand(shell.command, shell.args, {
      cwd,
      timeoutSeconds,
      maxOutputBytes: this.policy.maxOutputBytes,
      onChunk,
    });
  }

  private runShellAsRoot(
    command: string,
    cwd: string | undefined,
    timeoutSeconds: number,
    onChunk?: OutputChunkHandler,
  ): Promise<ExecResult> {
    if (process.platform === "win32") {
      throw Object.assign(new Error("Root execution requires an elevated Windows agent service"), {
        code: "UNSUPPORTED_PLATFORM_OR_PRIVILEGE" as const,
      });
    }
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const shell = platformShell(`sudo -n /bin/sh -lc ${posixSingleQuote(command)}`);
      return runCommand(shell.command, shell.args, {
        cwd,
        timeoutSeconds,
        maxOutputBytes: this.policy.maxOutputBytes,
        onChunk,
      });
    }
    return this.runShell(command, cwd, timeoutSeconds, onChunk);
  }

  private signResult(result: ActionResultEnvelope): ActionResultEnvelope {
    return {
      ...result,
      signature: signEnvelope(result as unknown as Record<string, unknown>, this.privateKeyPem),
    };
  }
}
