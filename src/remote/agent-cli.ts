import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentExecutor, defaultHostMetadata } from "./agent-executor.js";
import { runAgentBrowserCommand } from "./agent-browser-installer.js";
import { AgentBrowserRuntime } from "./agent-browser-runtime.js";
import { rememberAgentAction, acceptAgentAction } from "./agent-action-replay.js";
import type { AgentRuntimeState } from "./agent-supervised-child.js";
export type { AgentRuntimeState } from "./agent-supervised-child.js";
import { startLocalBrowserEnrollment } from "./agent-browser-enrollment.js";
import {
  runtimeWebSocket,
  validateAgentWebSocketDestination,
} from "./agent-websocket-transport.js";
import {
  AgentActivityLog,
  agentActivityLogPath,
  showAgentActivityLogs,
} from "./agent-activity-log.js";
import { nowIso, randomToken, signEnvelope, verifyEnvelope } from "./crypto.js";
import {
  prepareAgentEnrollmentKey,
  assertWindowsEnrollmentStorage,
} from "./agent-enrollment-storage.js";
import { installedPackageVersion } from "./package-version.js";
import { runAgentUpdateCommand } from "./agent-update-release.js";
import { acknowledgePolicyChallenge } from "./agent-policy-evidence.js";
import { AgentReadyTracker, handleAgentControlMessage } from "./agent-ready-proof.js";
import {
  rememberAcceptedPolicyUpdate,
  validatePolicyUpdate,
  type PolicyUpdateRejectionReason,
} from "./policy-update-guard.js";
import { parseControlPlaneEnvelope, parseAgentPolicy } from "./schemas.js";
import type {
  AgentHelloEnvelope,
  AgentHostMetadata,
  AgentPolicy,
  PolicyUpdateEnvelope,
} from "./types.js";

interface AgentConfigFile {
  server: string;
  agentId: string;
  alias: string;
  publicKeyPem: string;
  privateKeyPem: string;
  controlPlanePublicKeyPem: string;
  policy: AgentPolicy;
  websocketUrl: string;
  enrolledAt: string;
}

/** Recoverable network failure; invalid enrollment/configuration must not be retried. */
export class RetryableAgentTransportError extends Error {}

function output(line: string): void {
  process.stdout.write(`${line}\n`);
}

const POLICY_UPDATE_REJECTION_EVENTS: Record<PolicyUpdateRejectionReason, string> = {
  replay: "policy_update_replay",
  stale: "policy_update_stale",
  future: "policy_update_future",
  version_mismatch: "policy_version_mismatch",
  not_newer: "policy_version_not_newer",
};

function recordPolicyUpdateRejection(reason: PolicyUpdateRejectionReason): void {
  process.stderr.write(`Agent policy update rejected: ${POLICY_UPDATE_REJECTION_EVENTS[reason]}\n`);
}

function configPath(): string {
  return (
    process.env.SSHAUTOMATOR_AGENT_CONFIG ?? path.join(os.homedir(), ".sshautomator", "agent.json")
  );
}

function keyPath(): string {
  return path.join(path.dirname(configPath()), "agent-ed25519.json");
}

function loadConfig(): AgentConfigFile {
  return JSON.parse(readFileSync(configPath(), "utf8")) as AgentConfigFile;
}

function requireConfig(): AgentConfigFile {
  if (!existsSync(configPath())) {
    throw new Error(
      [
        "Agent is not enrolled.",
        "Enroll this host first with:",
        "  npx --yes --package ssh-mcp-pro@latest ssh-mcp-pro-agent enroll --server <url> --token <one-time-token> --alias <alias>",
      ].join("\n"),
    );
  }
  return loadConfig();
}

function saveConfig(config: AgentConfigFile): void {
  const target = configPath();
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  writeFileSync(target, JSON.stringify(config, null, 2), { mode: 0o600 });
}

function parseFlag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function postJson(
  url: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${JSON.stringify(data)}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Expected JSON object response");
  }
  return data as Record<string, unknown>;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function requirePolicy(value: unknown): AgentPolicy {
  try {
    return parseAgentPolicy(value);
  } catch {
    throw new Error("Agent policy is missing from enrollment response");
  }
}

function removeTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end--;
  }
  return value.slice(0, end);
}

async function enrollWithToken(server: string, token: string, alias: string): Promise<void> {
  const keyPair = prepareAgentEnrollmentKey(configPath(), keyPath());
  const response = await postJson(`${server}/api/agents/enroll`, {
    token,
    public_key: keyPair.publicKeyPem,
    alias,
    agent_version: installedPackageVersion(),
    host: defaultHostMetadata() satisfies AgentHostMetadata,
  });
  const config: AgentConfigFile = {
    server,
    agentId: requireString(response.agent_id, "agent_id"),
    alias: requireString(response.alias, "alias"),
    publicKeyPem: keyPair.publicKeyPem,
    privateKeyPem: keyPair.privateKeyPem,
    controlPlanePublicKeyPem: requireString(
      response.control_plane_public_key,
      "control_plane_public_key",
    ),
    policy: requirePolicy(response.policy),
    websocketUrl: validateAgentWebSocketDestination(
      server,
      requireString(response.websocket_url, "websocket_url"),
    ),
    enrolledAt: nowIso(),
  };
  saveConfig(config);
  assertWindowsEnrollmentStorage(configPath(), keyPath());
  output(`Agent enrolled: ${config.agentId} (${config.alias})`);
  output(`Config: ${configPath()}`);
}

async function enroll(argv: string[]): Promise<void> {
  const server = removeTrailingSlashes(parseFlag(argv, "--server") ?? "");
  const token = parseFlag(argv, "--token");
  const browser = argv.includes("--browser");
  const alias = parseFlag(argv, "--alias") ?? os.hostname();
  if (!server || (!token && !browser) || (token !== undefined && browser)) {
    throw new Error(
      "Usage: ssh-mcp-pro-agent enroll --server <url> --token <token> --alias <alias> (or --browser without --token)",
    );
  }
  if (!browser) {
    await enrollWithToken(server, token!, alias);
    return;
  }
  const local = await startLocalBrowserEnrollment(server, alias, async (oneTimeToken) => {
    await enrollWithToken(server, oneTimeToken, alias);
  });
  output(
    "Open this URL in a browser on this same device to approve read-only or selected device access:",
  );
  output(local.verificationUrl);
  output(
    "Waiting for browser approval; the enrollment token stays on this device (10-minute limit).",
  );
  try {
    await local.finished;
  } finally {
    local.close();
  }
}

function applyAgentPolicyUpdate(
  update: PolicyUpdateEnvelope,
  config: AgentConfigFile,
  executor: AgentExecutor,
  activity: AgentActivityLog,
  seenPolicyUpdateNonces: Map<string, number>,
  afterAccepted?: () => void,
): void {
  const validation = validatePolicyUpdate(update, config.policy.version, seenPolicyUpdateNonces);
  if (!validation.accepted) {
    recordPolicyUpdateRejection(validation.reason);
    activity.event("warn", "policy_rejected", "Policy update rejected: " + validation.reason);
    return;
  }
  saveConfig({ ...config, policy: update.policy });
  rememberAcceptedPolicyUpdate(seenPolicyUpdateNonces, update.nonce);
  executor.updatePolicy(update.policy);
  config.policy = update.policy;
  afterAccepted?.();
  activity.event(
    "ok",
    "policy_updated",
    "Policy updated: " + update.policy.profile + " v" + update.policy.version,
  );
}

