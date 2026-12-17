import { browserOnlyPolicy } from "./browser-pairing.js";
import { id, nowIso, randomToken, signEnvelope, type PemKeyPair } from "./crypto.js";
import { asString, isRecord, safeError } from "./http-util.js";
import { requireKnownToolCapability } from "./mcp-tool-auth.js";
import { REVIEWER_DEMO_TOOL_NAMES } from "./mcp-tools.js";
import { reviewerDemoToolResult } from "./reviewer-demo-fixtures.js";
import { mergeCustomPolicy } from "./policy.js";
import { safeStoredActionArgs, safeStoredActionResult } from "./action-record-sanitize.js";
import { agentSupportsDesktop } from "./desktop-support.js";
import { callAuthorizedBrowserTool } from "./control-plane-browser.js";
import { hasCapability, isAccountGatedCapability, scopesGrantCapability } from "./scopes.js";
import type { RemoteStore } from "./store.js";
import type { OAuthHandler } from "./oauth-handler.js";
import type { AgentEnrollmentService } from "./agent-enrollment.js";
import type { AgentWebSocketHandler, AgentConnection, PendingAction } from "./agent-handler.js";
import type {
  ActionRecord,
  ActionRequestEnvelope,
  ActionResultEnvelope,
  AuditEvent,
  RemoteAgentRecord,
  RemoteCapability,
  RemoteConfig,
  RemoteErrorCode,
  RemotePrincipal,
  RemoteToolName,
} from "./types.js";
import { REVIEWER_DEMO_USER_ID, isBrowserTool, isDesktopTool } from "./types.js";

export class RemoteAgentOperations {
  constructor(
    private readonly config: RemoteConfig,
    private readonly store: RemoteStore,
    private readonly oauth: OAuthHandler,
    private readonly enrollment: AgentEnrollmentService,
    private readonly agentHandler: AgentWebSocketHandler,
    private readonly agentConnections: Map<string, AgentConnection>,
    private readonly pendingActions: Map<string, PendingAction>,
    private readonly controlPlaneKeyPair: PemKeyPair,
    private readonly audit: (event: Omit<AuditEvent, "id" | "createdAt">) => void,
  ) {}

  private callReviewerTool(
    principal: RemotePrincipal,
    tool: RemoteToolName,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    if (
      !this.oauth.isReviewerEnabled() ||
      principal.provider !== "demo" ||
      principal.userId !== REVIEWER_DEMO_USER_ID ||
      !REVIEWER_DEMO_TOOL_NAMES.has(tool)
    ) {
      throw safeError(
        "INVALID_SCOPE",
        "Reviewer sandbox only supports synthetic read-only tools",
        403,
      );
    }
    const capability = requireKnownToolCapability(tool);
    if (!hasCapability(principal.capabilities, capability)) {
      throw safeError("INVALID_SCOPE", `Scope does not grant ${capability}`, 403);
    }
    return reviewerDemoToolResult(tool, args);
  }

  private mayAccessAgent(principal: RemotePrincipal, agent: RemoteAgentRecord): boolean {
    if (agent.userId !== principal.userId) return false;
    if (principal.connectionId) {
      const connection = this.store.getOAuthConnection(principal.userId, principal.connectionId);
      return (
        connection?.status === "active" &&
        connection.clientId === principal.clientId &&
        this.store.isDeviceGranted(principal.userId, principal.connectionId, agent.id)
      );
    }
    return !this.store.isStrictVisibilityEnabled(principal.userId);
  }

  visibleAgents(principal: RemotePrincipal): RemoteAgentRecord[] {
    return this.store
      .listAgents(principal.userId)
      .filter((agent) => this.mayAccessAgent(principal, agent));
  }

  requireVisibleAgent(principal: RemotePrincipal, agent: RemoteAgentRecord): void {
    if (!this.mayAccessAgent(principal, agent)) {
      this.audit({
        userId: principal.userId,
        agentId: agent.id,
        eventType: "device_access_denied",
        severity: "warn",
        metadata: { connection_id: principal.connectionId ?? "legacy" },
      });
      throw safeError("AGENT_NOT_FOUND", "Device not available to this AI connection", 404);
    }
  }

