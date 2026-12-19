import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateNodeVersion, MIN_NODE_VERSION, SUPPORTED_NODE_MAJORS } from "./node-policy.js";

/**
 * Read-only local diagnostics (`ssh-mcp-pro doctor` / `ssh-mcp-pro doctor --json`).
 * Never mutates permissions, configs, or credentials and never prints secrets.
 */

export type DiagnosticStatus = "pass" | "warn" | "fail";

export interface DiagnosticCheck {
  id: string;
  scope: "runtime" | "ssh" | "agent" | "desktop" | "client_config";
  status: DiagnosticStatus;
  error_code: string | null;
  detail: string;
  next_step: string | null;
  safe_retry: boolean;
}

export interface DoctorReport {
  ok: boolean;
  read_only: true;
  trace_id: string;
  checked_at: string;
  platform: NodeJS.Platform;
  wsl: boolean;
  node: {
    version: string;
    minimum: string;
    supported_majors: readonly number[];
    ok: boolean;
  };
  agent: {
    enrolled: boolean;
    alias: string | null;
    server: string | null;
    profile: string | null;
    policy_version: number | null;
    desktop_view: boolean;
    desktop_control: boolean;
    browser_read: boolean;
    browser_control: boolean;
  };
  checks: DiagnosticCheck[];
  repair_plan: string[];
}

export interface DoctorEnvironment {
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  homeDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  agentConfigPath?: string;
  wsl?: boolean;
  which?: (command: string) => boolean;
}

function defaultWhich(command: string, platform: NodeJS.Platform): boolean {
  const probe = platform === "win32" ? "where.exe" : "which";
  const res = spawnSync(probe, [command], { stdio: "ignore", timeout: 3_000 });
  return res.status === 0;
}

function detectWsl(platform: NodeJS.Platform): boolean {
  if (platform !== "linux") return false;
  try {
    return /microsoft/iu.test(readFileSync("/proc/sys/kernel/osrelease", "utf8"));
  } catch {
    return false;
  }
}

function emptyAgentSummary(): DoctorReport["agent"] {
  return {
    enrolled: false,
    alias: null,
    server: null,
    profile: null,
    policy_version: null,
    desktop_view: false,
    desktop_control: false,
    browser_read: false,
    browser_control: false,
  };
}

function readAgentSummary(configFile: string): DoctorReport["agent"] {
  if (!existsSync(configFile)) return emptyAgentSummary();
  try {
    const raw = JSON.parse(readFileSync(configFile, "utf8")) as {
      alias?: unknown;
      server?: unknown;
      policy?: {
        profile?: unknown;
        version?: unknown;
        capabilities?: Record<string, unknown>;
      };
    };
    const caps = raw.policy?.capabilities ?? {};
    return {
      enrolled: true,
      alias: typeof raw.alias === "string" ? raw.alias : null,
      server: typeof raw.server === "string" ? raw.server : null,
      profile: typeof raw.policy?.profile === "string" ? raw.policy.profile : null,
      policy_version: typeof raw.policy?.version === "number" ? raw.policy.version : null,
      desktop_view: caps["desktop.view"] === true,
      desktop_control: caps["desktop.control"] === true,
      browser_read: caps["browser.read"] === true,
      browser_control: caps["browser.control"] === true,
    };
  } catch {
    return emptyAgentSummary();
  }
}

