import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/server";
import { describe, expect, vi, test } from "vitest";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import { OAuthClientValidator } from "../../src/remote/oauth-client-validator.js";
import { readOnlyConsentScope } from "../../src/remote/oauth-consent-scopes.js";
import {
  ensurePemKeyPair,
  generateEd25519PemKeyPair,
  issueAccessToken,
  loadJwtKeyPair,
  nowIso,
  randomToken,
  sha256Base64Url,
  signEnvelope,
  verifyEnvelope,
} from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { capabilitiesFromScopes, parseScopes } from "../../src/remote/scopes.js";
import type {
  ActionRecord,
  ActionRequestEnvelope,
  ActionResultEnvelope,
  RemotePrincipal,
  RemoteAgentRecord,
  RemoteConfig,
  RemoteCapability,
} from "../../src/remote/types.js";
import {
  AGENT_ENROLL_COMMAND,
  AGENT_RUN_COMMAND,
  LEGACY_AGENT_COMMAND_PATTERN,
} from "./helpers.js";

function testConfig(baseDir: string): RemoteConfig {
  const publicBaseUrl = "http://127.0.0.1:3000";
  return {
    enabled: true,
    publicBaseUrl,
    mcpResourceUrl: `${publicBaseUrl}/mcp`,
    databaseUrl: `file:${path.join(baseDir, "remote.db")}`,
    githubCallbackUrl: `${publicBaseUrl}/oauth/callback/github`,
    allowAllUsers: true,
    allowedGitHubLogins: [],
    allowedGitHubIds: [],
    accessTokenTtlSeconds: 900,
    authCodeTtlSeconds: 300,
    enrollmentTokenTtlSeconds: 600,
    controlPlaneSigningKeyPath: path.join(baseDir, "control-plane.json"),
    jwtSigningKeyPath: path.join(baseDir, "jwt.json"),
    agentWsPath: "/api/agents/connect",
    maxActionTimeoutSeconds: 120,
    maxOutputBytes: 200_000,
    maxOAuthClients: 100,
  };
}

interface CapturedResponse {
  statusCode?: number;
  headers?: Record<string, string>;
  body: string;
  writeHead(status: number, headers?: Record<string, string>): void;
  setHeader(name: string, value: string): void;
  once(): void;
  end(body?: string): void;
}

function captureResponse(): CapturedResponse {
  return {
    body: "",
    writeHead(status: number, headers: Record<string, string> = {}) {
      this.statusCode = status;
      // Node merges earlier setHeader() calls with writeHead() headers.
      this.headers = { ...this.headers, ...headers };
    },
    setHeader(name: string, value: string) {
      this.headers = { ...this.headers, [name]: value };
    },
    once() {
      // Request observers subscribe to close; this stub never emits it.
    },
    end(body = "") {
      this.body = body;
    },
  };
}

function request(
  method: string,
  url: string,
  body = "",
  headers: Record<string, string> = {},
): IncomingMessage {
  const stream = Readable.from(body ? [body] : []);
  return Object.assign(stream, { method, url, headers }) as IncomingMessage;
}

function jsonRequest(method: string, url: string, body: Record<string, unknown>): IncomingMessage {
  return request(method, url, JSON.stringify(body), { "content-type": "application/json" });
}

function responseBody(response: CapturedResponse): Record<string, unknown> {
  return JSON.parse(response.body) as Record<string, unknown>;
}

function principal(capabilities: RemoteCapability[]): RemotePrincipal {
  return {
    tokenId: "tok_test",
    userId: "github:1",
    githubId: "1",
    githubLogin: "tester",
    capabilities,
    scopes: [],
  };
}