  async callRemoteTool(
    principal: RemotePrincipal,
    tool: RemoteToolName,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (principal.provider === "demo" || principal.userId === REVIEWER_DEMO_USER_ID) {
      return this.callReviewerTool(principal, tool, args);
    }

    const capability = this.requireToolCapability(principal, tool, args);
    if (isBrowserTool(tool)) {
      const agent = this.requireAgent(principal, args);
      return callAuthorizedBrowserTool(
        {
          store: this.store,
          audit: this.audit,
          dispatchAction: (p, a, t, c, actionArgs, browserAuthority) =>
            this.dispatchAction(p, a, t, c, actionArgs, browserAuthority),
        },
        principal,
        agent,
        tool,
        capability,
        args,
      );
    }

    if (tool === "list_hosts") {
      return {
        hosts: this.visibleAgents(principal).map((agent) => ({
          id: agent.id,
          alias: agent.alias,
          status: agent.status,
          host: agent.hostMetadata,
        })),
      };
    }
    if (tool === "list_agents") {
      return {
        agents: this.visibleAgents(principal).map((agent) =>
          this.agentHandler.describeAgent(agent),
        ),
      };
    }
    if (tool === "create_enrollment_token") {
      return this.enrollment.prepareEnrollment(principal, args);
    }
    if (tool === "get_agent_install_command") {
      const agent = this.requireAgent(principal, args);
      if (agent.id.startsWith("agt_browser_")) {
        throw safeError("UNSUPPORTED_PLATFORM", "Manage this browser in the extension", 409);
      }
      return this.enrollment.installCommand(agent, undefined);
    }
    if (tool === "update_agent_policy") {
      const agent = this.requireAgent(principal, args);
      return {
        agent: this.agentHandler.describeAgent(
          this.updateAgentPolicy(principal, agent, args.policy),
        ),
      };
    }
    if (tool === "revoke_agent") {
      const agent = this.requireAgent(principal, args);
      return { agent: this.agentHandler.describeAgent(this.revokeAgent(principal, agent)) };
    }
    if (tool === "get_audit_events") {
      const agentId = asString(args.agent_id_or_alias)
        ? this.requireAgent(principal, args).id
        : undefined;
      const allowed = new Set(this.visibleAgents(principal).map((agent) => agent.id));
      return {
        events: this.store
          .listAudit(principal.userId, agentId, Number(args.limit ?? 50))
          .filter((event) => !!event.agentId && allowed.has(event.agentId)),
      };
    }

    const agent = this.requireAgent(principal, args);
    if (Object.getOwnPropertyDescriptor(agent.policy.capabilities, capability)?.value !== true) {
      this.audit({
        userId: principal.userId,
        agentId: agent.id,
        eventType: "action_denied",
        severity: "warn",
        metadata: { tool, capability, reason: "capability disabled by agent policy" },
      });
      throw safeError("CAPABILITY_DENIED", `Agent policy does not allow ${capability}`, 403);
    }
    if (isDesktopTool(tool)) return this.callDesktopTool(principal, agent, tool, capability, args);
    const actionResult = await this.dispatchAction(principal, agent, tool, capability, args);
    // The agent handler has verified the envelope. Keep replay and signature
    // fields on the server, including for clients using the legacy transport.
    return {
      action: {
        status: actionResult.status,
        exit_code: actionResult.exit_code,
        stdout: actionResult.stdout,
        stderr: actionResult.stderr,
        started_at: actionResult.started_at,
        finished_at: actionResult.finished_at,
        truncated: actionResult.truncated,
        next_offset_bytes: actionResult.next_offset_bytes,
        error_code: actionResult.error_code,
        message: actionResult.message,
      },
    };
  }