function buildSshCheck(
  homeDir: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  which: (cmd: string) => boolean,
): DiagnosticCheck {
  const hasSsh = which("ssh");
  const hasKnownHosts = existsSync(path.join(homeDir, ".ssh", "known_hosts"));
  const hasSshConfig = existsSync(path.join(homeDir, ".ssh", "config"));
  const hasSshAgent = Boolean(env.SSH_AUTH_SOCK) || platform === "win32";
  const detail = `ssh=${hasSsh ? "found" : "missing"}, known_hosts=${hasKnownHosts ? "present" : "missing"}, ssh_config=${hasSshConfig ? "present" : "missing"}, ssh_agent=${hasSshAgent ? "available" : "not_set_in_env"}`;

  if (!hasSsh) {
    return {
      id: "local_ssh_environment",
      scope: "ssh",
      status: "fail",
      error_code: "SSH_BINARY_MISSING",
      detail,
      next_step: "Install OpenSSH client so local stdio SSH sessions can verify hosts.",
      safe_retry: true,
    };
  }
  if (!hasKnownHosts) {
    return {
      id: "local_ssh_environment",
      scope: "ssh",
      status: "warn",
      error_code: "KNOWN_HOSTS_MISSING",
      detail,
      next_step:
        "Connect once with ssh or populate ~/.ssh/known_hosts for strict host-key verification.",
      safe_retry: true,
    };
  }
  return {
    id: "local_ssh_environment",
    scope: "ssh",
    status: "pass",
    error_code: null,
    detail,
    next_step: hasSshAgent
      ? null
      : "Start ssh-agent and ensure GUI MCP clients inherit SSH_AUTH_SOCK.",
    safe_retry: true,
  };
}

function buildDesktopCheck(
  platform: NodeJS.Platform,
  wsl: boolean,
  env: NodeJS.ProcessEnv,
): DiagnosticCheck {
  if (wsl) {
    return {
      id: "desktop_session",
      scope: "desktop",
      status: "warn",
      error_code: "WSL_DESKTOP_UNSUPPORTED",
      detail:
        "WSL detected: Linux/WSL cannot control the Windows desktop; install the native Windows agent for Windows desktop control.",
      next_step: "Run the native Windows installer for desktop control on the Windows host.",
      safe_retry: true,
    };
  }
  if (platform === "linux") {
    const hasGui = Boolean(env.DISPLAY ?? env.WAYLAND_DISPLAY);
    return {
      id: "desktop_session",
      scope: "desktop",
      status: hasGui ? "pass" : "warn",
      error_code: hasGui ? null : "NO_GRAPHICAL_SESSION",
      detail: `Linux graphical env: DISPLAY=${env.DISPLAY ? "set" : "unset"}, WAYLAND_DISPLAY=${env.WAYLAND_DISPLAY ? "set" : "unset"}, XDG_SESSION_TYPE=${env.XDG_SESSION_TYPE ?? "unset"}`,
      next_step: hasGui
        ? null
        : "Sign into an interactive X11 or Wayland desktop session if desktop tools are needed.",
      safe_retry: true,
    };
  }
  return {
    id: "desktop_session",
    scope: "desktop",
    status: "pass",
    error_code: null,
    detail:
      platform === "darwin"
        ? "macOS desktop control requires Screen Recording and Accessibility permissions in System Settings."
        : "Windows interactive desktop session required for desktop_screenshot and desktop input.",
    next_step: null,
    safe_retry: true,
  };
}

function buildCodexCheck(cwd: string): DiagnosticCheck | undefined {
  const codexExample = path.join(cwd, ".codex", "config.example.toml");
  if (!existsSync(codexExample)) return undefined;
  const rawToml = readFileSync(codexExample, "utf8");
  const validTable =
    rawToml.includes("[mcp_servers.ssh-mcp-pro]") && !rawToml.includes("[[mcp_servers]]");
  return {
    id: "codex_example_toml",
    scope: "client_config",
    status: validTable ? "pass" : "fail",
    error_code: validTable ? null : "CODEX_TOML_LEGACY_ARRAY",
    detail: validTable
      ? ".codex/config.example.toml uses valid [mcp_servers.ssh-mcp-pro] table syntax."
      : ".codex/config.example.toml uses unsupported [[mcp_servers]] array syntax.",
    next_step: validTable ? null : "Replace [[mcp_servers]] with [mcp_servers.ssh-mcp-pro].",
    safe_retry: true,
  };
}

