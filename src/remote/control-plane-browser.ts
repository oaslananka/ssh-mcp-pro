import { isRecord, safeError } from "./http-util.js";
import { isNamedBrowserTool, namedBrowserCall } from "./browser-named-tools.js";
import { browserAuthorityCurrent, resolveBrowserAuthority } from "./browser-read-authority.js";
import type { RemoteStore } from "./store.js";
import type {
  ActionResultEnvelope,
  AuditEvent,
  RemoteAgentRecord,
  RemoteCapability,
  RemotePrincipal,
  RemoteToolName,
} from "./types.js";

export interface BrowserBinding {
  siteClient?: string;
  connectionId: string;
  grantRevision: number;
  checkSite?: () => boolean;
}

export function signedBrowserFields(binding?: BrowserBinding) {
  if (!binding) return {};
  return {
    connection_id: binding.connectionId,
    grant_revision: binding.grantRevision,
    ...(binding.siteClient ? { site_client: binding.siteClient } : {}),
  };
}

export interface BrowserDispatchDeps {
  stillSelected?: () => boolean;
  store: RemoteStore;
  audit: (event: Omit<AuditEvent, "id" | "createdAt">) => void;
  dispatchAction: (
    principal: RemotePrincipal,
    agent: RemoteAgentRecord,
    tool: RemoteToolName,
    capability: RemoteCapability,
    args: Record<string, unknown>,
    browserAuthority: BrowserBinding,
  ) => Promise<ActionResultEnvelope>;
}

/**
 * Signed, grant-revision-bound control-plane browser dispatch.
 * Re-verifies live authority both before dispatch and before releasing results
 * to the AI client so mid-flight revocations fail closed.
 */
export async function callAuthorizedBrowserTool(
  deps: BrowserDispatchDeps,
  principal: RemotePrincipal,
  agent: RemoteAgentRecord,
  tool: RemoteToolName,
  capability: RemoteCapability,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const authority = resolveBrowserAuthority(deps.store, principal, agent.id, tool);
  if (!authority) {
    deps.audit({
      userId: principal.userId,
      agentId: agent.id,
      eventType: "browser_action_denied",
      severity: "warn",
      metadata: { tool, capability, reason: "authority_preflight_failed" },
    });
    throw safeError("POLICY_DENIED", "Browser sharing is not authorized for this connection", 403);
  }
  const binding: BrowserBinding = {
    connectionId: authority.connectionId,
    grantRevision: authority.grantRevision,
  };
  if (agent.id.startsWith("agt_browser_") && tool === "browser_navigate" && args.tab_id === 0) {
    const name = deps.store.getClient(authority.clientId)?.clientName.trim();
    binding.siteClient = name ? name.slice(0, 100) : "AI app";
    binding.checkSite = () =>
      browserAuthorityCurrent(deps.store, principal, authority, tool) &&
      deps.stillSelected?.() === true;
  }
  // Authority above is checked against the named tool; the device receives its one fixed call.
  const named = isNamedBrowserTool(tool) ? namedBrowserCall(tool, args) : undefined;
  const result = await deps.dispatchAction(
    principal,
    agent,
    named ? "browser_api" : tool,
    capability,
    named ? named.args : args,
    binding,
  );
  // Fail closed if grant revision, connection, device or policy changed in flight.
  if (!browserAuthorityCurrent(deps.store, principal, authority, tool)) {
    deps.audit({
      userId: principal.userId,
      agentId: agent.id,
      eventType: "browser_action_revoked_in_flight",
      severity: "warn",
      metadata: { tool, connection_id: authority.connectionId },
    });
    throw safeError(
      "POLICY_DENIED",
      "Browser sharing authorization changed before completion",
      403,
    );
  }
  if (result.status !== "ok") {
    const rawMessage = result.message ?? "Browser action was denied or could not complete";
    const sitePromptMessage =
      agent.id.startsWith("agt_browser_") && rawMessage.startsWith("Site permission required for ")
        ? `${rawMessage}. Approve or dismiss the request in the SSH MCP Pro browser extension.`
        : rawMessage;
    throw safeError(
      result.error_code ?? "POLICY_DENIED",
      sitePromptMessage,
      result.error_code === "UNSUPPORTED_PLATFORM" ? 409 : 422,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout ?? "{}");
  } catch {
    throw safeError("INTERNAL_ERROR", "Device returned an unreadable browser result", 502);
  }
  if (!isRecord(parsed)) {
    throw safeError("INTERNAL_ERROR", "Device returned an unreadable browser result", 502);
  }
  return { device: agent.alias, ...(named ? named.result(parsed.result) : parsed) };
}
