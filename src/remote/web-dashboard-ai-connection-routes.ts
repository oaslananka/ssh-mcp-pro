import type { IncomingMessage, ServerResponse } from "node:http";
import { addNoStore, readJson, safeError } from "./http-util.js";
import type { RemoteStore } from "./store.js";
import type { AuditEvent, RemotePrincipal } from "./types.js";
import { jsonResponse } from "./util.js";

/** The dashboard router validates browser mutation headers before calling this handler. */
export function handleAiConnectionMutation(
  deps: { store: RemoteStore; audit: (event: Omit<AuditEvent, "id" | "createdAt">) => void },
  principal: RemotePrincipal | undefined,
  res: ServerResponse,
  pathname: string,
  operation: "disconnect" | "remove",
): void {
  if (!principal) {
    jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
    return;
  }
  const connectionId = pathname.slice(
    "/api/dashboard/ai-connections/".length,
    operation === "disconnect" ? -"/disconnect".length : undefined,
  );
  if (
    !/^con_[a-f0-9]{32}$/.test(connectionId) ||
    !deps.store.getOAuthConnection(principal.userId, connectionId)
  ) {
    jsonResponse(res, 404, { error: "AI connection not found" }, addNoStore());
    return;
  }
  if (operation === "remove") {
    if (!deps.store.removeRevokedOAuthConnection(principal.userId, connectionId)) {
      jsonResponse(res, 409, { error: "Disconnect this AI before removing it" }, addNoStore());
      return;
    }
    deps.audit({
      userId: principal.userId,
      eventType: "ai_connection_removed",
      severity: "info",
      metadata: { connection_id: connectionId },
    });
    jsonResponse(res, 200, { removed: true, connectionId }, addNoStore());
    return;
  }
  const revoked = deps.store.revokeOAuthConnection(
    principal.userId,
    connectionId,
    new Date().toISOString(),
  );
  if (revoked) {
    deps.audit({
      userId: principal.userId,
      eventType: "ai_connection_disconnected",
      severity: "warn",
      metadata: { connection_id: connectionId },
    });
  }
  jsonResponse(res, 200, { disconnected: true }, addNoStore());
}

/** Manage account-scoped OAuth grant history without modifying global registrations. */
export function handleAiClientMutation(
  deps: { store: RemoteStore; audit: (event: Omit<AuditEvent, "id" | "createdAt">) => void },
  principal: RemotePrincipal | undefined,
  res: ServerResponse,
  pathname: string,
  operation: "remove" | "revoke",
): void {
  if (!principal) {
    jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
    return;
  }
  let clientId = "";
  try {
    clientId = decodeURIComponent(
      pathname.slice(
        "/api/dashboard/ai-clients/".length,
        operation === "revoke" ? -"/revoke".length : undefined,
      ),
    );
  } catch {
    clientId = "";
  }
  // Registered clients use opaque ids; CIMD clients use their https metadata URL.
  if (
    !/^[a-zA-Z0-9_-]{1,160}$/u.test(clientId) &&
    !/^https:\/\/[^\s/?#]+\/[^\s#]{1,2000}$/u.test(clientId)
  ) {
    jsonResponse(res, 404, { error: "AI client not found" }, addNoStore());
    return;
  }
  const now = new Date().toISOString();
  if (operation === "remove") {
    const outcome = deps.store.removeUserOAuthClientHistory(principal.userId, clientId, now);
    if (outcome === "missing") {
      jsonResponse(res, 404, { error: "AI client not found" }, addNoStore());
      return;
    }
    if (outcome === "active") {
      jsonResponse(
        res,
        409,
        { error: "Revoke or disconnect active access before removing OAuth history" },
        addNoStore(),
      );
      return;
    }
    deps.audit({
      userId: principal.userId,
      eventType: "oauth_client_history_removed",
      severity: "info",
      metadata: { client_id: clientId },
    });
    jsonResponse(res, 200, { removed: true, clientId }, addNoStore());
    return;
  }
  const revoked = deps.store.revokeUserOAuthClientGrants(principal.userId, clientId, now);
  if (revoked === undefined) {
    jsonResponse(res, 404, { error: "AI client not found" }, addNoStore());
    return;
  }
  if (revoked > 0) {
    deps.audit({
      userId: principal.userId,
      eventType: "oauth_client_grants_revoked",
      severity: "warn",
      metadata: { client_id: clientId, revoked_refresh_tokens: revoked },
    });
  }
  jsonResponse(res, 200, { revokedRefreshTokens: revoked }, addNoStore());
}

/**
 * Turn shell tools (run_shell, managed processes, run_shell_as_root) on or off
 * for every AI connection of the account. Device policies still apply.
 */
export async function handleShellToolsSetting(
  deps: { store: RemoteStore; audit: (event: Omit<AuditEvent, "id" | "createdAt">) => void },
  principal: RemotePrincipal | undefined,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!principal) {
    jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
    return;
  }
  const body = await readJson(req);
  if (typeof body.enabled !== "boolean") {
    jsonResponse(res, 400, { error: "enabled must be true or false" }, addNoStore());
    return;
  }
  const changed = deps.store.setShellToolsEnabled(
    principal.userId,
    body.enabled,
    new Date().toISOString(),
  );
  if (changed) {
    deps.audit({
      userId: principal.userId,
      eventType: body.enabled ? "shell_tools_enabled" : "shell_tools_disabled",
      severity: body.enabled ? "warn" : "info",
      metadata: {},
    });
  }
  jsonResponse(res, 200, { shellTools: body.enabled }, addNoStore());
}

function parseProviderDeviceSelection(body: Record<string, unknown>): string[] | "all" {
  let selection: string[] | "all";
  if (body.allDevices === true && body.deviceIds === undefined) {
    selection = "all";
  } else if (
    body.allDevices === undefined &&
    Array.isArray(body.deviceIds) &&
    body.deviceIds.length <= 100 &&
    body.deviceIds.every((id): id is string => typeof id === "string")
  ) {
    selection = body.deviceIds;
  } else {
    throw safeError("FORBIDDEN", "Select all devices or at most 100 devices", 400);
  }
  return selection;
}

/** Explicit account-owned group update; a stale group or shared profile fails atomically. */
export async function handleAiProviderDevices(
  deps: { store: RemoteStore; audit: (event: Omit<AuditEvent, "id" | "createdAt">) => void },
  principal: RemotePrincipal | undefined,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!principal) {
    jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
    return;
  }
  const body = await readJson(req);
  const provider = body.provider;
  const connections = body.connectionIds;
  if (
    (provider !== "chatgpt" && provider !== "claude" && provider !== "google") ||
    !Array.isArray(connections) ||
    connections.length < 2 ||
    connections.length > 100 ||
    !connections.every(
      (id): id is string => typeof id === "string" && /^con_[a-f0-9]{32}$/u.test(id),
    )
  ) {
    throw safeError("FORBIDDEN", "Invalid AI provider group", 400);
  }
  const selection = parseProviderDeviceSelection(body);
  try {
    deps.store.setOAuthProviderDevices(
      principal.userId,
      provider,
      connections,
      selection,
      new Date().toISOString(),
    );
  } catch {
    throw safeError("FORBIDDEN", "Group or device selection changed; refresh and retry", 409);
  }
  deps.audit({
    userId: principal.userId,
    eventType: "ai_provider_devices_updated",
    severity: "warn",
    metadata: { provider, connection_count: connections.length, all_devices: selection === "all" },
  });
  jsonResponse(res, 200, { updated: true, connectionCount: connections.length }, addNoStore());
}
