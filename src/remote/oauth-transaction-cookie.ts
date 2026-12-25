import type { IncomingMessage } from "node:http";

const NAME = "ssh_mcp_oauth_tx";

/**
 * Outlives the sign-in (five minutes) plus the optional add-your-computer step
 * after it (fifteen). The server expires the transaction itself.
 */
const LIFETIME_SECONDS = 1200;

/** Binds a pending authorization to the browser that started it. */
export function transactionCookie(
  publicBaseUrl: string,
  value: string,
  maxAge = LIFETIME_SECONDS,
): string {
  const secure = publicBaseUrl.startsWith("https://") ? "; Secure" : "";
  return `${NAME}=${value}; Path=/oauth; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function matchesTransaction(req: IncomingMessage, transactionId: string): boolean {
  return (req.headers.cookie ?? "")
    .split(";")
    .some((part) => part.trim() === `${NAME}=${transactionId}`);
}
