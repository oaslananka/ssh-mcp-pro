import type { ServerResponse } from "node:http";
import { describe, expect, test, vi } from "vitest";
import {
  OAuthAuthorizationFlow,
  type PendingAuthorize,
} from "../../src/remote/oauth-authorization-flow.js";
import { RemoteStore } from "../../src/remote/store.js";
import { ReviewerSessionHandler } from "../../src/remote/reviewer-session.js";
import { hashSecret } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import {
  captureResponse,
  jsonRequest,
  request,
  testConfig,
} from "../helpers/web-dashboard-fixture.js";

describe("OAuth browser authorization boundary", () => {
  test("binds approval and single-use callback to the browser and narrows requested scopes", async () => {
    const config = testConfig(".");
    const store = new RemoteStore(":memory:");
    try {
      const pending = new Map<string, PendingAuthorize>();
      const user = { id: "81", login: "fixture-user" };
      const identity = {
        testGitHubUser: () => undefined,
        testGoogleUser: () => undefined,
        fetchGitHubUser: vi.fn(async () => user),
        fetchGoogleUser: vi.fn(async () => {
          throw new Error("Unexpected Google callback");
        }),
        upsertGitHubUser: (value: typeof user) => {
          store.upsertUser({ ...value, internalId: "github:81", now: new Date().toISOString() });
          return { id: "github:81" };
        },
        upsertGoogleUser: () => {
          throw new Error("Unexpected Google identity");
        },
      };
      const flow = new OAuthAuthorizationFlow(
        config,
        store,
        pending,
        new ReviewerSessionHandler(config, store),
        identity,
        () => {},
      );
      const redirectUri = "http://127.0.0.1:3001/callback";
      store.insertClient({
        id: "fixture-row",
        clientId: "fixture-client",
        clientName: "Fixture client",
        redirectUris: [redirectUri],
        grantTypes: ["authorization_code"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: new Date().toISOString(),
      });
      const authorize = new URL("/oauth/authorize", config.publicBaseUrl);
      authorize.search = new URLSearchParams({
        client_id: "fixture-client",
        redirect_uri: redirectUri,
        response_type: "code",
        code_challenge: "fixture-challenge",
        code_challenge_method: "S256",
        state: "client-state",
        resource: config.mcpResourceUrl,
        scope: "hosts:read shell:exec browser:read browser:control",
      }).toString();
      const consent = captureResponse();
      await flow.handleAuthorize(
        request("GET", authorize.pathname + authorize.search),
        consent as unknown as ServerResponse,
      );
      expect(consent.statusCode).toBe(200);
      expect(consent.body).toContain('name="grant_mode" value="browser"');
      expect(consent.body).not.toContain('name="grant_mode" value="browser" checked');
      expect(consent.body).toContain("View only (recommended)");
      expect(consent.body).toContain(
        '<input type="radio" name="device_access" value="current" checked>',
      );
      expect(consent.body).toContain("Browser control (optional)");
      const more = consent.body.indexOf('<details class="more-options">');
      expect(more).toBeGreaterThan(0);
      expect(consent.body.slice(0, more).match(/type="radio"/g)).toHaveLength(2);
      expect(consent.body.indexOf('name="grant_mode" value="browser"')).toBeGreaterThan(more);
      expect(consent.body.indexOf('name="device_access"')).toBeGreaterThan(more);
      expect(consent.body).toContain("not ones you add later");
      expect(consent.body).toContain("share a tab in the browser extension");
      expect(consent.body).not.toContain("Not available yet");
      expect(consent.body).toContain("Shell commands stay off until you turn on");
      expect(consent.body).toContain("Sign-in returns to an app on this computer");
      expect(consent.body).not.toContain("identity published by");
      const transaction = [...pending.keys()][0];
      if (!transaction) throw new Error("Missing authorization transaction");
      const cookie = "ssh_mcp_oauth_tx=" + transaction;
      expect(consent.getHeader("set-cookie")).toContain(cookie);
      const form = {
        transaction,
        provider: "github",
        grant_mode: "read_only",
        device_access: "all",
      };
      await expect(
        flow.handleApprove(
          jsonRequest("POST", "/oauth/approve", form),
          captureResponse() as unknown as ServerResponse,
        ),
      ).rejects.toMatchObject({ code: "INVALID_TOKEN", status: 403 });
      const approval = captureResponse();
      await flow.handleApprove(
        jsonRequest("POST", "/oauth/approve", form, { cookie }),
        approval as unknown as ServerResponse,
      );
      expect(pending.get(transaction)).toMatchObject({
        approved: true,
        scope: "hosts:read",
        deviceSelection: "all",
      });
      expect(approval.body).toContain("Continue with GitHub");

      // Devices are bound to their owner. An account that already has one returns
      // straight to the client instead of being asked to add a computer first.
      const now = new Date().toISOString();
      const policy = createAgentPolicy("read-only");
      const addDevice = (id: string, userId: string, status: "offline" | "revoked" = "offline") =>
        store.insertAgent({
          id,
          userId,
          alias: id,
          status,
          profile: policy.profile,
          policy,
          policyVersion: policy.version,
          createdAt: now,
          updatedAt: now,
        });
      identity.upsertGitHubUser(user);
      store.upsertUser({ internalId: "github:82", id: "82", login: "other-owner", now });
      addDevice("agt_current", "github:81");
      addDevice("agt_revoked", "github:81", "revoked");
      addDevice("agt_other", "github:82");

      const callback =
        "/oauth/callback/github?" +
        new URLSearchParams({ code: "fixture-code", state: transaction });
      const response = captureResponse();
      await flow.handleGitHubCallback(
        request("GET", callback, { cookie }),
        response as unknown as ServerResponse,
      );
      expect(pending.has(transaction)).toBe(false);
      expect(response.getHeader("set-cookie")).toContain("Max-Age=0");
      const href = /href="([^"]+)"/.exec(response.body)?.[1];
      if (!href) throw new Error("Missing callback link");
      const destination = new URL(href.replaceAll("&amp;", "&"));
      expect(destination.origin + destination.pathname).toBe(redirectUri);
      expect(destination.searchParams.get("state")).toBe("client-state");
      const code = destination.searchParams.get("code");
      if (!code) throw new Error("Missing authorization code");
      expect(store.getAuthorizationCodeByHash(hashSecret(code))).toMatchObject({
        userId: "github:81",
        clientId: "fixture-client",
        scope: "hosts:read",
        codeChallenge: "fixture-challenge",
        resource: config.mcpResourceUrl,
      });
      await expect(
        flow.handleGitHubCallback(
          request("GET", callback, { cookie }),
          captureResponse() as unknown as ServerResponse,
        ),
      ).rejects.toMatchObject({ code: "INVALID_TOKEN" });
      expect(identity.fetchGitHubUser).toHaveBeenCalledTimes(1);
      expect(store.listUserOAuthConnections("github:81")).toEqual([]);
      store.redeemAuthorizationCode(hashSecret(code), new Date().toISOString());
      expect(store.listUserOAuthConnections("github:81")).toEqual([
        expect.objectContaining({ clientId: "fixture-client", allDevices: true }),
      ]);

      // The current-device option is bound to the authenticated account.
      // An independent registration has no eligible replacement candidate here.
      store.insertClient({
        ...store.getClient("fixture-client")!,
        id: "fixture-current-row",
        clientId: "fixture-current-client",
      });
      authorize.searchParams.set("client_id", "fixture-current-client");
      const currentConsent = captureResponse();
      await flow.handleAuthorize(
        request("GET", authorize.pathname + authorize.search),
        currentConsent as unknown as ServerResponse,
      );
      const currentTransaction = [...pending.keys()][0];
      if (!currentTransaction) throw new Error("Missing current-device transaction");
      const currentCookie = "ssh_mcp_oauth_tx=" + currentTransaction;
      await flow.handleApprove(
        jsonRequest(
          "POST",
          "/oauth/approve",
          {
            transaction: currentTransaction,
            provider: "github",
            grant_mode: "read_only",
            device_access: "current",
          },
          { cookie: currentCookie },
        ),
        captureResponse() as unknown as ServerResponse,
      );
      const currentResponse = captureResponse();
      await flow.handleGitHubCallback(
        request(
          "GET",
          "/oauth/callback/github?" +
            new URLSearchParams({
              code: "fixture-current-code",
              state: currentTransaction,
            }),
          { cookie: currentCookie },
        ),
        currentResponse as unknown as ServerResponse,
      );
      const currentHref = /href="([^"]+)"/.exec(currentResponse.body)?.[1];
      expect(currentHref).toBeTruthy();
      const currentCode = new URL(currentHref!.replaceAll("&amp;", "&")).searchParams.get("code");
      expect(currentCode).toBeTruthy();
      expect(store.listUserOAuthConnections("github:81")).toHaveLength(1);
      addDevice("agt_future", "github:81");
      store.redeemAuthorizationCode(hashSecret(currentCode!), new Date().toISOString());
      const current = store.listUserOAuthConnections("github:81").find((c) => !c.allDevices);
      expect(current?.deviceIds).toEqual(["agt_current"]);
      expect(store.listGrantedDevices("github:81", current!.id)).toEqual(["agt_current"]);
      expect(store.isDeviceGranted("github:81", current!.id, "agt_other")).toBe(false);
      expect(store.isDeviceGranted("github:81", current!.id, "agt_revoked")).toBe(false);

      // A write-only request must not implicitly become a full-access grant.
      authorize.searchParams.set("scope", "files:write");
      const elevated = captureResponse();
      await flow.handleAuthorize(
        request("GET", authorize.pathname + authorize.search),
        elevated as unknown as ServerResponse,
      );
      expect(elevated.body).toContain(
        'type="checkbox" name="grant_mode" value="requested" required',
      );
      expect(elevated.body).not.toContain('type="hidden" name="grant_mode" value="requested"');
      const elevatedTransaction = [...pending.keys()][0];
      if (!elevatedTransaction) throw new Error("Missing elevated authorization transaction");
      const elevatedCookie = "ssh_mcp_oauth_tx=" + elevatedTransaction;
      const elevatedForm = {
        transaction: elevatedTransaction,
        provider: "github",
        device_access: "all",
      };
      await expect(
        flow.handleApprove(
          jsonRequest("POST", "/oauth/approve", elevatedForm, { cookie: elevatedCookie }),
          captureResponse() as unknown as ServerResponse,
        ),
      ).rejects.toMatchObject({ code: "INVALID_SCOPE" });
      expect(pending.get(elevatedTransaction)?.approved).not.toBe(true);
      await flow.handleApprove(
        jsonRequest(
          "POST",
          "/oauth/approve",
          { ...elevatedForm, grant_mode: "requested" },
          { cookie: elevatedCookie },
        ),
        captureResponse() as unknown as ServerResponse,
      );
      expect(pending.get(elevatedTransaction)).toMatchObject({
        scope: "files:write",
        deviceSelection: "all",
        approved: true,
      });
    } finally {
      store.close();
    }
  });

  test("registers a client from its metadata document and shows who published it", async () => {
    const config = testConfig(".");
    const store = new RemoteStore(":memory:");
    const clientId = "https://app.example.com/oauth/client.json";
    const fetcher = vi.fn(async (url: URL) => ({
      status: 200,
      contentType: "application/json",
      cacheControl: "max-age=600",
      body: JSON.stringify({
        client_id: url.href,
        client_name: "Example <MCP> Client",
        redirect_uris: ["https://app.example.com/callback"],
      }),
    }));
    try {
      const flow = new OAuthAuthorizationFlow(
        config,
        store,
        new Map<string, PendingAuthorize>(),
        new ReviewerSessionHandler(config, store),
        {
          testGitHubUser: () => undefined,
          testGoogleUser: () => undefined,
          fetchGitHubUser: vi.fn(),
          fetchGoogleUser: vi.fn(),
          upsertGitHubUser: vi.fn(),
          upsertGoogleUser: vi.fn(),
        },
        () => {},
        fetcher,
      );
      const authorize = (redirectUri: string) => {
        const url = new URL("/oauth/authorize", config.publicBaseUrl);
        url.search = new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: "code",
          code_challenge: "fixture-challenge",
          code_challenge_method: "S256",
          resource: config.mcpResourceUrl,
          scope: "hosts:read",
        }).toString();
        return request("GET", url.pathname + url.search);
      };
      const consent = captureResponse();
      await flow.handleAuthorize(
        authorize("https://app.example.com/callback"),
        consent as unknown as ServerResponse,
      );
      expect(consent.statusCode).toBe(200);
      expect(consent.body).toContain("Example &lt;MCP&gt; Client");
      expect(consent.body).toContain("identity published by app.example.com");
      // The self-declared name must not reach the heading; the return address does.
      expect(consent.body).toContain("<h1>Connect app.example.com to your devices</h1>");
      expect(consent.body).not.toContain("Shell commands stay off");
      expect(store.getClient(clientId)?.redirectUris).toEqual(["https://app.example.com/callback"]);
      await expect(
        flow.handleAuthorize(
          authorize("https://evil.example.com/callback"),
          captureResponse() as unknown as ServerResponse,
        ),
      ).rejects.toMatchObject({ code: "INVALID_REDIRECT_URI" });
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      store.close();
    }
  });
});
