import type { IncomingMessage } from "node:http";
import { hashSecret, randomToken } from "./crypto.js";
import type { RemoteStore } from "./store.js";
import type { RemoteConfig } from "./types.js";

const NAME = "ssh_mcp_web_session";
const LIFETIME_SECONDS = 86_400;

/** The cookie that holds a workspace session token. */
export function dashboardSessionCookie(
  publicBaseUrl: string,
  value: string,
  maxAge = LIFETIME_SECONDS,
): string {
  const secure = publicBaseUrl.startsWith("https://") ? "; Secure" : "";
  return `${NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function dashboardSessionToken(req: IncomingMessage): string | undefined {
  const cookies = (req.headers.cookie ?? "").split(";").map((part) => part.trim());
  const token = cookies.find((part) => part.startsWith(`${NAME}=`))?.slice(NAME.length + 1);
  return token && /^[A-Za-z0-9_-]{43}$/u.test(token) ? token : undefined;
}

/**
 * Sign this browser in to the workspace and return the cookie to set. Call it
 * only right after an identity provider confirmed the user in this browser.
 */
export function startDashboardSession(
  config: Pick<RemoteConfig, "publicBaseUrl">,
  store: Pick<RemoteStore, "createDashboardSession">,
  userId: string,
): string {
  const token = randomToken(32);
  const now = Date.now();
  store.createDashboardSession(
    hashSecret(token),
    userId,
    new Date(now + LIFETIME_SECONDS * 1000).toISOString(),
    new Date(now).toISOString(),
  );
  return dashboardSessionCookie(config.publicBaseUrl, token);
}