function buildNodeCheck(nodeEval: ReturnType<typeof evaluateNodeVersion>): DiagnosticCheck {
  let status: DiagnosticStatus = "warn";
  if (!nodeEval.ok) status = "fail";
  else if (nodeEval.supportedMajor) status = "pass";
  return {
    id: "node_runtime",
    scope: "runtime",
    status,
    error_code: nodeEval.ok ? null : "NODE_VERSION_UNSUPPORTED",
    detail: nodeEval.reason,
    next_step: nodeEval.nextStep ?? null,
    safe_retry: true,
  };
}

function buildAgentCheck(agent: DoctorReport["agent"]): DiagnosticCheck {
  const enrolledDetail = `Enrolled as ${agent.alias ?? "unknown"} (${agent.profile ?? "unknown"} policy v${agent.policy_version ?? "?"}) targeting ${agent.server ?? "unknown"}`;
  return {
    id: "cloud_agent_enrollment",
    scope: "agent",
    status: agent.enrolled ? "pass" : "warn",
    error_code: agent.enrolled ? null : "AGENT_NOT_ENROLLED",
    detail: agent.enrolled
      ? enrolledDetail
      : "No local cloud agent enrollment found (optional for local SSH stdio or browser-only usage).",
    next_step: agent.enrolled
      ? "Confirm live heartbeat and AI app sharing in the dashboard."
      : "Skip if using local SSH stdio or direct browser extension; otherwise enroll from the dashboard.",
    safe_retry: true,
  };
}

export function runDoctor(options: DoctorEnvironment = {}): DoctorReport {
  const platform = options.platform ?? process.platform;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const homeDir = options.homeDir ?? os.homedir();
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const wsl = options.wsl ?? detectWsl(platform);
  const which = options.which ?? ((cmd: string) => defaultWhich(cmd, platform));
  const agentConfigPath =
    options.agentConfigPath ??
    env.SSHAUTOMATOR_AGENT_CONFIG ??
    path.join(homeDir, ".sshautomator", "agent.json");

  const nodeEval = evaluateNodeVersion(nodeVersion);
  const agent = readAgentSummary(agentConfigPath);
  const checks: DiagnosticCheck[] = [
    buildNodeCheck(nodeEval),
    buildSshCheck(homeDir, platform, env, which),
    buildAgentCheck(agent),
    buildDesktopCheck(platform, wsl, env),
  ];
  const codexCheck = buildCodexCheck(cwd);
  if (codexCheck) checks.push(codexCheck);

  const repairPlan = checks
    .filter((c) => c.status !== "pass" && c.next_step)
    .map((c) => `[${c.id}] ${c.next_step}`);

  return {
    ok: checks.every((c) => c.status !== "fail"),
    read_only: true,
    trace_id: `doc_${randomBytes(6).toString("hex")}`,
    checked_at: new Date().toISOString(),
    platform,
    wsl,
    node: {
      version: nodeVersion,
      minimum: MIN_NODE_VERSION,
      supported_majors: SUPPORTED_NODE_MAJORS,
      ok: nodeEval.ok,
    },
    agent,
    checks,
    repair_plan: repairPlan,
  };
}

export function formatDoctorText(report: DoctorReport): string {
  const lines = [
    `SSH MCP Pro Doctor (${report.ok ? "OK" : "ISSUES FOUND"}) · trace=${report.trace_id}`,
    `Platform: ${report.platform}${report.wsl ? " (WSL)" : ""} · Node: ${report.node.version} (min ${report.node.minimum})`,
    "",
  ];
  for (const check of report.checks) {
    const tag = check.status === "pass" ? "PASS" : check.status === "warn" ? "WARN" : "FAIL";
    lines.push(`  [${tag}] ${check.id}: ${check.detail}`);
    if (check.next_step) lines.push(`         Next: ${check.next_step}`);
  }
  if (report.repair_plan.length > 0) {
    lines.push("", "Repair plan (read-only; no settings were modified):");
    for (const step of report.repair_plan) lines.push(`  - ${step}`);
  }
  return `${lines.join("\n")}\n`;
}