async function runAgent(state?: AgentRuntimeState, flags: string[] = []): Promise<void> {
  const config = requireConfig();
  const WebSocketCtor = runtimeWebSocket();
  const activity = new AgentActivityLog(configPath(), {
    detail: flags.includes("--verbose") ? "verbose" : undefined,
    showCommands: flags.includes("--show-commands") ? true : undefined,
    showOutput: flags.includes("--show-output") ? true : undefined,
  });
  activity.banner(config.alias, config.policy.profile, config.policy.version);
  activity.event("info", "agent_starting", "Agent starting. Preparing outbound connection.");
  const seenActions = state?.seenActions ?? new Map<string, number>();
  const seenPolicyUpdateNonces = state?.seenPolicyUpdateNonces ?? new Map<string, number>();
  const browserRuntime = new AgentBrowserRuntime(configPath(), () => config.policy, activity);
  const executor = new AgentExecutor(config.policy, config.privateKeyPem, (action, timeoutMs) =>
    browserRuntime.dispatch(action, timeoutMs),
  );

  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocketCtor(
      validateAgentWebSocketDestination(config.server, config.websocketUrl),
    );
    const readyTracker = new AgentReadyTracker(config.controlPlanePublicKeyPem, (proof) => {
      state?.onVerifiedReady?.(proof);
      browserRuntime.verifiedReady();
    });
    state?.supervised?.attach(
      () => ws.close(),
      () => executor.hasManagedWork(),
    );
    ws.onopen = () => {
      const hello: AgentHelloEnvelope = {
        type: "agent.hello",
        agent_id: config.agentId,
        timestamp: nowIso(),
        nonce: state?.initialHelloNonce ?? randomToken(16),
        capabilities: Object.entries(config.policy.capabilities)
          .filter(([, enabled]) => enabled)
          .map(([capability]) => capability as AgentHelloEnvelope["capabilities"][number]),
        agent_version: installedPackageVersion(),
        host: defaultHostMetadata(),
        signature: "",
      };
      hello.signature = signEnvelope(
        hello as unknown as Record<string, unknown>,
        config.privateKeyPem,
      );
      readyTracker.recordHello(hello);
      ws.send(JSON.stringify(hello));
      activity.event("info", "transport_open", "Transport open. Validating agent identity.");
      // An open socket is not an authenticated agent; wait for agent.ready.
    };
    ws.onmessage = (event) => {
      void (async () => {
        const raw =
          typeof event.data === "string"
            ? event.data
            : Buffer.from(event.data as ArrayBuffer).toString("utf8");
        const payload = JSON.parse(raw) as unknown;
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          activity.event("warn", "message_rejected", "Malformed control-plane message ignored.");
          return;
        }
        const message = payload as Record<string, unknown>;
        const ack = acknowledgePolicyChallenge(
          message,
          config,
          readyTracker.helloNonce,
          executor.appliedPolicy,
        );
        if (ack) ws.send(JSON.stringify(ack));
        if (
          message.type === "policy.challenge" ||
          handleAgentControlMessage(message, config.agentId, activity, readyTracker)
        )
          return;
        let envelope: ReturnType<typeof parseControlPlaneEnvelope>;
        try {
          envelope = parseControlPlaneEnvelope(payload);
        } catch {
          activity.event("warn", "message_rejected", "Invalid control-plane envelope ignored.");
          return;
        }
        if (envelope.agent_id !== config.agentId) {
          return;
        }
        if (
          !verifyEnvelope(
            envelope as unknown as Record<string, unknown>,
            config.controlPlanePublicKeyPem,
          )
        ) {
          activity.event("warn", "signature_rejected", "Unverified control-plane message ignored.");
          return;
        }
        if (envelope.type === "policy.update") {
          applyAgentPolicyUpdate(envelope, config, executor, activity, seenPolicyUpdateNonces, () =>
            browserRuntime.policyUpdated(),
          );
          return;
        }
        const action = envelope;
        if (!acceptAgentAction(action, config, activity, seenActions)) {
          return;
        }
        if (state?.supervised && !state.supervised.begin()) return;
        try {
          rememberAgentAction(seenActions, action.action_id, action.deadline);
          const startedAt = Date.now();
          activity.actionStarted(action);
          const result = await executor.execute(action);
          ws.send(JSON.stringify(result));
          activity.actionFinished(action, result, Date.now() - startedAt);
        } finally {
          state?.supervised?.finish();
        }
      })().catch(() => {
        // Never print command/output/provider error text: it can contain credentials.
        activity.event("error", "action_failed", "Action processing failed; details withheld.");
      });
    };
    // An error can precede the close event carrying a non-retryable policy code.
    let errorCloseTimer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    ws.onerror = () => {
      if (closed) return;
      browserRuntime.revoke();
      activity.event("error", "socket_error", "Connection error. Checking close reason.");
      errorCloseTimer ??= setTimeout(() => {
        errorCloseTimer = undefined;
        closed = true;
        reject(new RetryableAgentTransportError("WebSocket transport error"));
        // If a runtime never delivers close after error, do not retain a stale socket.
        try {
          ws.close();
        } catch {
          // The transport may already be unusable.
        }
      }, 2_000);
    };
    // Policy-denied agents must not loop; ordinary transport losses are recoverable.
    ws.onclose = (event) => {
      if (closed) return;
      browserRuntime.revoke();
      closed = true;
      if (errorCloseTimer) {
        clearTimeout(errorCloseTimer);
        errorCloseTimer = undefined;
      }
      if (state?.supervised?.draining) {
        resolve();
        return;
      }
      if (event?.code === 1008) {
        activity.event("error", "connection_denied", "Server rejected the agent connection.");
        reject(new Error("Agent connection rejected by server"));
        return;
      }
      activity.event("warn", "disconnected", "Connection closed. Reconnecting automatically.");
      reject(new RetryableAgentTransportError("Agent WebSocket connection closed"));
    };
  }).finally(async () => {
    await browserRuntime.close();
    executor.dispose();
  });
}

