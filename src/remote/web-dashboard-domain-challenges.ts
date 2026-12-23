import type { ServerResponse } from "node:http";

const TOKEN = /^[A-Za-z0-9._-]{8,2048}$/u;

function challengeToken(value: string | undefined): string | undefined {
  const token = value?.trim();
  return token && TOKEN.test(token) ? token : undefined;
}

function sendChallenge(res: ServerResponse, contentType: string, body: string): void {
  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

/** Serve marketplace domain-verification challenges when the operator has set a token. */
export function serveDomainChallenge(
  method: string | undefined,
  pathname: string,
  res: ServerResponse,
): boolean {
  if (method !== "GET") return false;
  if (pathname === "/.well-known/openai-apps-challenge") {
    const challenge = challengeToken(process.env.SSH_MCP_OPENAI_DOMAIN_CHALLENGE);
    if (!challenge) return false;
    sendChallenge(res, "text/plain; charset=utf-8", challenge);
    return true;
  }
  if (pathname === "/.well-known/google-connected-apps") {
    const token = challengeToken(process.env.SSH_MCP_GOOGLE_CONNECTED_APPS_TOKEN);
    if (!token) return false;
    sendChallenge(
      res,
      "application/json; charset=utf-8",
      JSON.stringify({ verification_tokens: [token] }),
    );
    return true;
  }
  return false;
}
