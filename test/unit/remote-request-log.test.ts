import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, test, vi } from "vitest";
import { logger } from "../../src/logging.js";
import { describeTokenFailure, observeRequest } from "../../src/remote/request-log.js";

function fakeExchange(headers: Record<string, string>, status: number) {
  const req = { method: "POST", headers } as unknown as IncomingMessage;
  const res = Object.assign(new EventEmitter(), {
    statusCode: status,
    writableFinished: true,
  }) as unknown as ServerResponse;
  return { req, res };
}

describe("remote request log", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("logs one line per observed request without the token or query string", () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const { req, res } = fakeExchange(
      { authorization: "Bearer secret-token-value", "user-agent": "OpenAI-Scanner/1.0" },
      401,
    );
    observeRequest(req, res, "/mcp");
    expect(info).not.toHaveBeenCalled();
    res.emit("close");
    expect(info).toHaveBeenCalledTimes(1);
    const [message, data] = info.mock.calls[0] ?? [];
    expect(message).toBe("remote request");
    expect(data).toMatchObject({
      method: "POST",
      path: "/mcp",
      status: 401,
      auth: "bearer",
      completed: true,
      ua: "OpenAI-Scanner/1.0",
    });
    expect(JSON.stringify(info.mock.calls)).not.toContain("secret-token-value");
  });

  test("records a missing bearer token and ignores unrelated paths", () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const observed = fakeExchange({}, 200);
    observeRequest(observed.req, observed.res, "/oauth/token");
    observed.res.emit("close");
    expect(info.mock.calls[0]?.[1]).toMatchObject({ auth: "none", path: "/oauth/token" });

    const ignored = fakeExchange({}, 200);
    observeRequest(ignored.req, ignored.res, "/api/agents");
    ignored.res.emit("close");
    observeRequest(ignored.req, ignored.res, "/readyz");
    ignored.res.emit("close");
    expect(info).toHaveBeenCalledTimes(1);
  });

  test("describes a token failure by code, claim or safe message only", () => {
    expect(describeTokenFailure({ code: "ERR_JWT_EXPIRED" })).toBe("ERR_JWT_EXPIRED");
    expect(describeTokenFailure({ code: "ERR_JWT_CLAIM_VALIDATION_FAILED", claim: "aud" })).toBe(
      "ERR_JWT_CLAIM_VALIDATION_FAILED:aud",
    );
    expect(describeTokenFailure(new Error("AI connection is not authorized"))).toBe(
      "AI connection is not authorized",
    );
    expect(describeTokenFailure(undefined)).toBe("unknown");
    expect(describeTokenFailure(new Error("Bearer eyJhbGciOi/secret=value"))).not.toContain("/");
  });
});
