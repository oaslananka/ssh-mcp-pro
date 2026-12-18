import { readAgentUpdateStatus } from "./agent-update-status.js";
import type { AgentRuntimeHealth, RemoteAgentRecord } from "./types.js";

export interface DescribedDeviceHealth {
  launchMode?: "supervised" | "standalone";
  automaticUpdates: boolean | null;
  updateChannel: "stable" | null;
  startupState: "verified" | "configured_unverified" | "disabled" | "recovery_required" | "unknown";
  migrationPhase: string | null;
  windowsTaskEnabled: boolean | null;
  updatePendingReason: "busy_deferred" | "check_pending" | null;
  repairRequired: boolean;
  warningMessage: string | null;
  primaryAction: {
    id: "repair_startup" | "recover_lease" | "check_status";
    label: string;
    command: string;
  } | null;
}

function emptyDeviceHealth(): DescribedDeviceHealth {
  return {
    automaticUpdates: null,
    updateChannel: null,
    startupState: "unknown",
    migrationPhase: null,
    windowsTaskEnabled: null,
    updatePendingReason: null,
    repairRequired: false,
    warningMessage: null,
    primaryAction: null,
  };
}

/**
 * The Windows recovery commands take the version of the *installed legacy npm
 * package*, which is not the version of the agent that is currently connected
 * (an auto-updated or npx-run agent can be newer). PowerShell reads it from the
 * package itself so the operator sees exactly what is being confirmed.
 */
const LEGACY_PACKAGE_VERSION_EXPRESSION =
  '(Get-Content "$env:APPDATA\\npm\\node_modules\\ssh-mcp-pro\\package.json" | ConvertFrom-Json).version';

/**
 * The legacy npm install may predate the recovery commands, so run them with
 * the connected agent's own published release instead of the global binary.
 */
function windowsRecoveryCommand(subcommand: string, agentVersion: string): string {
  return [
    "npx --yes --package",
    `ssh-mcp-pro@${agentVersion}`,
    "ssh-mcp-pro-agent update",
    subcommand,
    "--maintenance",
    LEGACY_PACKAGE_VERSION_EXPRESSION,
  ].join(" ");
}

function computeRepairCommand(
  isWindows: boolean,
  health: AgentRuntimeHealth,
  windowsTaskDisabled: boolean,
  version: string,
): string {
  if (!isWindows) return "ssh-mcp-pro-agent update status";
  if (health.recoveryFrom === "legacy_restoring" || windowsTaskDisabled) {
    return windowsRecoveryCommand("recover-windows-disabled-migration", version);
  }
  return windowsRecoveryCommand("recover-windows-migration", version);
}

function computeRepairWarning(isWindows: boolean, isOnline: boolean): string {
  if (isWindows) {
    return isOnline
      ? "Currently connected. May not start automatically next time you sign in to Windows."
      : "Windows startup task needs repair before this computer starts automatically at sign-in.";
  }
  return isOnline
    ? "Currently connected. Startup service needs repair before next sign-in."
    : "Startup service needs local repair before this computer reconnects automatically.";
}

function resolveStartupState(
  needsRecovery: boolean,
  windowsTaskDisabled: boolean,
  reported: AgentRuntimeHealth["startupState"],
): DescribedDeviceHealth["startupState"] {
  if (needsRecovery) return "recovery_required";
  if (windowsTaskDisabled) return "disabled";
  return reported ?? "unknown";
}

/**
 * Best-effort local read-only health snapshot attached to agent.hello.
 * Never mutates local tasks/services or blocks connection if local supervisor files are absent.
 */
export function collectLocalAgentRuntimeHealth(
  configPath: string,
  cliVersion: string,
): AgentRuntimeHealth | undefined {
  try {
    const status = readAgentUpdateStatus(configPath, cliVersion);
    const migrationPhase = status.migration?.phase;
    const recoveryFrom = status.migration?.recoveryFrom ?? undefined;
    let startupState: AgentRuntimeHealth["startupState"] = "unknown";
    if (
      migrationPhase === "recovery_required" ||
      migrationPhase === "rolled_back" ||
      status.nextAction === "recovery_required"
    ) {
      startupState = "recovery_required";
    } else if (migrationPhase === "committed" || status.journal === "recorded") {
      // Never report startup as verified without an observed sign-in logon proof.
      startupState = "configured_unverified";
    }
    const updatePendingReason = status.lastFailure?.reason === "busy" ? "busy_deferred" : undefined;
    return {
      automaticUpdates: status.automaticUpdates,
      updateChannel: "stable",
      startupState,
      ...(migrationPhase ? { migrationPhase } : {}),
      ...(recoveryFrom ? { recoveryFrom } : {}),
      ...(status.nextAction ? { nextAction: status.nextAction } : {}),
      ...(updatePendingReason ? { updatePendingReason } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Derive user-facing startup, update, and repair guidance for dashboard device cards.
 * Keeps live online status strictly separate from verified next-sign-in startup.
 */
export function describeDeviceRuntimeHealth(agent: RemoteAgentRecord): DescribedDeviceHealth {
  const health = agent.hostMetadata?.runtime_health;
  if (!health) return emptyDeviceHealth();

  const platform = agent.hostMetadata?.platform;
  const version = agent.hostMetadata?.agentVersion ?? "1.29.0";
  const migrationPhase = health.migrationPhase ?? null;
  const isWindows = platform === "win32";
  const windowsTaskDisabled = isWindows && health.windowsTaskEnabled === false;
  const needsRecovery =
    health.startupState === "recovery_required" ||
    migrationPhase === "recovery_required" ||
    migrationPhase === "rolled_back" ||
    health.nextAction === "recovery_required";

  const base: DescribedDeviceHealth = {
    ...(health.launchMode ? { launchMode: health.launchMode } : {}),
    automaticUpdates: health.automaticUpdates ?? null,
    updateChannel: health.updateChannel ?? null,
    startupState: resolveStartupState(needsRecovery, windowsTaskDisabled, health.startupState),
    migrationPhase,
    windowsTaskEnabled: health.windowsTaskEnabled ?? null,
    updatePendingReason: health.updatePendingReason ?? null,
    repairRequired: false,
    warningMessage: null,
    primaryAction: null,
  };

  if (!needsRecovery && !windowsTaskDisabled) return base;

  return {
    ...base,
    repairRequired: true,
    warningMessage: computeRepairWarning(isWindows, agent.status === "online"),
    primaryAction: {
      id: "repair_startup",
      label: "Repair startup",
      command: computeRepairCommand(isWindows, health, windowsTaskDisabled, version),
    },
  };
}