function status(): void {
  if (!existsSync(configPath())) {
    output("Agent is not enrolled.");
    return;
  }
  const config = loadConfig();
  output(`Agent ID: ${config.agentId}`);
  output(`Alias: ${config.alias}`);
  output(`Server: ${config.server}`);
  output(`Profile: ${config.policy.profile}`);
  output(`Config: ${configPath()}`);
  output(`Activity log: ${agentActivityLogPath(configPath())}`);
}

function installService(): void {
  const config = existsSync(configPath()) ? loadConfig() : undefined;
  const command = `ssh-mcp-pro-agent run`;
  if (process.platform === "win32") {
    output("Windows service installation requires an elevated PowerShell session.");
    output(`Use a service manager such as NSSM or PowerShell Scheduled Task to run: ${command}`);
    output(`Agent config: ${configPath()}`);
    return;
  }
  if (process.platform === "darwin") {
    output("Create a launchd plist that runs:");
    output(command);
    output(`Agent config: ${configPath()}`);
    return;
  }
  output("Create a systemd service with ExecStart:");
  output(command);
  output(`User=${process.env.USER ?? "sshautomator"}`);
  output(`Agent=${config?.agentId ?? "not-enrolled"}`);
}

function uninstallService(): void {
  if (process.platform === "win32") {
    output("Remove the Windows service or scheduled task that runs ssh-mcp-pro-agent run.");
    return;
  }
  if (process.platform === "darwin") {
    output("Unload and remove the launchd plist that runs ssh-mcp-pro-agent run.");
    return;
  }
  output("Disable and remove the systemd service that runs ssh-mcp-pro-agent run.");
}

function printAgentUsage(): void {
  output("Usage:");
  output("  ssh-mcp-pro-agent enroll --server <url> --token <token> --alias <alias>");
  output("  ssh-mcp-pro-agent enroll --server <url> --browser --alias <alias>");
  output("  ssh-mcp-pro-agent run [--verbose] [--show-commands] [--show-output]");
  output("    Command/output previews are console-only and require trusted local use.");
  output("  ssh-mcp-pro-agent status");
  output("  ssh-mcp-pro-agent logs [--tail 60] [--follow]");
  output("  ssh-mcp-pro-agent install-service");
  output("  ssh-mcp-pro-agent uninstall-service");
  output("  ssh-mcp-pro-agent update status (read-only local update state)");
  output("  ssh-mcp-pro-agent update recover-systemd --maintenance LEASE_ID");
  output("  ssh-mcp-pro-agent update recover-windows --maintenance LEASE_ID");
  output("  ssh-mcp-pro-agent update recover-windows-migration --maintenance INSTALLED_VERSION");
  output(
    "  ssh-mcp-pro-agent update recover-windows-disabled-migration --maintenance INSTALLED_VERSION",
  );
  output("  ssh-mcp-pro-agent update check");
  output("  ssh-mcp-pro-agent update auto-enable|auto-disable|auto-status (local owner)");
  output("  ssh-mcp-pro-agent update install-systemd (enrolled Linux device without a service)");
  output("  ssh-mcp-pro-agent update install-windows (enrolled Windows device without a task)");
  output(
    "  ssh-mcp-pro-agent update upgrade-systemd|upgrade-windows --maintenance INSTALLED_VERSION",
  );
  output("  ssh-mcp-pro-agent update verify (requires trusted GitHub CLI; does not install)");
  output("  ssh-mcp-pro-agent update verify-runtime (no install)");
  output("  ssh-mcp-pro-agent update verify-legacy VERSION (no install)");
  output("  ssh-mcp-pro-agent update reconstruct-legacy VERSION (Linux, no activation)");
  output("  ssh-mcp-pro-agent update reconstruction-status (verify retained integrity)");
  output("  ssh-mcp-pro-agent update stage (no activation)");
  output("  ssh-mcp-pro-agent update prepare-migration (no service changes)");
  output("  ssh-mcp-pro-agent update migration-status (read-only recovery record)");
  output("  ssh-mcp-pro-agent update inspect-systemd (read-only Linux user service)");
  output("  ssh-mcp-pro-agent update backup-systemd (preserve Linux legacy package)");
  output(
    "  ssh-mcp-pro-agent update migrate-systemd --maintenance DEVICE VERSION SHA256 SOURCE_SHA",
  );
  output("  ssh-mcp-pro-agent --version");
}

