import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { printUninstallServiceGuidance } from "./agent-cli-help.js";

/**
 * Product-scoped stop and uninstall lifecycle for ssh-mcp-pro-agent.
 *
 * Defaults to a read-only preview unless --yes (or --apply) is passed.
 * Touches ONLY product-owned task/service/plist names and optional explicit
 * local config/key files (--purge-local). Cloud unlink/revocation remains a
 * separate user choice in the dashboard.
 */

export const WINDOWS_TASK_NAMES = ["ssh-mcp-pro-agent", "ssh-mcp-pro-agent-updater"] as const;
export const LINUX_USER_UNITS = [
  "ssh-mcp-pro-agent.service",
  "ssh-mcp-pro-agent-updater.timer",
  "ssh-mcp-pro-agent-updater.service",
] as const;
export const MACOS_LAUNCH_AGENT_LABEL = "io.github.oaslananka.ssh-mcp-pro-agent";

export interface LifecycleCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface ServiceLifecycleDeps {
  platform: NodeJS.Platform;
  homeDir: string;
  configPath: string;
  keyPath: string;
  run: (command: string, args: string[]) => LifecycleCommandResult;
  exists: (target: string) => boolean;
  removeFile: (target: string) => void;
  writeLine: (line: string) => void;
}

export interface LifecycleActionReport {
  mode: "preview" | "applied";
  operation: "stop" | "uninstall-service";
  platform: NodeJS.Platform;
  targets: string[];
  actions: Array<{
    target: string;
    action: string;
    status: "planned" | "done" | "not_found" | "error";
    detail?: string;
  }>;
  localDataRemoved: boolean;
  cloudUnlinkNote: string;
}

function defaultRun(command: string, args: string[]): LifecycleCommandResult {
  const res = spawnSync(command, args, { encoding: "utf8", timeout: 15_000 });
  return {
    status: res.status,
    stdout: res.error ? "" : res.stdout,
    stderr: res.error ? "" : res.stderr,
  };
}

export function createDefaultLifecycleDeps(
  configPath: string,
  keyPath: string,
  writeLine: (line: string) => void,
): ServiceLifecycleDeps {
  return {
    platform: process.platform,
    homeDir: os.homedir(),
    configPath,
    keyPath,
    run: defaultRun,
    exists: existsSync,
    removeFile: (target) => {
      rmSync(target, { force: true });
    },
    writeLine,
  };
}

function macosPlistPath(homeDir: string): string {
  return path.posix.join(homeDir, "Library", "LaunchAgents", `${MACOS_LAUNCH_AGENT_LABEL}.plist`);
}

function linuxUnitPath(homeDir: string, unit: string): string {
  return path.posix.join(homeDir, ".config", "systemd", "user", unit);
}

function planTargets(deps: ServiceLifecycleDeps, includeLocal: boolean): string[] {
  const targets: string[] = [];
  if (deps.platform === "win32") {
    for (const task of WINDOWS_TASK_NAMES) targets.push(`Windows Scheduled Task: ${task}`);
  } else if (deps.platform === "darwin") {
    targets.push(`macOS LaunchAgent: ${macosPlistPath(deps.homeDir)}`);
  } else {
    for (const unit of LINUX_USER_UNITS) {
      targets.push(`Linux user systemd unit: ${linuxUnitPath(deps.homeDir, unit)}`);
    }
  }
  if (includeLocal) {
    targets.push(`Local config: ${deps.configPath}`);
    targets.push(`Local Ed25519 key: ${deps.keyPath}`);
  }
  return targets;
}

function stopOrRemoveWindows(
  deps: ServiceLifecycleDeps,
  remove: boolean,
): LifecycleActionReport["actions"] {
  const actions: LifecycleActionReport["actions"] = [];
  for (const task of WINDOWS_TASK_NAMES) {
    const query = deps.run("schtasks.exe", ["/Query", "/TN", task]);
    if (query.status !== 0) {
      actions.push({
        target: task,
        action: remove ? "delete-task" : "stop-task",
        status: "not_found",
      });
      continue;
    }
    deps.run("schtasks.exe", ["/End", "/TN", task]);
    if (remove) {
      const del = deps.run("schtasks.exe", ["/Delete", "/TN", task, "/F"]);
      actions.push({
        target: task,
        action: "delete-task",
        status: del.status === 0 ? "done" : "error",
        ...(del.status === 0 ? {} : { detail: (del.stderr || del.stdout).trim() }),
      });
    } else {
      const dis = deps.run("schtasks.exe", ["/Change", "/TN", task, "/DISABLE"]);
      actions.push({
        target: task,
        action: "stop-and-disable-task",
        status: dis.status === 0 ? "done" : "error",
        ...(dis.status === 0 ? {} : { detail: (dis.stderr || dis.stdout).trim() }),
      });
    }
  }
  return actions;
}

function stopOrRemoveMacos(
  deps: ServiceLifecycleDeps,
  remove: boolean,
): LifecycleActionReport["actions"] {
  const plist = macosPlistPath(deps.homeDir);
  if (!deps.exists(plist)) {
    return [
      { target: plist, action: remove ? "remove-plist" : "unload-plist", status: "not_found" },
    ];
  }
  const unload = deps.run("launchctl", ["unload", "-w", plist]);
  if (remove) deps.removeFile(plist);
  return [
    {
      target: plist,
      action: remove ? "unload-and-remove-plist" : "unload-plist",
      status: unload.status === 0 || remove ? "done" : "error",
      ...(unload.status === 0 ? {} : { detail: (unload.stderr || unload.stdout).trim() }),
    },
  ];
}

