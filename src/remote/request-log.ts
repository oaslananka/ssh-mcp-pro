import type { IncomingMessage, ServerResponse } from "node:http";
import { logger } from "../logging.js";

/** Paths whose traffic decides whether an AI client can sign in and call tools. */
function isObservedPath(pathname: string): boolean {
  return (
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    pathname === "/oauth" ||
    pathname.startsWith("/oauth/") ||
    pathname.startsWith("/.well-known/")
  );
}

function shorten(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined;
  return value.length > max ? value.slice(0, max) : value;
}

/**
 * Write one access line per OAuth, discovery and MCP request once it finishes.
 * It records the method, path without its query string, status, duration, whether
 * a bearer token was presented and the client user agent. Tokens, bodies and
 * query strings are never logged, so the line is safe to keep in container logs.
 */
export function observeRequest(req: IncomingMessage, res: ServerResponse, pathname: string): void {
  if (!isObservedPath(pathname)) return;
  const startedAt = Date.now();
  const authorization = req.headers.authorization;
  const userAgent = req.headers["user-agent"];
  res.once("close", () => {
    logger.info("remote request", {
      method: req.method,
      path: pathname,
      status: res.statusCode,
      ms: Date.now() - startedAt,
      auth: authorization === undefined ? "none" : "bearer",
      completed: res.writableFinished,
      ua: shorten(Array.isArray(userAgent) ? userAgent[0] : userAgent, 80),
    });
  });
}

/** A short, secret-free label for why a bearer token was rejected. */
export function describeTokenFailure(error: unknown): string {
  if (typeof error !== "object" || error === null) return "unknown";
  const record = error as { code?: unknown; claim?: unknown; message?: unknown };
  const code = typeof record.code === "string" ? record.code : undefined;
  const claim = typeof record.claim === "string" ? `:${record.claim}` : "";
  if (code !== undefined) return shorten(`${code}${claim}`, 60) ?? "unknown";
  const message = typeof record.message === "string" ? record.message : "";
  const label = shorten(message.replaceAll(/[^A-Za-z0-9 .,_-]/gu, ""), 60);
  return label === undefined || label === "" ? "unknown" : label;
}
