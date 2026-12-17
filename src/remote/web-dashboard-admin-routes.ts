import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import type { AgentWebSocketHandler } from "./agent-handler.js";
import { addNoStore, readJson } from "./http-util.js";
import type { RemoteStore } from "./store.js";
import type { AuditEvent, RemotePrincipal } from "./types.js";
import { jsonResponse } from "./util.js";

const ADMIN_PREFIX = "/api/dashboard/admin/";
const USER_ID_PATTERN = /^[A-Za-z0-9:_-]{1,128}$/u;

export interface AdminRouteDependencies {
  store: RemoteStore;
  agentHandler: Pick<AgentWebSocketHandler, "disconnectRevokedAgent">;
  audit: (event: Omit<AuditEvent, "id" | "createdAt">) => void;
}

export interface AdminOwnerCheck {
  isUsageOwner(principal: RemotePrincipal): boolean;
  isOwnerIdentity(identity: {
    provider?: string | undefined;
    githubLogin?: string | undefined;
    email?: string | undefined;
  }): boolean;
}

/** Stable, non-reversible reference for audit records of erased accounts. */
function accountReference(userId: string): string {
  return createHash("sha256").update(userId).digest("hex").slice(0, 12);
}

function reasonFrom(body: Record<string, unknown>): string | null {
  const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 200) : "";
  return reason || null;
}

function sendUserList(
  deps: AdminRouteDependencies,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): void {
  const url = new URL(req.url ?? pathname, "http://localhost");
  jsonResponse(
    res,
    200,
    deps.store.admin.listUsers({
      query: url.searchParams.get("query") ?? undefined,
      limit: Number(url.searchParams.get("limit") ?? 25) || 25,
      offset: Number(url.searchParams.get("offset") ?? 0) || 0,
    }),
    addNoStore(),
  );
}

/** Returns undefined for anything that is not a well-formed account route. */
function parseUserRoute(route: string): { userId: string; action: string | undefined } | undefined {
  const match = /^users\/([^/]+)(?:\/(suspend|unsuspend|delete))?$/u.exec(route);
  if (!match) return undefined;
  let userId: string;
  try {
    userId = decodeURIComponent(match.at(1) ?? "");
  } catch {
    return undefined;
  }
  if (!USER_ID_PATTERN.test(userId)) return undefined;
  return { userId, action: match.at(2) };
}

/**
 * Service-owner account administration. The dashboard router has already
 * validated browser mutation headers; every route re-checks owner access on
 * the server and never trusts the client to hide controls.
 */
export async function handleAdminRoute(
  deps: AdminRouteDependencies,
  owners: AdminOwnerCheck,
  principal: RemotePrincipal | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<boolean> {
  if (!pathname.startsWith(ADMIN_PREFIX)) return false;
  if (!principal) {
    jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
    return true;
  }
  if (!owners.isUsageOwner(principal)) {
    jsonResponse(res, 403, { error: "Service owner access required" }, addNoStore());
    return true;
  }
  const route = pathname.slice(ADMIN_PREFIX.length);
  if (route === "users" && req.method === "GET") {
    sendUserList(deps, req, res, pathname);
    return true;
  }
  const parsed = parseUserRoute(route);
  if (!parsed) {
    jsonResponse(res, 404, { error: "Account not found" }, addNoStore());
    return true;
  }
  const { userId, action } = parsed;
  if (!action) {
    if (req.method !== "GET") {
      jsonResponse(res, 405, { error: "Method not allowed" }, addNoStore());
      return true;
    }
    const detail = deps.store.admin.getUserDetail(userId);
    if (!detail) jsonResponse(res, 404, { error: "Account not found" }, addNoStore());
    else jsonResponse(res, 200, detail, addNoStore());
    return true;
  }
  if (req.method !== "POST") {
    jsonResponse(res, 405, { error: "Method not allowed" }, addNoStore());
    return true;
  }
  await mutateAccount(deps, owners, principal, req, res, userId, action);
  return true;
}

async function mutateAccount(
  deps: AdminRouteDependencies,
  owners: AdminOwnerCheck,
  principal: RemotePrincipal,
  req: IncomingMessage,
  res: ServerResponse,
  userId: string,
  action: string,
): Promise<void> {
  const target = deps.store.getUserById(userId);
  const detail =
    target && target.provider !== "demo" ? deps.store.admin.getUserDetail(userId) : undefined;
  if (!target || !detail) {
    jsonResponse(res, 404, { error: "Account not found" }, addNoStore());
    return;
  }
  if (target.id === principal.userId) {
    jsonResponse(res, 409, { error: "You cannot change your own account" }, addNoStore());
    return;
  }
  if (owners.isOwnerIdentity(target)) {
    jsonResponse(
      res,
      409,
      { error: "Service owner accounts cannot be changed here" },
      addNoStore(),
    );
    return;
  }
  const body = await readJson(req);
  const now = new Date().toISOString();
  const audit = (eventType: string, metadata: Record<string, unknown>): void => {
    deps.audit({ userId: principal.userId, eventType, severity: "warn", metadata });
  };

  if (action === "suspend") {
    const reason = reasonFrom(body);
    deps.store.admin.setSuspended(userId, now, reason);
    audit("admin_user_suspended", { target_ref: accountReference(userId), reason });
    jsonResponse(res, 200, { suspended: true, userId }, addNoStore());
    return;
  }
  if (action === "unsuspend") {
    deps.store.admin.setSuspended(userId, null, null);
    audit("admin_user_unsuspended", { target_ref: accountReference(userId) });
    jsonResponse(res, 200, { suspended: false, userId }, addNoStore());
    return;
  }
  // Permanent erasure requires typing the account label exactly.
  if (body.confirm !== detail.label) {
    jsonResponse(res, 400, { error: "Type the account name to confirm deletion" }, addNoStore());
    return;
  }
  for (const agentId of deps.store.admin.listAgentIds(userId)) {
    deps.agentHandler.disconnectRevokedAgent(agentId);
  }
  if (!deps.store.admin.deleteUser(userId)) {
    jsonResponse(res, 404, { error: "Account not found" }, addNoStore());
    return;
  }
  audit("admin_user_deleted", {
    target_ref: accountReference(userId),
    provider: detail.provider,
    devices: detail.devices,
  });
  jsonResponse(res, 200, { deleted: true, userId }, addNoStore());
}