function stopOrRemoveLinux(
  deps: ServiceLifecycleDeps,
  remove: boolean,
): LifecycleActionReport["actions"] {
  const actions: LifecycleActionReport["actions"] = [];
  let touched = false;
  for (const unit of LINUX_USER_UNITS) {
    const file = linuxUnitPath(deps.homeDir, unit);
    const present = deps.exists(file);
    if (!present) {
      actions.push({
        target: unit,
        action: remove ? "remove-unit" : "stop-unit",
        status: "not_found",
      });
      continue;
    }
    touched = true;
    deps.run("systemctl", ["--user", "stop", unit]);
    deps.run("systemctl", ["--user", "disable", unit]);
    if (remove) deps.removeFile(file);
    actions.push({
      target: unit,
      action: remove ? "disable-and-remove-unit" : "stop-and-disable-unit",
      status: "done",
    });
  }
  if (touched) deps.run("systemctl", ["--user", "daemon-reload"]);
  return actions;
}

const CLOUD_UNLINK_NOTE =
  "Cloud device unlink and OAuth revocation are separate: revoke or remove the device in the SSH MCP Pro dashboard.";

function emitPreviewReport(
  operation: "stop" | "uninstall-service",
  targets: string[],
  jsonOut: boolean,
  deps: ServiceLifecycleDeps,
): LifecycleActionReport {
  const report: LifecycleActionReport = {
    mode: "preview",
    operation,
    platform: deps.platform,
    targets,
    actions: targets.map((t) => ({ target: t, action: operation, status: "planned" })),
    localDataRemoved: false,
    cloudUnlinkNote: CLOUD_UNLINK_NOTE,
  };
  if (jsonOut) {
    deps.writeLine(JSON.stringify(report, null, 2));
    return report;
  }
  if (operation === "uninstall-service") {
    printUninstallServiceGuidance(deps.writeLine, deps.platform);
  }
  deps.writeLine(`Preview only (${operation}): no services or files were modified.`);
  for (const target of targets) deps.writeLine(`  - ${target}`);
  deps.writeLine(`Run with --yes to apply: ssh-mcp-pro-agent ${operation} --yes`);
  if (operation === "uninstall-service") {
    deps.writeLine(
      "Local enrollment files are preserved by default; add --purge-local to delete agent.json and keys.",
    );
  }
  deps.writeLine(CLOUD_UNLINK_NOTE);
  return report;
}

function runPlatformLifecycle(
  deps: ServiceLifecycleDeps,
  remove: boolean,
): LifecycleActionReport["actions"] {
  if (deps.platform === "win32") return stopOrRemoveWindows(deps, remove);
  if (deps.platform === "darwin") return stopOrRemoveMacos(deps, remove);
  return stopOrRemoveLinux(deps, remove);
}

function purgeLocalEnrollmentFiles(
  deps: ServiceLifecycleDeps,
  actions: LifecycleActionReport["actions"],
): boolean {
  let removed = false;
  for (const file of [deps.configPath, deps.keyPath]) {
    if (deps.exists(file)) {
      deps.removeFile(file);
      removed = true;
      actions.push({ target: file, action: "remove-local-file", status: "done" });
    } else {
      actions.push({ target: file, action: "remove-local-file", status: "not_found" });
    }
  }
  return removed;
}

function emitAppliedReport(
  report: LifecycleActionReport,
  jsonOut: boolean,
  deps: ServiceLifecycleDeps,
): void {
  if (jsonOut) {
    deps.writeLine(JSON.stringify(report, null, 2));
    return;
  }
  deps.writeLine(`Completed ${report.operation} (idempotent):`);
  for (const entry of report.actions) {
    deps.writeLine(`  [${entry.status}] ${entry.target} (${entry.action})`);
  }
  deps.writeLine(report.cloudUnlinkNote);
}

export function executeAgentServiceLifecycle(
  operation: "stop" | "uninstall-service",
  argv: string[],
  deps: ServiceLifecycleDeps,
): LifecycleActionReport {
  const apply = (argv.includes("--yes") || argv.includes("--apply")) && !argv.includes("--dry-run");
  const purgeLocal = operation === "uninstall-service" && argv.includes("--purge-local");
  const jsonOut = argv.includes("--json");
  const targets = planTargets(deps, purgeLocal);
  if (!apply) return emitPreviewReport(operation, targets, jsonOut, deps);

  const actions = runPlatformLifecycle(deps, operation === "uninstall-service");
  const localDataRemoved = purgeLocal ? purgeLocalEnrollmentFiles(deps, actions) : false;
  const report: LifecycleActionReport = {
    mode: "applied",
    operation,
    platform: deps.platform,
    targets,
    actions,
    localDataRemoved,
    cloudUnlinkNote: CLOUD_UNLINK_NOTE,
  };
  emitAppliedReport(report, jsonOut, deps);
  return report;
}
