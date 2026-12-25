import type { IncomingMessage } from "node:http";

const NAME = "ssh_mcp_oauth_tx";

/** Binds an OAuth transaction to the browser that started it. */
export function oauthTransactionCookie(publicBaseUrl: string, value: string, maxAge = 300): string {
  const secure = publicBaseUrl.startsWith("https://") ? "; Secure" : "";
  return `${NAME}=${value}; Path=/oauth; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function matchesOAuthTransaction(req: IncomingMessage, transactionId: string): boolean {
  return (req.headers.cookie ?? "")
    .split(";")
    .some((part) => part.trim() === `${NAME}=${transactionId}`);
}