  /**
   * Desktop results are shaped for MCP: geometry stays structured, and the
   * screen image is returned separately so the MCP layer can emit an image
   * content block instead of embedding base64 in structured JSON.
   */
  private async callDesktopTool(
    principal: RemotePrincipal,
    agent: RemoteAgentRecord,
    tool: RemoteToolName,
    capability: RemoteCapability,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!agentSupportsDesktop(agent.hostMetadata?.agentVersion)) {
      throw safeError(
        "UNSUPPORTED_PLATFORM",
        "This device's agent is too old for desktop control. Update the agent on the device, then retry.",
        409,
      );
    }
    const result = await this.dispatchAction(principal, agent, tool, capability, args);
    if (result.status !== "ok") {
      throw safeError(
        result.error_code ?? "INTERNAL_ERROR",
        result.message ?? "The desktop action did not complete",
        422,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout ?? "{}");
    } catch {
      throw safeError("INTERNAL_ERROR", "The device returned an unreadable desktop result", 502);
    }
    if (!isRecord(parsed)) {
      throw safeError("INTERNAL_ERROR", "The device returned an unreadable desktop result", 502);
    }
    return { device: agent.alias, ...parsed };
  }

  private requireToolCapability(
    principal: RemotePrincipal,
    tool: RemoteToolName,
    args: Record<string, unknown>,
  ): ActionRecord["capability"] {
    const capability = requireKnownToolCapability(tool);
    if (!hasCapability(principal.capabilities, capability)) {
      if (
        isAccountGatedCapability(capability) &&
        scopesGrantCapability(principal.scopes, capability)
      ) {
        throw safeError(
          "CAPABILITY_DENIED",
          "Shell tools are turned off for this account. The account owner can turn them on in the ssh-mcp-pro dashboard under Connected AI Apps.",
          403,
        );
      }
      throw safeError("INVALID_SCOPE", `Scope does not grant ${capability}`, 403);
    }
    // Both operations read existing data before writing. Enforce both grants.
    if (tool === "file_replace" && !hasCapability(principal.capabilities, "files.read")) {
      throw safeError("INVALID_SCOPE", "Replace requires files.read and files.write", 403);
    }
    if (
      tool === "file_manage" &&
      args.operation === "copy" &&
      !hasCapability(principal.capabilities, "files.read")
    ) {
      throw safeError("INVALID_SCOPE", "Copy requires files.read and files.write", 403);
    }
    return capability;
  }

  updateAgentPolicy(
    principal: RemotePrincipal,
    agent: RemoteAgentRecord,
    value: unknown,
  ): RemoteAgentRecord {
    if (!hasCapability(principal.capabilities, "agents.admin")) {
      throw safeError("INVALID_SCOPE", "agents:admin scope is required", 403);
    }
    const nextVersion = agent.policyVersion + 1;
    const requested = mergeCustomPolicy(isRecord(value) ? value : {});
    const merged = agent.id.startsWith("agt_browser_") ? browserOnlyPolicy(requested) : requested;
    const policy = {
      ...merged,
      maxActionTimeoutSeconds: Math.min(
        merged.maxActionTimeoutSeconds,
        this.config.maxActionTimeoutSeconds,
      ),
      maxOutputBytes: Math.min(merged.maxOutputBytes, this.config.maxOutputBytes),
      version: nextVersion,
    };
    const updated = {
      ...agent,
      profile: policy.profile,
      policy,
      policyVersion: nextVersion,
      updatedAt: nowIso(),
    };
    this.store.updateAgent(updated);
    const live = this.agentConnections.get(agent.id);
    if (live) {
      this.agentHandler.sendPolicyUpdate(updated, live.connection);
    }
    this.audit({
      userId: principal.userId,
      agentId: agent.id,
      eventType: "policy_updated",
      severity: "warn",
      metadata: { profile: updated.profile, policy_version: updated.policyVersion },
    });
    return updated;
  }

  revokeAgent(principal: RemotePrincipal, agent: RemoteAgentRecord): RemoteAgentRecord {
    if (!hasCapability(principal.capabilities, "agents.admin")) {
      throw safeError("INVALID_SCOPE", "agents:admin scope is required", 403);
    }
    const updated = { ...agent, status: "revoked" as const, updatedAt: nowIso() };
    this.store.updateAgent(updated);
    this.agentHandler.disconnectRevokedAgent(agent.id);
    this.audit({
      userId: principal.userId,
      agentId: agent.id,
      eventType: "agent_revoked",
      severity: "warn",
      metadata: {},
    });
    return updated;
  }

  private createSignedActionEnvelope(input: {
    actionId: string;
    principal: RemotePrincipal;
    agent: RemoteAgentRecord;
    tool: RemoteToolName;
    capability: ActionRecord["capability"];
    args: Record<string, unknown>;
    issuedAt: string;
    deadline: string;
    browserAuthority?: { connectionId: string; grantRevision: number } | undefined;
  }): ActionRequestEnvelope {
    const envelope: ActionRequestEnvelope = {
      type: "action.request",
      action_id: input.actionId,
      agent_id: input.agent.id,
      user_id: input.principal.userId,
      ...(input.browserAuthority
        ? {
            connection_id: input.browserAuthority.connectionId,
            grant_revision: input.browserAuthority.grantRevision,
          }
        : {}),
      tool: input.tool,
      capability: input.capability,
      args: input.args,
      policy_version: input.agent.policyVersion,
      issued_at: input.issuedAt,
      deadline: input.deadline,
      nonce: randomToken(16),
      signature: "",
    };
    envelope.signature = signEnvelope(
      envelope as unknown as Record<string, unknown>,
      this.controlPlaneKeyPair.privateKeyPem,
    );
    return envelope;
  }

  private async dispatchAction(
    principal: RemotePrincipal,
    agent: RemoteAgentRecord,
    tool: RemoteToolName,
    capability: ActionRecord["capability"],
    args: Record<string, unknown>,
    browserAuthority?: { connectionId: string; grantRevision: number },
  ): Promise<ActionResultEnvelope> {
    if (agent.status === "revoked") {
      throw safeError("AGENT_REVOKED", "Agent is revoked", 410);
    }
    if (agent.id.startsWith("agt_browser_") && !isBrowserTool(tool)) {
      throw safeError("CAPABILITY_DENIED", "Browser profiles accept browser actions only", 403);
    }
    const live = this.agentConnections.get(agent.id);
    if (!live) {
      throw safeError("AGENT_OFFLINE", "Agent is offline", 503);
    }
    const actionId = id("act");
    const timeoutSeconds = Math.min(
      Number(args.timeout_seconds ?? agent.policy.maxActionTimeoutSeconds),
      agent.policy.maxActionTimeoutSeconds,
      this.config.maxActionTimeoutSeconds,
    );
    const issuedAt = nowIso();
    const deadline = new Date(Date.now() + timeoutSeconds * 1000).toISOString();
    const envelope = this.createSignedActionEnvelope({
      actionId,
      principal,
      agent,
      tool,
      capability,
      args,
      issuedAt,
      deadline,
      browserAuthority,
    });
    const action: ActionRecord = {
      id: actionId,
      userId: principal.userId,
      agentId: agent.id,
      tool,
      capability,
      args: safeStoredActionArgs(tool, args),
      status: "sent",
      issuedAt,
      deadline,
    };
    this.store.insertAction(action);
    this.audit({
      userId: principal.userId,
      agentId: agent.id,
      actionId,
      eventType: "action_requested",
      severity: "info",
      metadata: { tool, capability },
    });
    this.audit({
      userId: principal.userId,
      agentId: agent.id,
      actionId,
      eventType: "action_allowed",
      severity: "info",
      metadata: { tool, capability },
    });
    let result: ActionResultEnvelope;
    try {
      result = await new Promise<ActionResultEnvelope>((resolve, reject) => {
        const timeout = setTimeout(
          () => {
            this.pendingActions.delete(actionId);
            reject(Object.assign(new Error("Agent timed out"), { code: "AGENT_TIMEOUT" }));
          },
          timeoutSeconds * 1000 + 2000,
        );
        this.pendingActions.set(actionId, {
          action,
          connection: live.connection,
          resolve,
          reject,
          timeout,
        });
        live.connection.sendJson(envelope);
      });
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? (error as { code: RemoteErrorCode }).code
          : "INTERNAL_ERROR";
      this.store.updateAction({
        ...action,
        status: code === "AGENT_TIMEOUT" ? "timeout" : "error",
        completedAt: nowIso(),
        errorCode: code,
      });
      this.audit({
        userId: principal.userId,
        agentId: agent.id,
        actionId,
        eventType: "action_denied_or_failed",
        severity: "warn",
        metadata: { status: "error", error_code: code },
      });
      if (code === "ACTION_OUTCOME_UNKNOWN") {
        throw safeError(
          code,
          "Agent connection lost after dispatch; action outcome is unknown. Inspect current state before retrying; do not automatically replay the action.",
          409,
        );
      }
      throw safeError(
        code,
        code === "AGENT_TIMEOUT" ? "Agent timed out" : "Agent action failed",
        504,
      );
    }
    this.store.updateAction({
      ...action,
      status: result.status === "ok" ? "completed" : "error",
      completedAt: nowIso(),
      result: safeStoredActionResult(tool, result),
      errorCode: result.error_code,
    });
    this.audit({
      userId: principal.userId,
      agentId: agent.id,
      actionId,
      eventType: result.status === "ok" ? "action_completed" : "action_denied_or_failed",
      severity: result.status === "ok" ? "info" : "warn",
      metadata: { status: result.status, error_code: result.error_code },
    });
    return result;
  }

  private requireAgent(
    principal: RemotePrincipal,
    args: Record<string, unknown>,
  ): RemoteAgentRecord {
    const agent = this.resolveAgent(principal.userId, asString(args.agent_id_or_alias) ?? "");
    if (!agent) {
      throw safeError("AGENT_NOT_FOUND", "Agent not found", 404);
    }
    this.requireVisibleAgent(principal, agent);
    return agent;
  }

  resolveAgent(userId: string, value: string): RemoteAgentRecord | undefined {
    if (!value) {
      return undefined;
    }
    const byId = this.store.getAgent(value);
    if (byId?.userId === userId) {
      return byId;
    }
    return this.store.getAgentByAlias(userId, value);
  }
}
