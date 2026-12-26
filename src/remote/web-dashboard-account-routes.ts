import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentWebSocketHandler } from "./agent-handler.js";
import { hostedAccountConfirmLabel, hostedAccountReference } from "./hosted-account-identity.js";
import { addNoStore, readJson } from "./http-util.js";
import { disconnectSignInMethod, listSignInMethods } from "./sign-in-methods.js";
import type { RemoteStore } from "./store.js";
import type { AuditEvent, RemotePrincipal, SignInProvider } from "./types.js";
import { jsonResponse } from "./util.js";

export interface AccountRouteDependencies {
  store: RemoteStore;
  agentHandler: Pick<AgentWebSocketHandler, "disconnectRevokedAgent">;
  audit: (event: Omit<AuditEvent, "id" | "createdAt">) => void;
}

export interface AccountSessionClearer {
  clearSessionCookie: () => string;
}

export interface AccountSessionControl extends AccountSessionClearer {
  sessionTokenHash: (req: IncomingMessage) => string | undefined;
  startSignInLink: (
    req: IncomingMessage,
    res: ServerResponse,
    principal: RemotePrincipal,
    provider: SignInProvider,
  ) => string | undefined;
}

/**
 * Signed-in users can add a second sign-in or erase their own hosted account. The dashboard router has
 * already validated browser mutation headers. Confirmation must match the
 * account label exactly; the owner Admin tab remains a separate path.
 */
export async function handleSelfAccountRoute(
  deps: AccountRouteDependencies,
  auth: AccountSessionControl,
  principal: RemotePrincipal | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<boolean> {
  const provider = /^\/api\/dashboard\/account\/sign-in-methods\/(github|google)$/u.exec(
    pathname,
  )?.[1] as SignInProvider | undefined;
  if (provider && (req.method === "POST" || req.method === "DELETE")) {
    handleSignInMethod(deps, auth, principal, req, res, provider);
    return true;
  }
  if (pathname !== "/api/dashboard/account/delete" || req.method !== "POST") {
    return false;
  }
  await handleSelfAccountDelete(deps, auth, principal, req, res);
  return true;
}

/** POST answers with the provider address to open; DELETE removes an added sign-in. */
function handleSignInMethod(
  deps: AccountRouteDependencies,
  auth: AccountSessionControl,
  principal: RemotePrincipal | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  provider: SignInProvider,
): void {
  if (!principal) {
    jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
    return;
  }
  const current = listSignInMethods(deps.store.getUserById(principal.userId));
  if (req.method === "POST") {
    if (current.some((method) => method.provider === provider)) {
      jsonResponse(res, 409, { error: "This sign-in is already connected" }, addNoStore());
      return;
    }
    const url = auth.startSignInLink(req, res, principal, provider);
    jsonResponse(
      res,
      url ? 200 : 403,
      url ? { url } : { error: "Sign in again to continue", code: "recent_sign_in_required" },
      addNoStore(),
    );
    return;
  }
  const tokenHash = auth.sessionTokenHash(req);
  if (!tokenHash || !disconnectSignInMethod(deps, principal.userId, provider, tokenHash)) {
    jsonResponse(res, 409, { error: "This sign-in cannot be disconnected" }, addNoStore());
    return;
  }
  const remaining = listSignInMethods(deps.store.getUserById(principal.userId));
  jsonResponse(res, 200, { signInMethods: remaining }, addNoStore());
}

export async function handleSelfAccountDelete(
  deps: AccountRouteDependencies,
  auth: AccountSessionClearer,
  principal: RemotePrincipal | undefined,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!principal) {
    jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
    return;
  }
  const user = deps.store.getUserById(principal.userId);
  if (!user || user.provider === "demo") {
    jsonResponse(res, 404, { error: "Account not found" }, addNoStore());
    return;
  }
  const body = await readJson(req);
  const confirm = typeof body.confirm === "string" ? body.confirm : "";
  const label = hostedAccountConfirmLabel(user);
  if (confirm !== label) {
    jsonResponse(res, 400, { error: "Type the account name to confirm deletion" }, addNoStore());
    return;
  }
  for (const agentId of deps.store.admin.listAgentIds(user.id)) {
    deps.agentHandler.disconnectRevokedAgent(agentId);
  }
  if (!deps.store.admin.deleteUser(user.id)) {
    jsonResponse(res, 404, { error: "Account not found" }, addNoStore());
    return;
  }
  deps.audit({
    userId: user.id,
    eventType: "user_self_deleted",
    severity: "warn",
    metadata: {
      target_ref: hostedAccountReference(user.id),
      provider: user.provider,
    },
  });
  jsonResponse(
    res,
    200,
    { deleted: true },
    addNoStore({ "Set-Cookie": auth.clearSessionCookie() }),
  );
}