function printAgentVersion(): void {
  const version = installedPackageVersion();
  if (version === "unknown") {
    throw new Error("Agent package version is unavailable");
  }
  output(version);
}

export async function runAgentCli(argv: string[], state?: AgentRuntimeState): Promise<void> {
  const command = argv[0] ?? "help";
  switch (command) {
    case "enroll":
      await enroll(argv.slice(1));
      break;
    case "remote":
      if (!existsSync(configPath())) {
        output("ssh-mcp-pro: device is not enrolled yet. Starting browser setup...");
        await enroll(["--browser", ...argv.slice(1)]);
      }
      await runAgent(state, argv.slice(1));
      break;
    case "run":
      await runAgent(state, argv.slice(1));
      break;
    case "browser":
      output(JSON.stringify(runAgentBrowserCommand(argv, installedPackageVersion()), null, 2));
      break;
    case "update":
      output(
        JSON.stringify(
          await runAgentUpdateCommand(argv, installedPackageVersion(), configPath()),
          null,
          2,
        ),
      );
      break;
    case "status":
      status();
      break;
    case "logs":
      await showAgentActivityLogs(configPath(), argv.slice(1));
      break;
    case "install-service":
      installService();
      break;
    case "uninstall-service":
      uninstallService();
      break;
    case "help":
    case "--help":
    case "-h":
      printAgentUsage();
      break;
    case "--version":
    case "-v":
      printAgentVersion();
      break;
    default:
      throw new Error("Unknown agent command. Run ssh-mcp-pro-agent --help for usage.");
  }
}
/** Keep installed agents online across transient socket failures without re-enrollment. */
export function runAgentCliWithReconnect(
  argv: string[],
  run: (args: string[], state?: AgentRuntimeState) => Promise<void> = runAgentCli,
  pause: (delayMs: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  let delayMs = 1_000;
  const state: AgentRuntimeState = {
    seenActions: new Map<string, number>(),
    seenPolicyUpdateNonces: new Map<string, number>(),
  };
  // Schedule each attempt independently so long-lived agents do not retain retry stacks.
  return new Promise<void>((resolve, reject) => {
    function handleFailure(error: unknown): void {
      if (
        (argv[0] !== "run" && argv[0] !== "remote") ||
        !(error instanceof RetryableAgentTransportError)
      ) {
        reject(error);
        return;
      }
      const currentDelayMs = delayMs;
      delayMs = Math.min(delayMs * 2, 30_000);
      process.stderr.write(
        `Agent connection lost; retrying in ${currentDelayMs / 1_000} seconds.\n`,
      );
      void Promise.resolve()
        .then(() => pause(currentDelayMs))
        .then(attempt, reject);
    }

    function attempt(): void {
      void Promise.resolve()
        .then(() => run(argv, state))
        .then(resolve, handleFailure);
    }

    attempt();
  });
}
