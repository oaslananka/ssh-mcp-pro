import { hashSecret, id, nowIso, randomToken } from "./crypto.js";
import { asString, quotePosixArg, quotePowerShellArg, safeError } from "./http-util.js";
import { createAgentPolicy } from "./policy.js";
import { hasCapability } from "./scopes.js";
import type { RemoteStore } from "./store.js";
import type { AuditEvent, RemoteAgentRecord, RemoteConfig, RemotePrincipal } from "./types.js";

/** An approved setup that no computer has completed yet. */
function isUnfinishedSetup(agent: RemoteAgentRecord): boolean {
  return agent.status === "pending" && !agent.publicKey && !agent.lastSeenAt;
}

/** Owns agent enrollment and user-facing installation commands, not agent connections. */
export class AgentEnrollmentService {
  constructor(
    private readonly config: RemoteConfig,
    private readonly store: RemoteStore,
    private readonly audit: (event: Omit<AuditEvent, "id" | "createdAt">) => void,
  ) {}

  /** Only the signed-in owner may finish an MCP enrollment in the browser. */
  prepareEnrollment(principal: RemotePrincipal, args: Record<string, unknown>) {
    const alias = this.availableAlias(principal, args);
    const url = new URL("/dashboard", this.config.publicBaseUrl);
    url.hash = new URLSearchParams({ enroll: alias }).toString();
    return {
      alias,
      dashboard_url: url.href,
      requires_confirmation: true,
      next_step:
        "Open the dashboard, verify the device and choose access before generating setup commands. Keep the token out of chat.",
    };
  }

  private availableAlias(principal: RemotePrincipal, args: Record<string, unknown>): string {
    if (!hasCapability(principal.capabilities, "agents.admin")) {
      throw safeError("INVALID_SCOPE", "agents:admin scope is required", 403);
    }
    const alias = asString(args.alias)?.trim();
    if (!alias || alias.length > 80) {
      throw safeError("FORBIDDEN", "alias must contain 1 to 80 characters");
    }
    const existing = this.store.getAgentByAlias(principal.userId, alias);
    if (existing && existing.status !== "revoked" && !isUnfinishedSetup(existing)) {
      throw safeError(
        "FORBIDDEN",
        "You already have a device with this name. Choose another name, or remove the old device first.",
      );
    }
    return alias;
  }

  /**
   * A revoked device still owns its alias through the per-user unique index, but
   * `availableAlias` treats that alias as reusable. Rename the revoked record
   * instead of deleting it so its audit and action history stay reviewable.
   */
  private releaseRevokedAlias(userId: string, alias: string): void {
    const stale = this.store.getAgentByAlias(userId, alias);
    if (stale?.status !== "revoked") return;
    this.store.updateAgent({
      ...stale,
      alias: `${alias} (revoked ${stale.id.slice(-6)})`,
      updatedAt: nowIso(),
    });
  }

  createEnrollmentToken(
    principal: RemotePrincipal,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    const alias = this.availableAlias(principal, args);
    // Approving again replaces a setup that stopped halfway, so its token ends too.
    this.store.removeUnfinishedAgent(principal.userId, alias);
    this.releaseRevokedAlias(principal.userId, alias);
    const profile = asString(args.requested_profile) ?? "read-only";
    const policy = createAgentPolicy(
      profile === "operations" || profile === "full-admin" ? profile : "read-only",
    );
    const now = nowIso();
    const agent: RemoteAgentRecord = {
      id: id("agt"),
      userId: principal.userId,
      alias,
      status: "pending",
      profile: policy.profile,
      policy,
      policyVersion: policy.version,
      createdAt: now,
      updatedAt: now,
    };
    const token = randomToken(32);
    this.store.insertAgent(agent);
    this.store.insertEnrollmentToken({
      id: id("enr"),
      agentId: agent.id,
      userId: principal.userId,
      tokenHash: hashSecret(token),
      expiresAt: new Date(Date.now() + this.config.enrollmentTokenTtlSeconds * 1000).toISOString(),
      createdAt: now,
    });
    this.audit({
      userId: principal.userId,
      agentId: agent.id,
      eventType: "enrollment_token_created",
      severity: "info",
      metadata: { alias, profile: policy.profile },
    });
    this.store.setupCounts.add("approved");
    if (principal.tokenId.startsWith("web_") && args.share_active_connections === true) {
      this.shareWithActiveConnections(principal.userId, agent.id, now);
    }
    return { ...this.installCommand(agent, token), enrollment_token: token };
  }

  private shareWithActiveConnections(userId: string, agentId: string, now: string): void {
    const connections = this.store.listUserOAuthConnections(userId);
    for (const connection of connections) {
      if (
        connection.status !== "active" ||
        connection.profileId ||
        connection.allDevices ||
        connection.deviceIds.length >= 100 ||
        connection.deviceIds.includes(agentId)
      ) {
        continue;
      }
      this.store.setOAuthConnectionDevices(
        userId,
        connection.id,
        [...connection.deviceIds, agentId],
        now,
      );
      this.audit({
        userId,
        agentId,
        eventType: "ai_connection_devices_updated",
        severity: "warn",
        metadata: { connection_id: connection.id, source: "device_enrollment" },
      });
    }
  }

  installCommand(agent: RemoteAgentRecord, token: string | undefined): Record<string, unknown> {
    const tokenArgument = token ?? "<create-a-new-enrollment-token>";
    const posixBase = [
      "npx --yes --package ssh-mcp-pro@latest ssh-mcp-pro-agent enroll",
      `--server ${quotePosixArg(this.config.publicBaseUrl)}`,
      `--token ${quotePosixArg(tokenArgument)}`,
      `--alias ${quotePosixArg(agent.alias)}`,
    ].join(" ");
    const powershellBase = [
      "npx --yes --package ssh-mcp-pro@latest ssh-mcp-pro-agent enroll",
      `--server ${quotePowerShellArg(this.config.publicBaseUrl)}`,
      `--token ${quotePowerShellArg(tokenArgument)}`,
      `--alias ${quotePowerShellArg(agent.alias)}`,
    ].join(" ");
    return {
      agent_id: agent.id,
      alias: agent.alias,
      token_recoverable: Boolean(token),
      commands: {
        npm: posixBase,
        run: "npx --yes --package ssh-mcp-pro@latest ssh-mcp-pro-agent run",
        windows: powershellBase,
      },
      expires_in_seconds: token ? this.config.enrollmentTokenTtlSeconds : undefined,
    };
  }
}
