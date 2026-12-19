import type { ServerResponse } from "node:http";
import { describe, expect, test } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { isSafeRedirectUri, pkceChallenge } from "../../src/remote/http-util.js";
import { listRemoteToolDescriptors } from "../../src/remote/mcp-tools.js";
import { ClientMetadataResolver } from "../../src/remote/oauth-client-metadata.js";
import {
  OAuthClientValidator,
  matchesRegisteredRedirectUri,
} from "../../src/remote/oauth-client-validator.js";
import { OAuthHandler, type PendingAuthorize } from "../../src/remote/oauth-handler.js";
import {
  capabilitiesFromScopes,
  withoutAccountGatedCapabilities,
} from "../../src/remote/scopes.js";
import { RemoteStore } from "../../src/remote/store.js";
import { DEFAULT_INSPECTION_SCOPES, PUBLIC_REMOTE_SCOPES } from "../../src/remote/types.js";
import {
  captureResponse,
  jsonRequest,
  request,
  testConfig,
} from "../helpers/web-dashboard-fixture.js";

function createTestJwtKeyPair() {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

describe("RFC 8252 loopback redirect URI matching", () => {
  test.each([
    [["http://localhost/callback"], "http://localhost/callback", true],
    [["http://localhost/callback"], "http://localhost:54321/callback", true],
    [["http://127.0.0.1/callback"], "http://127.0.0.1:49152/callback", true],
    [["http://[::1]/callback"], "http://[::1]:49152/callback", true],
    [["http://localhost/callback"], "http://127.0.0.1:54321/callback", false],
    [["http://localhost/callback"], "http://localhost:54321/other", false],
    [["http://localhost/callback"], "http://localhost:54321/callback?extra=1", false],
    [["http://localhost/callback"], "https://localhost:54321/callback", false],
    [["http://localhost/callback"], "http://user@localhost:54321/callback", false],
    [["http://localhost/callback"], "http://localhost:54321/callback#frag", false],
    [["http://127.0.0.1:8080/callback"], "http://127.0.0.1:8080/callback", true],
    [["http://127.0.0.1:8080/callback"], "http://127.0.0.1:9090/callback", false],
    [["https://example.com/callback"], "https://example.com/callback", true],
    [["https://example.com/callback"], "https://example.com:8443/callback", false],
  ] as const)("registered=%j requested=%s -> %s", (registered, requested, expected) => {
    expect(matchesRegisteredRedirectUri(registered, requested)).toBe(expected);
  });

  test("isSafeRedirectUri accepts IPv6 bracketed loopback with ephemeral port", () => {
    expect(isSafeRedirectUri("http://[::1]:49152/callback")).toBe(true);
    expect(isSafeRedirectUri("http://127.0.0.1:49152/callback")).toBe(true);
    expect(isSafeRedirectUri("http://example.com/callback")).toBe(false);
  });

  test("binds CIMD dynamic loopback port from /oauth/authorize through /oauth/token", async () => {
    const prevEnv = {
      NODE_ENV: process.env.NODE_ENV,
      SSHAUTOMATOR_TEST_GITHUB_ID: process.env.SSHAUTOMATOR_TEST_GITHUB_ID,
      SSHAUTOMATOR_TEST_GITHUB_LOGIN: process.env.SSHAUTOMATOR_TEST_GITHUB_LOGIN,
    };
    process.env.NODE_ENV = "test";
    process.env.SSHAUTOMATOR_TEST_GITHUB_ID = "901";
    process.env.SSHAUTOMATOR_TEST_GITHUB_LOGIN = "loopback-tester";

    const config = testConfig(".");
    const store = new RemoteStore(":memory:");
    try {
      const clientId = "https://claude.ai/oauth/claude-code-client-metadata";
      const metadataFetcher = async () => ({
        status: 200,
        contentType: "application/json",
        cacheControl: "max-age=3600",
        body: JSON.stringify({
          client_id: clientId,
          client_name: "Claude Code",
          redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      });
      const resolver = new ClientMetadataResolver(store, () => {}, metadataFetcher);
      await resolver.ensureClient(clientId);
      const jwtKeyPair = createTestJwtKeyPair();
      const handler = new OAuthHandler(
        config,
        store,
        new Map<string, PendingAuthorize>(),
        () => jwtKeyPair,
        () => {},
      );
      // Use a regular registered clientId for authorize (CIMD client already mirrored in store;
      // verify dynamic loopback works for the exact portless URIs imported by ClientMetadataResolver).
      const imported = store.getClient(clientId);
      expect(imported?.redirectUris).toEqual([
        "http://localhost/callback",
        "http://127.0.0.1/callback",
      ]);
      const localClientId = "cli_claude_code_loopback";
      store.insertClient({
        ...imported!,
        id: "clirow_loopback",
        clientId: localClientId,
      });
      const verifier = "loopback-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
      const dynamicRedirect = "http://127.0.0.1:54321/callback";
      const authorizePath =
        "/oauth/authorize?" +
        new URLSearchParams({
          client_id: localClientId,
          redirect_uri: dynamicRedirect,
          response_type: "code",
          code_challenge: pkceChallenge(verifier),
          code_challenge_method: "S256",
          state: "s1",
          resource: config.mcpResourceUrl,
          scope: "hosts:read agents:read status:read",
        }).toString();

      const authRes = captureResponse();
      await handler.handleAuthorize(
        request("GET", authorizePath),
        authRes as unknown as ServerResponse,
      );
      expect(authRes.statusCode).toBe(302);
      const location = new URL(String(authRes.getHeader("location")));
      expect(location.origin + location.pathname).toBe(dynamicRedirect);
      const code = location.searchParams.get("code");
      expect(code).toBeTruthy();

      // Token exchange with wrong port or portless URI must fail
      for (const badRedirect of ["http://127.0.0.1:54322/callback", "http://127.0.0.1/callback"]) {
        await expect(
          handler.handleToken(
            jsonRequest("POST", "/oauth/token", {
              grant_type: "authorization_code",
              client_id: localClientId,
              code,
              redirect_uri: badRedirect,
              code_verifier: verifier,
            }),
            captureResponse() as unknown as ServerResponse,
          ),
        ).rejects.toMatchObject({ code: "INVALID_TOKEN" });
      }

      // Exact dynamic port match succeeds
      const tokenRes = captureResponse();
      await handler.handleToken(
        jsonRequest("POST", "/oauth/token", {
          grant_type: "authorization_code",
          client_id: localClientId,
          code,
          redirect_uri: dynamicRedirect,
          code_verifier: verifier,
        }),
        tokenRes as unknown as ServerResponse,
      );
      expect(tokenRes.statusCode).toBe(200);
      expect(JSON.parse(tokenRes.body)).toMatchObject({ token_type: "Bearer" });
    } finally {
      store.close();
      process.env.NODE_ENV = prevEnv.NODE_ENV;
      if (prevEnv.SSHAUTOMATOR_TEST_GITHUB_ID === undefined) {
        delete process.env.SSHAUTOMATOR_TEST_GITHUB_ID;
      } else {
        process.env.SSHAUTOMATOR_TEST_GITHUB_ID = prevEnv.SSHAUTOMATOR_TEST_GITHUB_ID;
      }
      if (prevEnv.SSHAUTOMATOR_TEST_GITHUB_LOGIN === undefined) {
        delete process.env.SSHAUTOMATOR_TEST_GITHUB_LOGIN;
      } else {
        process.env.SSHAUTOMATOR_TEST_GITHUB_LOGIN = prevEnv.SSHAUTOMATOR_TEST_GITHUB_LOGIN;
      }
    }
  });

  test("OAuthClientValidator rejects non-matching loopback path on validateAuthorizeParams", () => {
    const config = testConfig(".");
    const store = new RemoteStore(":memory:");
    try {
      store.insertClient({
        id: "c1",
        clientId: "cli_loopback_test",
        clientName: "Loopback CLI",
        redirectUris: ["http://127.0.0.1/callback"],
        grantTypes: ["authorization_code"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: new Date().toISOString(),
      });
      const validator = new OAuthClientValidator(config, store, () => {});
      expect(() =>
        validator.validateAuthorizeParams(
          "cli_loopback_test",
          "http://127.0.0.1:54321/callback",
          "code",
          "challenge",
          "S256",
          config.mcpResourceUrl,
          "hosts:read",
        ),
      ).not.toThrow();
      expect(() =>
        validator.validateAuthorizeParams(
          "cli_loopback_test",
          "http://127.0.0.1:54321/evil",
          "code",
          "challenge",
          "S256",
          config.mcpResourceUrl,
          "hosts:read",
        ),
      ).toThrow();
    } finally {
      store.close();
    }
  });
});

describe("hosted MCP tool catalog matrix", () => {
  test("preserves exact documented tool counts across inspection, reviewer, and full scopes", () => {
    const inspectCaps = capabilitiesFromScopes([...DEFAULT_INSPECTION_SCOPES]);
    const allPublicCaps = capabilitiesFromScopes([...PUBLIC_REMOTE_SCOPES]);
    const publicNoShellCaps = withoutAccountGatedCapabilities(allPublicCaps);

    const inspectTools = listRemoteToolDescriptors(inspectCaps, "github").map((t) => t.name);
    const reviewerTools = listRemoteToolDescriptors(inspectCaps, "demo").map((t) => t.name);
    const fullNoShell = listRemoteToolDescriptors(publicNoShellCaps, "github").map((t) => t.name);
    const fullWithShell = listRemoteToolDescriptors(allPublicCaps, "github").map((t) => t.name);

    expect(inspectTools).toEqual(["list_hosts", "list_agents", "get_system_status"]);
    expect(reviewerTools).toHaveLength(32);
    expect(fullNoShell).toHaveLength(46);
    expect(fullWithShell).toHaveLength(52);
  });
});