function agentRecord(options: {
  id: string;
  alias: string;
  publicKey?: string | undefined;
  status?: RemoteAgentRecord["status"] | undefined;
}): RemoteAgentRecord {
  const policy = createAgentPolicy("read-only");
  const now = nowIso();
  return {
    id: options.id,
    userId: "github:1",
    alias: options.alias,
    status: options.status ?? "offline",
    publicKey: options.publicKey,
    profile: policy.profile,
    policy,
    policyVersion: policy.version,
    createdAt: now,
    updatedAt: now,
  };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

describe("remote control plane remote-agent contracts", () => {
  test("limits repeated public OAuth client registrations", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oauth-registration-"));
    // This test exercises rate limiting, not disk persistence. Avoid contending for
    // filesystem flushes when the Windows test suite runs in parallel.
    const cp = new RemoteControlPlane({ ...testConfig(dir), databaseUrl: ":memory:" });
    await cp.initialize();
    try {
      for (let index = 0; index < 20; index++) {
        const response = captureResponse();
        await cp.handleHttp(
          jsonRequest("POST", "/oauth/register", {
            redirect_uris: ["http://localhost/callback"],
          }),
          response as ServerResponse,
          "/oauth/register",
        );
        expect(response.statusCode).toBe(201);
      }
      await expect(
        cp.handleHttp(
          jsonRequest("POST", "/oauth/register", {
            redirect_uris: ["http://localhost/callback"],
          }),
          captureResponse() as ServerResponse,
          "/oauth/register",
        ),
      ).rejects.toMatchObject({ status: 429 });
    } finally {
      cp.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("REST scope checks reject unrelated capability", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "scope-regression-"));
    const cp = new RemoteControlPlane(testConfig(dir));
    await cp.initialize();
    try {
      const auth = cp as unknown as {
        authenticate(req: IncomingMessage): Promise<RemotePrincipal>;
      };
      vi.spyOn(auth, "authenticate").mockResolvedValue(principal(["hosts.read"]));
      for (const route of ["/api/audit", "/api/agents"]) {
        await expect(
          cp.handleHttp(request("GET", route), captureResponse() as ServerResponse, route),
        ).rejects.toMatchObject({ status: 403 });
      }
    } finally {
      cp.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serves OAuth metadata, dynamic client registration, authorization, token, and JWKS flows", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-control-plane-"));
    const savedTestId = process.env.SSHAUTOMATOR_TEST_GITHUB_ID;
    const savedTestLogin = process.env.SSHAUTOMATOR_TEST_GITHUB_LOGIN;
    process.env.SSHAUTOMATOR_TEST_GITHUB_ID = "1";
    process.env.SSHAUTOMATOR_TEST_GITHUB_LOGIN = "tester";
    const controlPlane = new RemoteControlPlane(testConfig(dir));
    await controlPlane.initialize();
    try {
      const metadata = captureResponse();
      expect(
        await controlPlane.handleHttp(
          request("GET", "/.well-known/oauth-authorization-server"),
          metadata as ServerResponse,
          "/.well-known/oauth-authorization-server",
        ),
      ).toBe(true);
      expect(responseBody(metadata)).toEqual(
        expect.objectContaining({
          issuer: "http://127.0.0.1:3000",
          token_endpoint: "http://127.0.0.1:3000/oauth/token",
          revocation_endpoint: "http://127.0.0.1:3000/oauth/revoke",
          grant_types_supported: ["authorization_code", "refresh_token"],
          authorization_response_iss_parameter_supported: true,
        }),
      );

      const protectedResource = captureResponse();
      await controlPlane.handleHttp(
        request("GET", "/.well-known/oauth-protected-resource"),
        protectedResource as ServerResponse,
        "/.well-known/oauth-protected-resource",
      );
      expect(responseBody(protectedResource)).toEqual(
        expect.objectContaining({
          resource: "http://127.0.0.1:3000/mcp",
          resource_name: "ssh-mcp-pro",
          bearer_methods_supported: ["header"],
        }),
      );

      const register = captureResponse();
      await controlPlane.handleHttp(
        jsonRequest("POST", "/oauth/register", {
          client_name: "Unit Client",
          redirect_uris: ["http://localhost/callback"],
        }),
        register as ServerResponse,
        "/oauth/register",
      );
      const registered = responseBody(register);
      const clientId = String(registered.client_id);
      expect(register.statusCode).toBe(201);
      expect(registered).toEqual(
        expect.objectContaining({
          client_name: "Unit Client",
          redirect_uris: ["http://localhost/callback"],
          token_endpoint_auth_method: "none",
        }),
      );

      const verifier = "v".repeat(64);
      const authorizeUrl = new URL("http://127.0.0.1:3000/oauth/authorize");
      authorizeUrl.searchParams.set("client_id", clientId);
      authorizeUrl.searchParams.set("redirect_uri", "http://localhost/callback");
      authorizeUrl.searchParams.set("response_type", "code");
      authorizeUrl.searchParams.set("code_challenge", sha256Base64Url(verifier));
      authorizeUrl.searchParams.set("code_challenge_method", "S256");
      authorizeUrl.searchParams.set("resource", "http://127.0.0.1:3000/mcp");
      for (const scope of ["browser:read", "browser:control"]) {
        expect(responseBody(metadata).scopes_supported).toContain(scope);
        expect(responseBody(protectedResource).scopes_supported).toContain(scope);
      }
      authorizeUrl.searchParams.set("scope", "hosts:read agents:read");
      authorizeUrl.searchParams.set("state", "round-trip-state");
      const authorize = captureResponse();
      await controlPlane.handleHttp(
        request("GET", `${authorizeUrl.pathname}${authorizeUrl.search}`),
        authorize as ServerResponse,
        "/oauth/authorize",
      );
      expect(authorize.statusCode).toBe(302);
      const redirectLocation = new URL(String(authorize.headers?.Location));
      const code = redirectLocation.searchParams.get("code") ?? "";
      expect(code).not.toBe("");
      expect(redirectLocation.searchParams.get("state")).toBe("round-trip-state");
      expect(redirectLocation.searchParams.get("iss")).toBe("http://127.0.0.1:3000");

      const tokenBody = new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        redirect_uri: "http://localhost/callback",
        code_verifier: verifier,
      });
      const token = captureResponse();
      await controlPlane.handleHttp(
        request("POST", "/oauth/token", tokenBody.toString(), {
          "content-type": "application/x-www-form-urlencoded",
        }),
        token as ServerResponse,
        "/oauth/token",
      );
      expect(token.statusCode).toBe(200);
      expect(responseBody(token)).toEqual(
        expect.objectContaining({
          token_type: "Bearer",
          expires_in: 900,
          scope: "hosts:read agents:read",
          access_token: expect.any(String),
        }),
      );

      const jwks = captureResponse();
      await controlPlane.handleHttp(
        request("GET", "/oauth/jwks.json"),
        jwks as ServerResponse,
        "/oauth/jwks.json",
      );
      expect(jwks.statusCode).toBe(200);
      expect(responseBody(jwks)).toEqual({ keys: [expect.objectContaining({ kty: "OKP" })] });
    } finally {
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
      if (savedTestId === undefined) {
        delete process.env.SSHAUTOMATOR_TEST_GITHUB_ID;
      } else {
        process.env.SSHAUTOMATOR_TEST_GITHUB_ID = savedTestId;
      }
      if (savedTestLogin === undefined) {
        delete process.env.SSHAUTOMATOR_TEST_GITHUB_LOGIN;
      } else {
        process.env.SSHAUTOMATOR_TEST_GITHUB_LOGIN = savedTestLogin;
      }
    }
  });

  test("advertises HSTS for HTTPS deployments, not HTTP-only development", async () => {
    for (const protocol of ["http", "https"] as const) {
      const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-mcp-hsts-"));
      const base = protocol + "://mcp.example.test";
      const controlPlane = new RemoteControlPlane({
        ...testConfig(dir),
        publicBaseUrl: base,
        mcpResourceUrl: base + "/mcp",
        githubCallbackUrl: base + "/oauth/callback/github",
      });
      await controlPlane.initialize();
      try {
        for (const endpoint of ["/readyz", "/.well-known/oauth-protected-resource", "/"]) {
          const response = captureResponse();
          expect(
            await controlPlane.handleHttp(
              request("GET", endpoint),
              response as ServerResponse,
              endpoint,
            ),
          ).toBe(true);
          expect(response.statusCode).toBe(200);
          const hsts = response.headers?.["Strict-Transport-Security"];
          if (protocol === "https") {
            expect(hsts).toBe("max-age=31536000");
          } else {
            expect(hsts).toBeUndefined();
          }
        }
      } finally {
        controlPlane.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("allows an explicit read-only consent instead of elevated requested scopes", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oauth-consent-choice-"));
    const config = {
      ...testConfig(dir),
      githubClientId: "fixture-client",
      githubClientSecret: "fixture-secret",
    };
    const plane = new RemoteControlPlane(config);
    await plane.initialize();
    try {
      const registered = captureResponse();
      await plane.handleHttp(
        jsonRequest("POST", "/oauth/register", {
          redirect_uris: ["https://chatgpt.com/oauth/callback"],
        }),
        registered as ServerResponse,
        "/oauth/register",
      );
      const clientId = String(responseBody(registered).client_id);
      const requested = "hosts:read agents:read status:read files:write shell:exec";
      expect(readOnlyConsentScope("hosts:read")).toBe("hosts:read");
      expect(readOnlyConsentScope("files:write")).toBeUndefined();
      expect(readOnlyConsentScope(requested)).toBe("hosts:read agents:read status:read");
      for (const [mode, expected] of [
        ["read_only", "hosts:read agents:read status:read"],
        ["omitted", "hosts:read agents:read status:read"],
        ["requested", requested],
      ] as const) {
        const params = new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: "https://chatgpt.com/oauth/callback",
          code_challenge: sha256Base64Url("test-verifier".repeat(6)),
          code_challenge_method: "S256",
          resource: config.mcpResourceUrl,
          scope: requested,
          state: randomToken(8),
        });
        const consent = captureResponse();
        await plane.handleHttp(
          request("GET", "/oauth/authorize?" + params),
          consent as ServerResponse,
          "/oauth/authorize",
        );
        expect(consent.body).toContain('name="grant_mode" value="read_only" checked');
        expect(consent.body).toContain('name="grant_mode" value="requested"');
        expect(consent.body.indexOf('<form method="post"')).toBeLessThan(
          consent.body.indexOf('name="grant_mode"'),
        );
        expect(consent.body.indexOf('name="grant_mode"')).toBeLessThan(
          consent.body.indexOf("Continue with GitHub"),
        );
        const transaction = /name="transaction" value="([^"]+)"/u.exec(consent.body)?.[1];
        expect(transaction).toBeTruthy();
        const cookie = String(consent.headers?.["Set-Cookie"]).split(";")[0];
        const approval = captureResponse();
        await plane.handleHttp(
          request(
            "POST",
            "/oauth/approve",
            new URLSearchParams({
              transaction: transaction!,
              provider: "github",
              ...(mode !== "omitted" ? { grant_mode: mode } : {}),
            }).toString(),
            {
              cookie,
              "content-type": "application/x-www-form-urlencoded",
            },
          ),
          approval as ServerResponse,
          "/oauth/approve",
        );
        expect(approval.statusCode).toBe(200);
        const grants = (
          plane as unknown as {
            authorizeTransactions: Map<string, { scope: string; approved?: boolean }>;
          }
        ).authorizeTransactions;
        expect(grants.get(transaction!)).toMatchObject({ scope: expected, approved: true });
        await expect(
          plane.handleHttp(
            request(
              "POST",
              "/oauth/approve",
              new URLSearchParams({
                transaction: transaction!,
                provider: "github",
                grant_mode: "requested",
              }).toString(),
              {
                cookie,
                "content-type": "application/x-www-form-urlencoded",
              },
            ),
            captureResponse() as ServerResponse,
            "/oauth/approve",
          ),
        ).rejects.toMatchObject({ code: "INVALID_TOKEN" });
      }
    } finally {
      plane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("allows configured Google and GitHub OAuth form redirects in Chromium CSP", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oauth-form-csp-"));
    const config = {
      ...testConfig(dir),
      githubClientId: "test-github-client",
      githubClientSecret: "test-github-secret",
      googleClientId: "test-google-client",
      googleClientSecret: "test-google-secret",
    };
    const controlPlane = new RemoteControlPlane(config);
    await controlPlane.initialize();
    try {
      const registration = captureResponse();
      await controlPlane.handleHttp(
        jsonRequest("POST", "/oauth/register", {
          client_name: "Gemini CSP regression",
          redirect_uris: ["https://oauth-redirect.googleusercontent.com/callback"],
        }),
        registration as ServerResponse,
        "/oauth/register",
      );
      expect(registration.statusCode).toBe(201);
      const clientId = String(responseBody(registration).client_id);

      for (const [provider, expectedOrigin] of [
        ["google", "https://accounts.google.com"],
        ["github", "https://github.com"],
      ] as const) {
        const params = new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: "https://oauth-redirect.googleusercontent.com/callback",
          code_challenge: sha256Base64Url("verifier".repeat(10)),
          code_challenge_method: "S256",
          resource: config.mcpResourceUrl,
          scope: "hosts:read",
          state: "csp-test",
        });
        const page = captureResponse();
        await controlPlane.handleHttp(
          request("GET", "/oauth/authorize?" + params),
          page as ServerResponse,
          "/oauth/authorize",
        );
        expect(page.statusCode).toBe(200);
        const csp = String(page.headers?.["Content-Security-Policy"]);
        expect(csp).toContain("form-action 'self' https://accounts.google.com https://github.com;");
        expect(csp).not.toContain("oauth-redirect.googleusercontent.com");
        expect(csp).toContain("default-src 'none'");
        expect(page.body).toContain('action="/oauth/approve"');

        const transaction = /name="transaction" value="([^"]+)"/u.exec(page.body)?.[1];
        expect(transaction).toBeTruthy();
        const cookie = String(page.headers?.["Set-Cookie"]).split(";")[0];
        const approval = captureResponse();
        await controlPlane.handleHttp(
          request(
            "POST",
            "/oauth/approve",
            new URLSearchParams({ transaction: transaction!, provider }).toString(),
            { cookie, "content-type": "application/x-www-form-urlencoded" },
          ),
          approval as ServerResponse,
          "/oauth/approve",
        );
        // A real Chrome form-action check follows redirects through the OAuth
        // provider all the way to the client's registered callback. Both
        // providers must end the form navigation in a separate safe document.
        expect(approval.statusCode).toBe(200);
        expect(approval.headers?.Location).toBeUndefined();
        expect(approval.headers?.["Content-Security-Policy"]).toContain("form-action 'none'");
        expect(approval.headers?.["Referrer-Policy"]).toBe("no-referrer");
        expect(approval.headers?.["Cache-Control"]).toBe("no-store");
        expect(approval.body).toContain('<meta http-equiv="refresh"');
        expect(approval.body).toContain(
          provider === "github"
            ? '<a href="https://github.com/login/oauth/authorize?'
            : '<a href="https://accounts.google.com/o/oauth2/v2/auth?',
        );
        expect(approval.body).toContain(expectedOrigin);
        expect(approval.body).not.toContain("oauth-redirect.googleusercontent.com");
      }
    } finally {
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects invalid OAuth requests and exchanges GitHub callbacks", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-control-plane-"));
    const originalFetch = globalThis.fetch;
    const config = {
      ...testConfig(dir),
      githubClientId: "github-client",
      githubClientSecret: "github-secret",
    };
    const controlPlane = new RemoteControlPlane(config);
    await controlPlane.initialize();
    try {
      const harness = controlPlane as unknown as {
        store: RemoteControlPlane["store"];
        oauth: {
          authorizeTransactions: Map<
            string,
            {
              clientId: string;
              redirectUri: string;
              codeChallenge: string;
              resource: string;
              scope: string;
              state: string;
              expiresAt: number;
            }
          >;
        };
      };
      const validator = new OAuthClientValidator(config, harness.store, () => {});
      harness.store.insertClient({
        id: "row_oauth",
        clientId: "cli_oauth",
        clientName: "OAuth Client",
        redirectUris: ["http://localhost/callback"],
        grantTypes: ["authorization_code"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: nowIso(),
      });

      expect(() =>
        validator.validateAuthorizeParams(
          "missing",
          "http://localhost/callback",
          "code",
          "challenge",
          "S256",
          config.mcpResourceUrl,
          "hosts:read",
        ),
      ).toThrow(expect.objectContaining({ code: "INVALID_CLIENT" }));
      expect(() =>
        validator.validateAuthorizeParams(
          "cli_cached_chatgpt",
          "https://chatgpt.com/connector/oauth/callback",
          "code",
          "challenge",
          "S256",
          config.mcpResourceUrl,
          "hosts:read",
        ),
      ).not.toThrow();
      expect(harness.store.getClient("cli_cached_chatgpt")).toMatchObject({
        clientId: "cli_cached_chatgpt",
        redirectUris: ["https://chatgpt.com/connector/oauth/callback"],
      });
      for (const clientId of ["cli_", "cli_x!", "cli_\u00e9", "cli_x\n", "cli_x y"]) {
        expect(() =>
          validator.validateAuthorizeParams(
            clientId,
            "https://chatgpt.com/connector/oauth/callback",
            "code",
            "challenge",
            "S256",
            config.mcpResourceUrl,
            "hosts:read",
          ),
        ).toThrow(expect.objectContaining({ code: "INVALID_CLIENT" }));
        expect(harness.store.getClient(clientId)).toBeUndefined();
      }
      // existing ChatGPT client presenting a new redirect_uri should be accepted and stored
      expect(() =>
        validator.validateAuthorizeParams(
          "cli_cached_chatgpt",
          "https://chatgpt.com/connectors/oauth/callback",
          "code",
          "challenge",
          "S256",
          config.mcpResourceUrl,
          "hosts:read",
        ),
      ).not.toThrow();
      expect(harness.store.getClient("cli_cached_chatgpt")).toMatchObject({
        clientId: "cli_cached_chatgpt",
        redirectUris: [
          "https://chatgpt.com/connector/oauth/callback",
          "https://chatgpt.com/connectors/oauth/callback",
        ],
      });
      // existing ChatGPT client with a non-chatgpt redirect_uri must not be accepted
      expect(() =>
        validator.validateAuthorizeParams(
          "cli_cached_chatgpt",
          "https://evil.example/callback",
          "code",
          "challenge",
          "S256",
          config.mcpResourceUrl,
          "hosts:read",
        ),
      ).toThrow(expect.objectContaining({ code: "INVALID_REDIRECT_URI" }));
      expect(() =>
        validator.validateAuthorizeParams(
          "cli_cached_evil",
          "https://evil.example/callback",
          "code",
          "challenge",
          "S256",
          config.mcpResourceUrl,
          "hosts:read",
        ),
      ).toThrow(expect.objectContaining({ code: "INVALID_CLIENT" }));
      expect(() =>
        validator.validateAuthorizeParams(
          "cli_oauth",
          "https://evil.example/callback",
          "code",
          "challenge",
          "S256",
          config.mcpResourceUrl,
          "hosts:read",
        ),
      ).toThrow(expect.objectContaining({ code: "INVALID_REDIRECT_URI" }));
      expect(() =>
        validator.validateAuthorizeParams(
          "cli_oauth",
          "http://localhost/callback",
          "token",
          "challenge",
          "S256",
          config.mcpResourceUrl,
          "hosts:read",
        ),
      ).toThrow(expect.objectContaining({ code: "INVALID_CLIENT" }));
      expect(() =>
        validator.validateAuthorizeParams(
          "cli_oauth",
          "http://localhost/callback",
          "code",
          "",
          "plain",
          config.mcpResourceUrl,
          "hosts:read",
        ),
      ).toThrow(expect.objectContaining({ code: "PKCE_VALIDATION_FAILED" }));
      expect(() =>
        validator.validateAuthorizeParams(
          "cli_oauth",
          "http://localhost/callback",
          "code",
          "challenge",
          "S256",
          "https://other.example/mcp",
          "hosts:read",
        ),
      ).toThrow(expect.objectContaining({ code: "INVALID_TOKEN" }));
      expect(() =>
        validator.validateAuthorizeParams(
          "cli_oauth",
          "http://localhost/callback",
          "code",
          "challenge",
          "S256",
          config.mcpResourceUrl,
          "unknown:scope",
        ),
      ).toThrow(expect.objectContaining({ code: "INVALID_SCOPE" }));

      const invalidRegister = captureResponse();
      await expect(
        controlPlane.handleHttp(
          jsonRequest("POST", "/oauth/register", { redirect_uris: ["http://evil.example/cb"] }),
          invalidRegister as ServerResponse,
          "/oauth/register",
        ),
      ).rejects.toMatchObject({ code: "INVALID_REDIRECT_URI" });

      const limited = new RemoteControlPlane({
        ...config,
        databaseUrl: ":memory:",
        maxOAuthClients: 0,
      });
      await limited.initialize();
      try {
        await expect(
          limited.handleHttp(
            jsonRequest("POST", "/oauth/register", {
              redirect_uris: ["http://localhost/callback"],
            }),
            captureResponse() as ServerResponse,
            "/oauth/register",
          ),
        ).rejects.toMatchObject({ code: "FORBIDDEN", status: 429 });
      } finally {
        limited.close();
      }

      const verifier = "g".repeat(64);
      const authorizeUrl = new URL("http://127.0.0.1:3000/oauth/authorize");
      authorizeUrl.searchParams.set("client_id", "cli_oauth");
      authorizeUrl.searchParams.set("redirect_uri", "http://localhost/callback");
      authorizeUrl.searchParams.set("response_type", "code");
      authorizeUrl.searchParams.set("code_challenge", sha256Base64Url(verifier));
      authorizeUrl.searchParams.set("code_challenge_method", "S256");
      authorizeUrl.searchParams.set("state", "state-to-github");
      const githubRedirect = captureResponse();
      await controlPlane.handleHttp(
        request("GET", `${authorizeUrl.pathname}${authorizeUrl.search}`),
        githubRedirect as ServerResponse,
        "/oauth/authorize",
      );
      expect(githubRedirect.statusCode).toBe(200);
      expect(githubRedirect.body).toContain("Continue with GitHub");
      const githubOnlyCsp = String(githubRedirect.headers?.["Content-Security-Policy"]);
      expect(githubOnlyCsp).toContain("form-action 'self' https://github.com;");
      expect(githubOnlyCsp).not.toContain("https://accounts.google.com");
      const cookie = String(githubRedirect.headers?.["Set-Cookie"]).split(";")[0] ?? "";
      const transaction =
        /name="transaction" value="([^"]+)"/u.exec(githubRedirect.body)?.[1] ?? "";
      await expect(
        controlPlane.handleHttp(
          request("POST", "/oauth/approve", `transaction=${encodeURIComponent(transaction)}`, {
            "content-type": "application/x-www-form-urlencoded",
          }),
          captureResponse() as ServerResponse,
          "/oauth/approve",
        ),
      ).rejects.toMatchObject({ status: 403 });
      const approval = captureResponse();
      await controlPlane.handleHttp(
        request("POST", "/oauth/approve", `transaction=${encodeURIComponent(transaction)}`, {
          cookie,
          "content-type": "application/x-www-form-urlencoded",
        }),
        approval as ServerResponse,
        "/oauth/approve",
      );
      expect(approval.statusCode).toBe(200);
      expect(approval.headers?.Location).toBeUndefined();
      expect(approval.body).toContain("https://github.com/login/oauth/authorize");
      expect(approval.body).toContain('http-equiv="refresh"');
      expect(approval.headers?.["Content-Security-Policy"]).toContain("form-action 'none'");

      await expect(
        controlPlane.handleHttp(
          request("GET", "/oauth/callback/github?code=missing&state=missing"),
          captureResponse() as ServerResponse,
          "/oauth/callback/github",
        ),
      ).rejects.toMatchObject({ code: "INVALID_TOKEN" });

      harness.oauth.authorizeTransactions.set("tx-fail", {
        clientId: "cli_oauth",
        redirectUri: "http://localhost/callback",
        codeChallenge: sha256Base64Url(verifier),
        resource: config.mcpResourceUrl,
        scope: "hosts:read",
        state: "app-state",
        approved: true,
        expiresAt: Date.now() + 30_000,
      });
      globalThis.fetch = vi.fn(async () => {
        return new Response(JSON.stringify({ error: "bad_verification_code" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      await expect(
        controlPlane.handleHttp(
          request("GET", "/oauth/callback/github?code=bad&state=tx-fail", "", {
            cookie: "ssh_mcp_oauth_tx=tx-fail",
          }),
          captureResponse() as ServerResponse,
          "/oauth/callback/github",
        ),
      ).rejects.toMatchObject({ code: "INVALID_TOKEN", status: 502 });

      // An account that already has a computer returns straight to the client.
      const now = nowIso();
      harness.store.upsertUser({ internalId: "github:1", id: "1", login: "tester", now });
      harness.store.insertAgent(agentRecord({ id: "agt_existing", alias: "existing" }));
      harness.oauth.authorizeTransactions.set("tx-ok", {
        clientId: "cli_oauth",
        redirectUri: "http://localhost/callback",
        codeChallenge: sha256Base64Url(verifier),
        resource: config.mcpResourceUrl,
        scope: "hosts:read",
        state: "app-state",
        approved: true,
        expiresAt: Date.now() + 30_000,
      });
      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ access_token: "gho_unit_test" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ id: 1, login: "tester" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ) as unknown as typeof fetch;
      const callback = captureResponse();
      await controlPlane.handleHttp(
        request("GET", "/oauth/callback/github?code=ok&state=tx-ok", "", {
          cookie: "ssh_mcp_oauth_tx=tx-ok",
        }),
        callback as ServerResponse,
        "/oauth/callback/github",
      );
      // The final provider callback must not 302-chain directly to localhost
      // (Chrome otherwise blocks the full form submission on form-action).
      expect(callback.statusCode).toBe(200);
      expect(callback.headers?.Location).toBeUndefined();
      expect(callback.headers?.["Cache-Control"]).toBe("no-store");
      expect(callback.headers?.["Referrer-Policy"]).toBe("no-referrer");
      expect(callback.headers?.["Content-Security-Policy"]).toContain("form-action 'none'");
      expect(callback.body).toContain('<meta http-equiv="refresh"');
      const nextHref = /<a href="([^"]+)"/u.exec(callback.body)?.[1]?.replaceAll("&amp;", "&");
      expect(nextHref).toBeTruthy();
      const clientCallback = new URL(nextHref!);
      expect(clientCallback.origin).toBe("http://localhost");
      expect(clientCallback.searchParams.get("state")).toBe("app-state");
      expect(clientCallback.searchParams.get("code")).toBeTruthy();
      expect(clientCallback.searchParams.get("iss")).toBe(config.publicBaseUrl);
    } finally {
      globalThis.fetch = originalFetch;
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("covers unauthenticated MCP and API routing error branches", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-control-plane-"));
    const controlPlane = new RemoteControlPlane(testConfig(dir));
    await controlPlane.initialize();
    try {
      const harness = controlPlane as unknown as {
        handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void>;
        agentHandler: {
          handleAgentMessage(connection: unknown, message: string): Promise<void>;
        };
        handleAgentEnroll(req: IncomingMessage, res: ServerResponse): Promise<void>;
      };
      const ready = captureResponse();
      await controlPlane.handleHttp(request("GET", "/readyz"), ready as ServerResponse, "/readyz");
      expect(responseBody(ready)).toEqual(
        expect.objectContaining({ ok: true, control_plane: true, agents_online: 0 }),
      );
      expect(
        await controlPlane.handleHttp(
          request("GET", "/missing"),
          captureResponse() as ServerResponse,
          "/missing",
        ),
      ).toBe(false);
      expect(
        controlPlane.handleUpgrade(
          request("GET", "/wrong"),
          { destroy: vi.fn() } as never,
          Buffer.alloc(0),
          "/wrong",
        ),
      ).toBe(false);

      const options = captureResponse();
      await harness.handleMcp(request("OPTIONS", "/mcp"), options as ServerResponse);
      expect(options.statusCode).toBe(204);

      const wrongMethod = captureResponse();
      await harness.handleMcp(request("GET", "/mcp"), wrongMethod as ServerResponse);
      expect(wrongMethod.statusCode).toBe(401);

      const badAuth = captureResponse();
      await harness.handleMcp(
        jsonRequest("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize" }),
        badAuth as ServerResponse,
      );
      expect(badAuth.statusCode).toBe(401);

      const connection = { sendJson: vi.fn(), close: vi.fn() };
      await harness.agentHandler.handleAgentMessage(connection, "null");
      await harness.agentHandler.handleAgentMessage(
        connection,
        JSON.stringify({ type: "unknown" }),
      );
      expect(connection.sendJson).toHaveBeenCalledWith(
        expect.objectContaining({ code: "INTERNAL_ERROR" }),
      );
      expect(connection.close).toHaveBeenCalledTimes(2);

      await expect(
        harness.handleAgentEnroll(
          jsonRequest("POST", "/api/agents/enroll", {}),
          captureResponse() as ServerResponse,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        harness.handleAgentEnroll(
          jsonRequest("POST", "/api/agents/enroll", {
            token: "token",
            public_key: "not-a-public-key",
            host: { hostname: "h", os: "Linux", arch: "x64", platform: "linux" },
          }),
          captureResponse() as ServerResponse,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serves authenticated MCP tool calls and API listing routes", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-control-plane-"));
    const config = testConfig(dir);
    const controlPlane = new RemoteControlPlane(config);
    await controlPlane.initialize();
    try {
      const harness = controlPlane as unknown as {
        handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void>;
        handleApi(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void>;
        store: RemoteControlPlane["store"];
        oauth: {
          upsertGitHubUser(user: { id: string; login: string }): {
            id: string;
            githubId: string;
            githubLogin: string;
          };
        };
      };
      harness.oauth.upsertGitHubUser({ id: "1", login: "tester" });
      const jwtKeyPair = await loadJwtKeyPair(config.jwtSigningKeyPath);
      const token = await issueAccessToken(
        config,
        jwtKeyPair,
        { id: "github:1", githubId: "1", githubLogin: "tester" },
        ["hosts:read", "agents:read", "status:read"],
      );
      const authHeaders = { authorization: `Bearer ${token.token}` };

      const initialize = captureResponse();
      await harness.handleMcp(
        jsonRequest("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize" }),
        initialize as ServerResponse,
      );
      expect(initialize.statusCode).toBe(401);

      const authedInitialize = captureResponse();
      await harness.handleMcp(
        request(
          "POST",
          "/mcp",
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: LATEST_PROTOCOL_VERSION,
              capabilities: {},
              clientInfo: { name: "unit-test", version: "0.0.0" },
            },
          }),
          {
            ...authHeaders,
            "content-type": "application/json",
          },
        ),
        authedInitialize as ServerResponse,
      );
      const icons = [
        {
          src: new URL("/brand/icon-512.png", config.publicBaseUrl).href,
          mimeType: "image/png",
          sizes: ["512x512"],
        },
      ];
      expect(responseBody(authedInitialize)).toEqual(
        expect.objectContaining({
          result: expect.objectContaining({
            protocolVersion: LATEST_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: expect.objectContaining({
              name: "ssh-mcp-pro",
              title: "SSH MCP Pro",
              icons,
            }),
          }),
        }),
      );

      const appInitialize = captureResponse();
      await harness.handleMcp(
        request(
          "POST",
          "/mcp",
          JSON.stringify({
            jsonrpc: "2.0",
            id: 12,
            method: "initialize",
            params: {
              protocolVersion: LATEST_PROTOCOL_VERSION,
              capabilities: { extensions: { "io.modelcontextprotocol/ui": {} } },
              clientInfo: { name: "ui-capable-test", version: "0.0.0" },
            },
          }),
          {
            ...authHeaders,
            "content-type": "application/json",
          },
        ),
        appInitialize as ServerResponse,
      );
      expect(responseBody(appInitialize)).toEqual(
        expect.objectContaining({
          result: expect.objectContaining({
            capabilities: {
              tools: {},
              resources: {},
              extensions: { "io.modelcontextprotocol/ui": {} },
            },
          }),
        }),
      );

      const legacyInitialize = captureResponse();
      await harness.handleMcp(
        request(
          "POST",
          "/mcp",
          JSON.stringify({
            jsonrpc: "2.0",
            id: 11,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "legacy-unit-test", version: "0.0.0" },
            },
          }),
          {
            ...authHeaders,
            "content-type": "application/json",
          },
        ),
        legacyInitialize as ServerResponse,
      );
      expect(responseBody(legacyInitialize)).toEqual(
        expect.objectContaining({
          result: expect.objectContaining({
            protocolVersion: "2025-06-18",
            serverInfo: expect.objectContaining({
              name: "ssh-mcp-pro",
              title: "SSH MCP Pro",
              icons,
            }),
          }),
        }),
      );

      const toolsList = captureResponse();
      await harness.handleMcp(
        request("POST", "/mcp", JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }), {
          ...authHeaders,
          "content-type": "application/json",
        }),
        toolsList as ServerResponse,
      );
      expect(responseBody(toolsList)).toEqual(
        expect.objectContaining({
          result: expect.objectContaining({
            tools: expect.arrayContaining([expect.objectContaining({ name: "list_hosts", icons })]),
          }),
        }),
      );

      const unknownTool = captureResponse();
      await harness.handleMcp(
        request(
          "POST",
          "/mcp",
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "missing_tool", arguments: {} },
          }),
          { ...authHeaders, "content-type": "application/json" },
        ),
        unknownTool as ServerResponse,
      );
      expect(responseBody(unknownTool)).toEqual(
        expect.objectContaining({
          error: expect.objectContaining({ message: "Unknown tool" }),
        }),
      );

      const malformedCall = captureResponse();
      await harness.handleMcp(
        request(
          "POST",
          "/mcp",
          JSON.stringify({
            jsonrpc: "2.0",
            id: 33,
            method: "tools/call",
            params: "not-an-object",
          }),
          { ...authHeaders, "content-type": "application/json" },
        ),
        malformedCall as ServerResponse,
      );
      expect(responseBody(malformedCall)).toEqual(
        expect.objectContaining({
          error: expect.objectContaining({ message: "Unknown tool" }),
        }),
      );

      const listHosts = captureResponse();
      await harness.handleMcp(
        request(
          "POST",
          "/mcp",
          JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "list_hosts", arguments: {} },
          }),
          { ...authHeaders, "content-type": "application/json" },
        ),
        listHosts as ServerResponse,
      );
      expect(responseBody(listHosts)).toEqual(
        expect.objectContaining({
          result: expect.objectContaining({
            structuredContent: expect.objectContaining({
              hosts: [],
              setup: expect.objectContaining({ state: "no_devices" }),
            }),
          }),
        }),
      );

      const missingMethod = captureResponse();
      await harness.handleMcp(
        request(
          "POST",
          "/mcp",
          JSON.stringify({ jsonrpc: "2.0", id: 5, method: "missing/method" }),
          { ...authHeaders, "content-type": "application/json" },
        ),
        missingMethod as ServerResponse,
      );
      expect(responseBody(missingMethod)).toEqual(
        expect.objectContaining({
          error: expect.objectContaining({ message: "Method not found" }),
        }),
      );

      const agents = captureResponse();
      await harness.handleApi(
        request("GET", "/api/agents", "", authHeaders),
        agents as ServerResponse,
        "/api/agents",
      );
      expect(responseBody(agents)).toEqual({ agents: [] });

      const apiAgent = agentRecord({ id: "agt_api_routes", alias: "api-route" });
      harness.store.insertAgent(apiAgent);

      const agentDetails = captureResponse();
      await harness.handleApi(
        request("GET", "/api/agents/agt_api_routes", "", authHeaders),
        agentDetails as ServerResponse,
        "/api/agents/agt_api_routes",
      );
      expect(responseBody(agentDetails)).toMatchObject({
        agent: { id: apiAgent.id, alias: apiAgent.alias, status: "offline" },
      });

      await expect(
        harness.handleApi(
          request("GET", "/api/agents/nonexistent", "", authHeaders),
          captureResponse() as ServerResponse,
          "/api/agents/nonexistent",
        ),
      ).rejects.toMatchObject({ status: 404, code: "AGENT_NOT_FOUND" });

      const patchBody = JSON.stringify({ policy: { profile: "read-only" } });
      await expect(
        harness.handleApi(
          request("PATCH", "/api/agents/agt_api_routes/policy", patchBody, {
            ...authHeaders,
            "content-type": "application/json",
          }),
          captureResponse() as ServerResponse,
          "/api/agents/agt_api_routes/policy",
        ),
      ).rejects.toMatchObject({ status: 403, code: "INVALID_SCOPE" });

      const adminToken = await issueAccessToken(
        config,
        jwtKeyPair,
        { id: "github:1", githubId: "1", githubLogin: "tester" },
        ["agents:read", "agents:admin"],
      );
      const adminHeaders = {
        authorization: `Bearer ${adminToken.token}`,
        "content-type": "application/json",
      };
      const updatedPolicy = captureResponse();
      await harness.handleApi(
        request("PATCH", "/api/agents/agt_api_routes/policy", patchBody, adminHeaders),
        updatedPolicy as ServerResponse,
        "/api/agents/agt_api_routes/policy",
      );
      expect(responseBody(updatedPolicy)).toMatchObject({
        agent: { id: apiAgent.id },
      });
      expect(harness.store.getAgent(apiAgent.id)?.policyVersion).toBe(2);

      const revokedAgent = captureResponse();
      await harness.handleApi(
        request("POST", "/api/agents/agt_api_routes/revoke", "", adminHeaders),
        revokedAgent as ServerResponse,
        "/api/agents/agt_api_routes/revoke",
      );
      expect(responseBody(revokedAgent)).toMatchObject({
        agent: { id: apiAgent.id, status: "revoked" },
      });

      const unsupportedRoute = captureResponse();
      await harness.handleApi(
        request("GET", "/api/agents/agt_api_routes/revoke", "", adminHeaders),
        unsupportedRoute as ServerResponse,
        "/api/agents/agt_api_routes/revoke",
      );
      expect(unsupportedRoute.statusCode).toBe(404);

      const audit = captureResponse();
      await expect(
        harness.handleApi(
          request("GET", "/api/audit?limit=1", "", authHeaders),
          audit as ServerResponse,
          "/api/audit",
        ),
      ).rejects.toMatchObject({ status: 403, code: "INVALID_SCOPE" });

      const notFound = captureResponse();
      await harness.handleApi(
        request("GET", "/api/unknown", "", authHeaders),
        notFound as ServerResponse,
        "/api/unknown",
      );
      expect(notFound.statusCode).toBe(404);
    } finally {
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("covers allowlist user matching and control-plane helper failures", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-control-plane-"));
    const config = {
      ...testConfig(dir),
      allowAllUsers: false,
      allowedGitHubIds: ["42"],
      allowedGitHubLogins: ["allowed-login"],
    };
    const controlPlane = new RemoteControlPlane(config);
    await controlPlane.initialize();
    try {
      const harness = controlPlane as unknown as {
        oauth: {
          upsertGitHubUser(user: { id: string; login: string }): {
            id: string;
            githubId: string;
            githubLogin: string;
          };
          userFromId(userId: string): { id: string; githubId: string; githubLogin: string };
        };
        requireJwtKeyPair(): unknown;
      };

      expect(harness.oauth.upsertGitHubUser({ id: "42", login: "by-id" })).toEqual(
        expect.objectContaining({ githubId: "42" }),
      );
      expect(harness.oauth.upsertGitHubUser({ id: "77", login: "allowed-login" })).toEqual(
        expect.objectContaining({ githubLogin: "allowed-login" }),
      );
      expect(() => harness.oauth.upsertGitHubUser({ id: "88", login: "blocked" })).toThrow(
        expect.objectContaining({ code: "FORBIDDEN" }),
      );
      expect(() => harness.oauth.userFromId("local:1")).toThrow(
        expect.objectContaining({ code: "UNAUTHORIZED" }),
      );
      expect(() => harness.oauth.userFromId("github:missing")).toThrow(
        expect.objectContaining({ code: "UNAUTHORIZED" }),
      );

      const uninitialized = new RemoteControlPlane({ ...config, databaseUrl: ":memory:" });
      try {
        const uninitializedHarness = uninitialized as unknown as {
          requireJwtKeyPair(): unknown;
        };
        expect(() => uninitializedHarness.requireJwtKeyPair()).toThrow(
          "Remote control plane was not initialized",
        );
      } finally {
        uninitialized.close();
      }
    } finally {
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resends the current signed policy before ready on an authenticated reconnect", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-policy-reconnect-"));
    const config = { ...testConfig(dir), databaseUrl: ":memory:" };
    const controlPlane = new RemoteControlPlane(config);
    try {
      const keys = generateEd25519PemKeyPair();
      const policy = { ...createAgentPolicy("read-only"), version: 3 };
      const agent = {
        ...agentRecord({
          id: "agt_policy_reconnect",
          alias: "policy-reconnect",
          publicKey: keys.publicKeyPem,
          status: "offline",
        }),
        profile: policy.profile,
        policy,
        policyVersion: policy.version,
      };
      controlPlane.store.insertAgent(agent);
      const handler = controlPlane.agentHandler as unknown as {
        handleAgentHello(connection: unknown, hello: unknown): Promise<void>;
      };
      const connection = { sendJson: vi.fn(), close: vi.fn(), onClose: vi.fn() };
      const hello = {
        type: "agent.hello",
        agent_id: agent.id,
        timestamp: nowIso(),
        nonce: "nonce-policy-reconnect-000",
        capabilities: ["system.read", "files.write"],
        agent_version: "1.17.1",
        host: { hostname: "fixture", os: "Linux", arch: "x64", platform: "linux" },
        signature: "",
      };
      hello.signature = signEnvelope(hello, keys.privateKeyPem);
      await handler.handleAgentHello(connection, hello);
      const messages = connection.sendJson.mock.calls.map(
        ([message]) => message as Record<string, unknown>,
      );
      expect(messages).toEqual([
        expect.objectContaining({
          type: "policy.update",
          agent_id: agent.id,
          policy_version: 3,
          policy,
        }),
        expect.objectContaining({ type: "agent.ready", agent_id: agent.id }),
      ]);
      expect(
        verifyEnvelope(
          messages[0]!,
          ensurePemKeyPair(config.controlPlaneSigningKeyPath).publicKeyPem,
        ),
      ).toBe(true);
      const proof = messages[1]!.ready_proof as Record<string, unknown>;
      expect(proof).toMatchObject({
        type: "agent.ready.proof",
        agent_id: agent.id,
        hello_nonce: hello.nonce,
        agent_version: hello.agent_version,
      });
      expect(
        verifyEnvelope(proof, ensurePemKeyPair(config.controlPlaneSigningKeyPath).publicKeyPem),
      ).toBe(true);
    } finally {
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles agent hello lifecycle, remote tool management, and dispatched action results", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-control-plane-"));
    const controlPlane = new RemoteControlPlane(testConfig(dir));
    await controlPlane.initialize();
    try {
      const agentKeys = generateEd25519PemKeyPair();
      const agent = agentRecord({
        id: "agt_lifecycle",
        alias: "lifecycle",
        publicKey: agentKeys.publicKeyPem,
      });
      const adminPrincipal = principal([
        "hosts.read",
        "agents.read",
        "agents.admin",
        "agent.admin",
        "audit.read",
        "system.read",
      ]);
      const closeHandlers: Array<() => void> = [];
      const connection = {
        sendJson: vi.fn(),
        close: vi.fn(),
        onClose: vi.fn((handler: () => void) => closeHandlers.push(handler)),
      };
      const harness = controlPlane as unknown as {
        store: RemoteControlPlane["store"];
        agentConnections: Map<
          string,
          { agent: RemoteAgentRecord; connection: unknown; seenNonces: Map<string, number> }
        >;
        agentHandler: {
          handleAgentHello(connection: unknown, hello: unknown): Promise<void>;
          handleActionResult(connection: unknown, result: ActionResultEnvelope): Promise<void>;
        };
        callRemoteTool(
          principal: RemotePrincipal,
          tool: string,
          args: Record<string, unknown>,
        ): Promise<Record<string, unknown>>;
      };
      harness.store.insertAgent(agent);

      const hello = {
        type: "agent.hello",
        agent_id: agent.id,
        timestamp: nowIso(),
        nonce: "nonce-agent-hello-live",
        capabilities: ["system.read"],
        agent_version: "1.0.0",
        host: { hostname: "prod", os: "Linux", arch: "x64", platform: "linux" },
        signature: "",
      };
      hello.signature = signEnvelope(hello, agentKeys.privateKeyPem);

      await harness.agentHandler.handleAgentHello(connection, hello);

      expect(harness.store.getAgent(agent.id)).toEqual(
        expect.objectContaining({
          status: "online",
          hostMetadata: expect.objectContaining({ hostname: "prod" }),
        }),
      );
      expect(connection.sendJson).toHaveBeenCalledWith(
        expect.objectContaining({ type: "agent.ready", agent_id: agent.id }),
      );
      const connectedAudit = harness.store
        .listAudit(agent.userId, agent.id, 20)
        .find((event) => event.eventType === "agent_connected");
      expect(connectedAudit).toEqual(expect.objectContaining({ metadata: {} }));
      expect(JSON.stringify(connectedAudit)).not.toContain("1.0.0");
      expect(JSON.stringify(connectedAudit)).not.toContain("prod");

      expect(await harness.callRemoteTool(adminPrincipal, "list_hosts", {})).toEqual({
        hosts: [
          expect.objectContaining({
            id: agent.id,
            alias: agent.alias,
            status: "online",
          }),
        ],
      });
      expect(await harness.callRemoteTool(adminPrincipal, "list_agents", {})).toEqual({
        agents: [expect.objectContaining({ id: agent.id, alias: agent.alias })],
      });
      expect(
        await harness.callRemoteTool(adminPrincipal, "get_agent_install_command", {
          agent_id_or_alias: agent.alias,
        }),
      ).toEqual(
        expect.objectContaining({
          agent_id: agent.id,
          token_recoverable: false,
          commands: expect.objectContaining({ run: AGENT_RUN_COMMAND }),
        }),
      );

      const updated = await harness.callRemoteTool(adminPrincipal, "update_agent_policy", {
        agent_id_or_alias: agent.alias,
        policy: {
          profile: "operations",
          maxActionTimeoutSeconds: 999,
          maxOutputBytes: 999_999,
        },
      });
      expect(updated.agent).toEqual(
        expect.objectContaining({
          id: agent.id,
          profile: "operations",
          policy_version: 2,
        }),
      );
      expect(connection.sendJson).toHaveBeenCalledWith(
        expect.objectContaining({ type: "policy.update", agent_id: agent.id, policy_version: 2 }),
      );

      const actionPromise = harness.callRemoteTool(adminPrincipal, "get_system_status", {
        agent_id_or_alias: agent.alias,
        timeout_seconds: 1,
      });
      await waitUntil(() =>
        connection.sendJson.mock.calls.some(
          ([message]) =>
            (message as { type?: string; action_id?: string }).type === "action.request",
        ),
      );
      const actionRequest = connection.sendJson.mock.calls
        .map(([message]) => message as ActionRequestEnvelope)
        .find((message) => message.type === "action.request");
      expect(actionRequest).toEqual(
        expect.objectContaining({
          agent_id: agent.id,
          tool: "get_system_status",
          capability: "system.read",
        }),
      );
      const result: ActionResultEnvelope = {
        type: "action.result",
        action_id: actionRequest?.action_id ?? "",
        agent_id: agent.id,
        nonce: "nonce-action-result-ok",
        status: "ok",
        exit_code: 0,
        stdout: "ok",
        stderr: "",
        started_at: nowIso(),
        finished_at: nowIso(),
        truncated: false,
        signature: "",
      };
      result.signature = signEnvelope(
        result as unknown as Record<string, unknown>,
        agentKeys.privateKeyPem,
      );
      await harness.agentHandler.handleActionResult(connection, result);
      const verified = await actionPromise;
      for (const key of ["action_id", "agent_id", "nonce", "signature"])
        expect(verified.action).not.toHaveProperty(key);
      await expect(actionPromise).resolves.toEqual({
        action: expect.objectContaining({
          status: "ok",
          stdout: "ok",
        }),
      });

      expect(
        await harness.callRemoteTool(adminPrincipal, "get_audit_events", { limit: 5 }),
      ).toEqual({
        events: expect.arrayContaining([
          expect.objectContaining({ eventType: "action_completed" }),
        ]),
      });
      expect(
        await harness.callRemoteTool(adminPrincipal, "get_audit_events", {
          agent_id_or_alias: agent.alias,
          limit: 5,
        }),
      ).toEqual({
        events: expect.arrayContaining([
          expect.objectContaining({ agentId: agent.id, eventType: "action_completed" }),
        ]),
      });

      const nullPolicy = await harness.callRemoteTool(adminPrincipal, "update_agent_policy", {
        agent_id_or_alias: agent.alias,
        policy: null,
      });
      expect(nullPolicy.agent).toEqual(
        expect.objectContaining({
          id: agent.id,
          profile: "custom",
          policy_version: 3,
        }),
      );

      const revoked = await harness.callRemoteTool(adminPrincipal, "revoke_agent", {
        agent_id_or_alias: agent.alias,
      });
      expect(revoked.agent).toEqual(expect.objectContaining({ id: agent.id, status: "revoked" }));
      expect(connection.close).toHaveBeenCalled();

      const enrollment = await harness.callRemoteTool(adminPrincipal, "create_enrollment_token", {
        alias: "new-agent",
        requested_profile: "not-a-profile",
      });
      expect(enrollment).toEqual(
        expect.objectContaining({
          alias: "new-agent",
          dashboard_url: expect.stringContaining("/dashboard#enroll=new-agent"),
          requires_confirmation: true,
        }),
      );
      expect(enrollment).not.toHaveProperty("enrollment_token");
      expect(enrollment).not.toHaveProperty("commands");
      expect(harness.store.getAgentByAlias(adminPrincipal.userId, "new-agent")).toBeFalsy();

      closeHandlers.forEach((handler) => handler());
      expect(harness.store.getAgent(agent.id)).toEqual(
        expect.objectContaining({ status: "revoked" }),
      );
    } finally {
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects invalid agent hellos and invalid action result origins", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-control-plane-"));
    const controlPlane = new RemoteControlPlane(testConfig(dir));
    await controlPlane.initialize();
    try {
      const keys = generateEd25519PemKeyPair();
      const agent = agentRecord({
        id: "agt_negative",
        alias: "negative",
        publicKey: keys.publicKeyPem,
      });
      const harness = controlPlane as unknown as {
        store: RemoteControlPlane["store"];
        agentConnections: Map<
          string,
          { agent: RemoteAgentRecord; connection: unknown; seenNonces: Map<string, number> }
        >;
        pendingActions: Map<
          string,
          {
            action: ActionRecord;
            connection: unknown;
            resolve(value: ActionResultEnvelope): void;
            reject(error: Error): void;
            timeout: NodeJS.Timeout;
          }
        >;
        agentHandler: {
          handleAgentHello(connection: unknown, hello: unknown): Promise<void>;
          handleActionResult(connection: unknown, result: ActionResultEnvelope): Promise<void>;
        };
      };
      harness.store.insertAgent(agent);

      const unknownConnection = { sendJson: vi.fn(), close: vi.fn(), onClose: vi.fn() };
      await harness.agentHandler.handleAgentHello(unknownConnection, {
        type: "agent.hello",
        agent_id: "agt_missing",
        timestamp: nowIso(),
        nonce: "nonce-hello-missing",
        capabilities: ["system.read"],
        agent_version: "1.0.0",
        host: { hostname: "host", os: "Linux", arch: "x64", platform: "linux" },
        signature: "missing-agent-signature",
      });
      expect(unknownConnection.sendJson).toHaveBeenCalledWith(
        expect.objectContaining({ code: "AGENT_NOT_FOUND" }),
      );
      expect(unknownConnection.close).toHaveBeenCalled();

      const invalidConnection = { sendJson: vi.fn(), close: vi.fn(), onClose: vi.fn() };
      await harness.agentHandler.handleAgentHello(invalidConnection, {
        type: "agent.hello",
        agent_id: agent.id,
        timestamp: nowIso(),
        nonce: "nonce-hello-invalid",
        capabilities: ["system.read"],
        agent_version: "1.0.0",
        host: { hostname: "host", os: "Linux", arch: "x64", platform: "linux" },
        signature: "invalid-signature",
      });
      expect(invalidConnection.sendJson).toHaveBeenCalledWith(
        expect.objectContaining({ code: "SIGNATURE_INVALID" }),
      );

      const staleHello = {
        type: "agent.hello",
        agent_id: agent.id,
        timestamp: new Date(Date.now() - 600_000).toISOString(),
        nonce: "nonce-hello-stale",
        capabilities: ["system.read"],
        agent_version: "1.0.0",
        host: { hostname: "host", os: "Linux", arch: "x64", platform: "linux" },
        signature: "",
      };
      staleHello.signature = signEnvelope(staleHello, keys.privateKeyPem);
      const staleConnection = { sendJson: vi.fn(), close: vi.fn(), onClose: vi.fn() };
      await harness.agentHandler.handleAgentHello(staleConnection, staleHello);
      expect(staleConnection.sendJson).toHaveBeenCalledWith(
        expect.objectContaining({ code: "ACTION_EXPIRED" }),
      );

      const liveHello = {
        type: "agent.hello",
        agent_id: agent.id,
        timestamp: nowIso(),
        nonce: "nonce-hello-replay",
        capabilities: ["system.read"],
        agent_version: "1.0.0",
        host: { hostname: "host", os: "Linux", arch: "x64", platform: "linux" },
        signature: "",
      };
      liveHello.signature = signEnvelope(liveHello, keys.privateKeyPem);
      const liveConnection = { sendJson: vi.fn(), close: vi.fn(), onClose: vi.fn() };
      await harness.agentHandler.handleAgentHello(liveConnection, liveHello);
      const duplicateConnection = { sendJson: vi.fn(), close: vi.fn(), onClose: vi.fn() };
      const duplicateHello = {
        ...liveHello,
        nonce: "nonce-hello-duplicate",
        signature: "",
      };
      duplicateHello.signature = signEnvelope(duplicateHello, keys.privateKeyPem);
      await harness.agentHandler.handleAgentHello(liveConnection, duplicateHello);
      expect(liveConnection.sendJson).toHaveBeenCalledWith(
        expect.objectContaining({ code: "ACTION_REPLAY_DETECTED" }),
      );

      const replayHello = { ...liveHello, signature: "" };
      replayHello.signature = signEnvelope(replayHello, keys.privateKeyPem);
      await harness.agentHandler.handleAgentHello(duplicateConnection, replayHello);
      expect(duplicateConnection.sendJson).toHaveBeenCalledWith(
        expect.objectContaining({ code: "ACTION_REPLAY_DETECTED" }),
      );

      const now = nowIso();
      const action: ActionRecord = {
        id: "act_negative",
        userId: agent.userId,
        agentId: agent.id,
        tool: "get_system_status",
        capability: "system.read",
        args: {},
        status: "sent",
        issuedAt: now,
        deadline: new Date(Date.now() + 30_000).toISOString(),
      };
      const pendingReject = vi.fn();
      const timeout = setTimeout(() => undefined, 30_000);
      harness.pendingActions.set(action.id, {
        action,
        connection: liveConnection,
        resolve: vi.fn(),
        reject: pendingReject,
        timeout,
      });
      await harness.agentHandler.handleActionResult(liveConnection, {
        type: "action.result",
        action_id: action.id,
        agent_id: agent.id,
        nonce: "nonce-result-invalid",
        status: "ok",
        exit_code: 0,
        stdout: "ok",
        stderr: "",
        started_at: now,
        finished_at: nowIso(),
        truncated: false,
        signature: "invalid-result-signature",
      });
      expect(pendingReject).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Agent result signature is invalid" }),
      );

      const wrongConnectionReject = vi.fn();
      const wrongConnectionAction = { ...action, id: "act_wrong_connection" };
      const wrongConnectionTimeout = setTimeout(() => undefined, 30_000);
      harness.pendingActions.set(wrongConnectionAction.id, {
        action: wrongConnectionAction,
        connection: liveConnection,
        resolve: vi.fn(),
        reject: wrongConnectionReject,
        timeout: wrongConnectionTimeout,
      });
      const wrongConnectionResult: ActionResultEnvelope = {
        type: "action.result",
        action_id: wrongConnectionAction.id,
        agent_id: agent.id,
        nonce: "nonce-result-wrong-conn",
        status: "ok",
        exit_code: 0,
        stdout: "ok",
        stderr: "",
        started_at: now,
        finished_at: nowIso(),
        truncated: false,
        signature: "",
      };
      wrongConnectionResult.signature = signEnvelope(
        wrongConnectionResult as unknown as Record<string, unknown>,
        keys.privateKeyPem,
      );
      await harness.agentHandler.handleActionResult({ sendJson: vi.fn() }, wrongConnectionResult);
      expect(wrongConnectionReject).toHaveBeenCalledWith(
        expect.objectContaining({ code: "SIGNATURE_INVALID" }),
      );

      await harness.agentHandler.handleActionResult(liveConnection, {
        ...wrongConnectionResult,
        action_id: "act_missing_pending",
        nonce: "nonce-result-missing",
      });
    } finally {
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects revocation without admin permission at the shared control-plane boundary", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-mcp-revocation-boundary-"));
    const controlPlane = new RemoteControlPlane(testConfig(dir));
    try {
      await controlPlane.initialize();
      const agent = agentRecord({ id: "agt_revoke_fixture", alias: "revoke-fixture" });
      const harness = controlPlane as unknown as {
        store: RemoteControlPlane["store"];
        revokeAgent(principal: RemotePrincipal, agent: RemoteAgentRecord): RemoteAgentRecord;
      };
      harness.store.insertAgent(agent);

      expect(() => harness.revokeAgent(principal(["hosts.read"]), agent)).toThrow(
        expect.objectContaining({
          code: "INVALID_SCOPE",
          status: 403,
          message: "agents:admin scope is required",
        }),
      );
      expect(harness.store.getAgent(agent.id)).toMatchObject({
        status: agent.status,
        updatedAt: agent.updatedAt,
      });
      expect(harness.store.listAudit(agent.userId, agent.id, 10)).toEqual([]);
    } finally {
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects unauthorized remote tools and offline dispatches with safe errors", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-control-plane-"));
    const controlPlane = new RemoteControlPlane(testConfig(dir));
    await controlPlane.initialize();
    try {
      const agent = agentRecord({ id: "agt_offline", alias: "offline" });
      const harness = controlPlane as unknown as {
        store: RemoteControlPlane["store"];
        callRemoteTool(
          principal: RemotePrincipal,
          tool: string,
          args: Record<string, unknown>,
        ): Promise<Record<string, unknown>>;
      };
      harness.store.insertAgent(agent);

      for (const tool of ["constructor", "__proto__", "toString", "unknown_fixture_tool"]) {
        await expect(
          harness.callRemoteTool(principal(["system.read"]), tool, {}),
        ).rejects.toMatchObject({ code: "INVALID_SCOPE", message: "Unknown tool" });
      }
      const malformed = agentRecord({ id: "agt_malformed", alias: "malformed" });
      malformed.policy.capabilities["system.read"] = "false" as unknown as boolean;
      harness.store.insertAgent(malformed);
      await expect(
        harness.callRemoteTool(principal(["system.read"]), "get_system_status", {
          agent_id_or_alias: malformed.alias,
        }),
      ).rejects.toMatchObject({ code: "CAPABILITY_DENIED", status: 403 });

      await expect(
        harness.callRemoteTool(principal(["agents.admin"]), "create_enrollment_token", {}),
      ).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(
        harness.callRemoteTool(principal(["agents.admin"]), "create_enrollment_token", {
          alias: agent.alias,
        }),
      ).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(
        harness.callRemoteTool(principal(["agents.admin"]), "get_agent_install_command", {}),
      ).rejects.toMatchObject({
        code: "AGENT_NOT_FOUND",
        message: expect.stringContaining("create_enrollment_token"),
      });
      await expect(
        harness.callRemoteTool(principal(["hosts.read"]), "update_agent_policy", {
          agent_id_or_alias: agent.alias,
          policy: { profile: "operations" },
        }),
      ).rejects.toMatchObject({
        code: "INVALID_SCOPE",
        status: 403,
      });
      await expect(
        harness.callRemoteTool(principal(["hosts.read"]), "revoke_agent", {
          agent_id_or_alias: agent.alias,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_SCOPE",
        status: 403,
      });

      await expect(
        harness.callRemoteTool(principal(["files.write"]), "file_manage", {
          agent_id_or_alias: agent.alias,
          operation: "copy",
          path: "/tmp/source.txt",
          destination_path: "/tmp/copy.txt",
        }),
      ).rejects.toMatchObject({
        code: "INVALID_SCOPE",
        status: 403,
        message: "Copy requires files.read and files.write",
      });

      await expect(
        harness.callRemoteTool(principal(["files.write"]), "file_replace", {
          agent_id_or_alias: agent.alias,
          path: "/tmp/source.txt",
        }),
      ).rejects.toMatchObject({
        code: "INVALID_SCOPE",
        status: 403,
        message: "Replace requires files.read and files.write",
      });

      // Creating a directory still works with write permission alone.
      const writable = agentRecord({ id: "agt_writable_fixture", alias: "writable-fixture" });
      writable.policy.capabilities["files.write"] = true;
      harness.store.insertAgent(writable);
      await expect(
        harness.callRemoteTool(principal(["files.write"]), "file_manage", {
          agent_id_or_alias: writable.alias,
          operation: "mkdir",
          path: "/tmp/fixture-directory",
        }),
      ).rejects.toMatchObject({ code: "AGENT_OFFLINE", status: 503 });

      await expect(
        harness.callRemoteTool(principal(["files.read", "files.write"]), "file_manage", {
          agent_id_or_alias: writable.alias,
          operation: "copy",
          path: "/tmp/source.txt",
          destination_path: "/tmp/copy.txt",
        }),
      ).rejects.toMatchObject({ code: "AGENT_OFFLINE", status: 503 });

      await expect(
        harness.callRemoteTool(principal(["system.read"]), "get_system_status", {
          agent_id_or_alias: agent.alias,
        }),
      ).rejects.toMatchObject({
        code: "AGENT_OFFLINE",
        status: 503,
      });
    } finally {
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("generates deterministic agent CLI commands for enrollment", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-control-plane-"));
    const controlPlane = new RemoteControlPlane(testConfig(dir));
    await controlPlane.initialize();
    try {
      const principal: RemotePrincipal = {
        tokenId: "tok_test",
        userId: "github:1",
        githubId: "1",
        githubLogin: "tester",
        capabilities: capabilitiesFromScopes(parseScopes("agents:admin")),
        scopes: ["agents:admin"],
      };
      const harness = controlPlane as unknown as {
        enrollment: {
          createEnrollmentToken(
            principal: RemotePrincipal,
            args: Record<string, unknown>,
          ): Record<string, unknown>;
        };
      };

      const result = harness.enrollment.createEnrollmentToken(principal, {
        alias: "prod one",
        requested_profile: "operations",
      });

      expect(result.commands).toEqual(
        expect.objectContaining({
          npm: expect.stringContaining(AGENT_ENROLL_COMMAND),
          run: AGENT_RUN_COMMAND,
          windows: expect.stringContaining(AGENT_ENROLL_COMMAND),
        }),
      );
      expect(JSON.stringify(result.commands)).toContain("--alias 'prod one'");
      expect(JSON.stringify(result.commands)).not.toMatch(LEGACY_AGENT_COMMAND_PATTERN);
    } finally {
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("generates canonical install commands for existing agents without exposing a stale token", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-control-plane-"));
    const controlPlane = new RemoteControlPlane(testConfig(dir));
    await controlPlane.initialize();
    try {
      const policy = createAgentPolicy("operations");
      const now = nowIso();
      const agent: RemoteAgentRecord = {
        id: "agt_install_contract",
        userId: "github:1",
        alias: "prod 'core'",
        status: "online",
        publicKey: generateEd25519PemKeyPair().publicKeyPem,
        profile: policy.profile,
        policy,
        policyVersion: policy.version,
        createdAt: now,
        updatedAt: now,
      };
      const harness = controlPlane as unknown as {
        enrollment: {
          installCommand(
            agent: RemoteAgentRecord,
            token: string | undefined,
          ): Record<string, unknown>;
        };
      };

      const result = harness.enrollment.installCommand(agent, undefined);
      const commands = result.commands as Record<string, string>;
      const serialized = JSON.stringify(result);

      expect(result).toEqual(
        expect.objectContaining({
          agent_id: agent.id,
          alias: agent.alias,
          token_recoverable: false,
          commands: expect.objectContaining({
            npm: expect.stringContaining(AGENT_ENROLL_COMMAND),
            run: AGENT_RUN_COMMAND,
            windows: expect.stringContaining(AGENT_ENROLL_COMMAND),
          }),
        }),
      );
      expect(serialized).toContain("<create-a-new-enrollment-token>");
      expect(commands.npm).toContain(`--alias 'prod '"'"'core'"'"''`);
      expect(commands.windows).toContain("--alias 'prod ''core'''");
      expect(serialized).not.toMatch(LEGACY_AGENT_COMMAND_PATTERN);
    } finally {
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects an action result nonce that was already seen on the connection", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-control-plane-"));
    const controlPlane = new RemoteControlPlane(testConfig(dir));
    await controlPlane.initialize();
    try {
      const keys = generateEd25519PemKeyPair();
      const policy = createAgentPolicy("read-only");
      const now = nowIso();
      const agent: RemoteAgentRecord = {
        id: "agt_replay",
        userId: "github:1",
        alias: "replay",
        status: "online",
        publicKey: keys.publicKeyPem,
        profile: policy.profile,
        policy,
        policyVersion: policy.version,
        createdAt: now,
        updatedAt: now,
      };
      const action: ActionRecord = {
        id: "act_replay",
        userId: agent.userId,
        agentId: agent.id,
        tool: "get_system_status",
        capability: "system.read",
        args: {},
        status: "sent",
        issuedAt: now,
        deadline: new Date(Date.now() + 30_000).toISOString(),
      };
      const replayNonce = randomToken(16);
      const connection = { sendJson: vi.fn(), close: vi.fn(), onClose: vi.fn() };
      const resolve = vi.fn();
      const reject = vi.fn();
      const timeout = setTimeout(() => undefined, 30_000);
      const harness = controlPlane as unknown as {
        store: {
          insertAgent(agent: RemoteAgentRecord): void;
          listAudit(userId: string, agentId: string | undefined, limit: number): unknown[];
        };
        agentConnections: Map<
          string,
          { agent: RemoteAgentRecord; connection: unknown; seenNonces: Map<string, number> }
        >;
        pendingActions: Map<
          string,
          {
            action: ActionRecord;
            connection: unknown;
            resolve(value: ActionResultEnvelope): void;
            reject(error: Error): void;
            timeout: NodeJS.Timeout;
          }
        >;
        agentHandler: {
          handleActionResult(connection: unknown, result: ActionResultEnvelope): Promise<void>;
        };
      };
      harness.store.insertAgent(agent);
      harness.agentConnections.set(agent.id, {
        agent,
        connection,
        seenNonces: new Map([[replayNonce, Date.now() + 30_000]]),
      });
      harness.pendingActions.set(action.id, { action, connection, resolve, reject, timeout });
      const result: ActionResultEnvelope = {
        type: "action.result",
        action_id: action.id,
        agent_id: agent.id,
        nonce: replayNonce,
        status: "ok",
        exit_code: 0,
        stdout: "ok",
        stderr: "",
        started_at: now,
        finished_at: nowIso(),
        truncated: false,
        signature: "",
      };
      result.signature = signEnvelope(
        result as unknown as Record<string, unknown>,
        keys.privateKeyPem,
      );

      await harness.agentHandler.handleActionResult(connection, result);

      expect(resolve).not.toHaveBeenCalled();
      expect(reject).toHaveBeenCalledWith(
        expect.objectContaining({ code: "ACTION_REPLAY_DETECTED" }),
      );
      expect(JSON.stringify(harness.store.listAudit(agent.userId, undefined, 20))).toContain(
        "agent_result_replay_detected",
      );
    } finally {
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prunes expired action result nonces from live connections", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sshautomator-control-plane-"));
    const controlPlane = new RemoteControlPlane(testConfig(dir));
    await controlPlane.initialize();
    try {
      const policy = createAgentPolicy("read-only");
      const now = nowIso();
      const agent: RemoteAgentRecord = {
        id: "agt_nonce_prune",
        userId: "github:1",
        alias: "nonce-prune",
        status: "online",
        publicKey: generateEd25519PemKeyPair().publicKeyPem,
        profile: policy.profile,
        policy,
        policyVersion: policy.version,
        createdAt: now,
        updatedAt: now,
      };
      const seenNonces = new Map<string, number>([
        ["expired-nonce", Date.now() - 1],
        ["fresh-nonce", Date.now() + 30_000],
      ]);
      const harness = controlPlane as unknown as {
        agentConnections: Map<
          string,
          { agent: RemoteAgentRecord; connection: unknown; seenNonces: Map<string, number> }
        >;
        cleanupEphemeralState(now: number): void;
      };

      harness.agentConnections.set(agent.id, {
        agent,
        connection: { sendJson: vi.fn(), close: vi.fn(), onClose: vi.fn() },
        seenNonces,
      });

      const prune = vi.spyOn(controlPlane.store, "pruneExpiredTransientRecords");
      const pruneHistory = vi.spyOn(controlPlane.store, "pruneHistory");
      const pruneClients = vi.spyOn(controlPlane.store, "pruneUnusedOAuthClients");
      const cleanupTime = Date.now();
      const daysAgo = (days: number) => new Date(cleanupTime - days * 86_400_000).toISOString();
      harness.cleanupEphemeralState(cleanupTime);

      expect(pruneHistory).toHaveBeenCalledTimes(1);
      expect(pruneHistory).toHaveBeenCalledWith({
        contentBefore: daysAgo(30),
        historyBefore: daysAgo(365),
      });
      expect(pruneClients).toHaveBeenCalledWith(daysAgo(1), new Set());

      expect(prune).toHaveBeenCalledWith(new Date(cleanupTime).toISOString());
      expect(seenNonces.has("expired-nonce")).toBe(false);
      expect(seenNonces.has("fresh-nonce")).toBe(true);

      // History is pruned hourly, not on every minute tick.
      harness.cleanupEphemeralState(cleanupTime + 60_000);
      expect(pruneHistory).toHaveBeenCalledTimes(1);
      harness.cleanupEphemeralState(cleanupTime + 3_600_000);
      expect(pruneHistory).toHaveBeenCalledTimes(2);
    } finally {
      controlPlane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test.each(["disconnect", "replace"] as const)(
    "reports an unknown action outcome on %s without replay or affecting another connection",
    async (mode) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "remote-interrupted-action-"));
      const controlPlane = new RemoteControlPlane(testConfig(dir));
      await controlPlane.initialize();
      try {
        const keys = generateEd25519PemKeyPair();
        const agent = agentRecord({
          id: "agt_interrupted",
          alias: "interrupted",
          publicKey: keys.publicKeyPem,
        });
        const other = agentRecord({
          id: "agt_other",
          alias: "other",
          publicKey: keys.publicKeyPem,
        });
        const harness = controlPlane as unknown as {
          pendingActions: Map<string, unknown>;
          agentHandler: {
            handleAgentHello(connection: unknown, hello: unknown): Promise<void>;
            handleActionResult(connection: unknown, result: ActionResultEnvelope): Promise<void>;
          };
          callRemoteTool(
            principal: RemotePrincipal,
            tool: string,
            args: Record<string, unknown>,
          ): Promise<Record<string, unknown>>;
        };
        controlPlane.store.insertAgent(agent);
        controlPlane.store.insertAgent(other);
        const connect = async (record: RemoteAgentRecord) => {
          const handlers: Array<(code: number) => void> = [];
          const connection = {
            sendJson: vi.fn(),
            close: vi.fn(),
            onClose: vi.fn((handler: (code: number) => void) => handlers.push(handler)),
          };
          const hello = {
            type: "agent.hello",
            agent_id: record.id,
            timestamp: nowIso(),
            nonce: randomToken(16),
            capabilities: ["system.read"],
            agent_version: "1.0.0",
            host: { hostname: "fixture", os: "Linux", arch: "x64", platform: "linux" },
            signature: "",
          };
          hello.signature = signEnvelope(hello, keys.privateKeyPem);
          await harness.agentHandler.handleAgentHello(connection, hello);
          return { connection, disconnect: () => handlers.forEach((handler) => handler(1006)) };
        };
        const old = await connect(agent);
        const second = await connect(other);
        const caller = principal(["system.read"]);
        const call = (alias: string) =>
          harness.callRemoteTool(caller, "get_system_status", {
            agent_id_or_alias: alias,
            timeout_seconds: 30,
          });
        const updateAction = vi.spyOn(controlPlane.store, "updateAction");
        const interrupted = call(agent.alias).catch((error: unknown) => error);
        const unaffected = call(other.alias);
        // Observe rejection immediately to avoid an unhandled rejection if a regression occurs.
        void unaffected.catch(() => undefined);
        const requests = (c: typeof old.connection) =>
          c.sendJson.mock.calls
            .map(([message]) => message as ActionRequestEnvelope)
            .filter((message) => message.type === "action.request");
        const original = requests(old.connection)[0]!;
        const otherRequest = requests(second.connection)[0]!;
        expect(harness.pendingActions.size).toBe(2);
        if (mode === "disconnect") old.disconnect();
        const replacement = mode === "replace" ? await connect(agent) : undefined;
        expect(harness.pendingActions.has(original.action_id)).toBe(false);
        expect(await interrupted).toEqual(
          expect.objectContaining({
            code: "ACTION_OUTCOME_UNKNOWN",
            message: expect.stringContaining("outcome is unknown"),
          }),
        );
        expect(updateAction).toHaveBeenCalledWith(
          expect.objectContaining({
            id: original.action_id,
            status: "error",
            errorCode: "ACTION_OUTCOME_UNKNOWN",
          }),
        );
        expect(controlPlane.store.listAudit(agent.userId, agent.id, 20)).toContainEqual(
          expect.objectContaining({
            actionId: original.action_id,
            eventType: "action_denied_or_failed",
            metadata: expect.objectContaining({ error_code: "ACTION_OUTCOME_UNKNOWN" }),
          }),
        );
        expect(harness.pendingActions.has(otherRequest.action_id)).toBe(true);
        if (!replacement) {
          await expect(call(agent.alias)).rejects.toMatchObject({ code: "AGENT_OFFLINE" });
        }
        const current = replacement ?? (await connect(agent));
        expect(requests(current.connection)).toHaveLength(0);
        const fresh = call(agent.alias);
        void fresh.catch(() => undefined);
        const freshRequest = requests(current.connection)[0]!;
        old.disconnect();
        expect(harness.pendingActions.has(freshRequest.action_id)).toBe(true);
        expect(controlPlane.store.getAgent(agent.id)?.status).toBe("online");
        const finish = async (c: typeof old.connection, req: ActionRequestEnvelope) => {
          const result: ActionResultEnvelope = {
            type: "action.result",
            action_id: req.action_id,
            agent_id: req.agent_id,
            nonce: randomToken(16),
            status: "ok",
            exit_code: 0,
            stdout: "fixture",
            stderr: "",
            started_at: nowIso(),
            finished_at: nowIso(),
            truncated: false,
            signature: "",
          };
          result.signature = signEnvelope(
            result as unknown as Record<string, unknown>,
            keys.privateKeyPem,
          );
          await harness.agentHandler.handleActionResult(c, result);
        };
        await finish(old.connection, original);
        expect(harness.pendingActions.has(freshRequest.action_id)).toBe(true);
        await finish(current.connection, freshRequest);
        await finish(second.connection, otherRequest);
        await expect(fresh).resolves.toMatchObject({ action: { status: "ok" } });
        await expect(unaffected).resolves.toMatchObject({ action: { status: "ok" } });
        expect(harness.pendingActions.size).toBe(0);
      } finally {
        controlPlane.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
