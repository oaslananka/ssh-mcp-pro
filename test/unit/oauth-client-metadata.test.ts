import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  ClientMetadataResolver,
  cacheSeconds,
  fetchClientMetadataDocument,
  isJsonMediaType,
  isMetadataClientId,
  isNonPublicAddress,
  metadataDocumentUrl,
  parseClientMetadataDocument,
  type FetchedDocument,
} from "../../src/remote/oauth-client-metadata.js";
import { RemoteStore } from "../../src/remote/store.js";
import type { AuditEvent } from "../../src/remote/types.js";

const CLIENT_ID = "https://app.example.com/oauth/client-metadata.json";
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function document(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    client_id: CLIENT_ID,
    client_name: "Example MCP Client",
    redirect_uris: ["https://app.example.com/callback", "http://127.0.0.1:3000/callback"],
    grant_types: ["authorization_code"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    ...overrides,
  });
}

function ok(body: string, cacheControl?: string): FetchedDocument {
  return { status: 200, contentType: "application/json; charset=utf-8", cacheControl, body };
}

describe("client id metadata URLs", () => {
  test("accept only https URLs with a host name and path", () => {
    expect(isMetadataClientId(CLIENT_ID)).toBe(true);
    expect(isMetadataClientId("cli_abc")).toBe(false);
    expect(metadataDocumentUrl(CLIENT_ID).hostname).toBe("app.example.com");
    for (const bad of [
      "http://app.example.com/client.json",
      "https://app.example.com/",
      "https://app.example.com",
      "https://user:pw@app.example.com/client.json",
      "https://app.example.com:8443/client.json",
      "https://app.example.com/client.json#x",
      "https://10.0.0.5/client.json",
      "https://[::1]/client.json",
      "https://localhost/client.json",
      "https://APP.example.com/client.json",
    ]) {
      expect(() => metadataDocumentUrl(bad), bad).toThrow(
        expect.objectContaining({ code: "INVALID_CLIENT" }),
      );
    }
  });

  test("classify non-public addresses", () => {
    for (const address of [
      "127.0.0.1",
      "10.1.2.3",
      "172.20.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "fe80::1",
      "fd00::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "not-an-ip",
    ]) {
      expect(isNonPublicAddress(address), address).toBe(true);
    }
    for (const address of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"]) {
      expect(isNonPublicAddress(address), address).toBe(false);
    }
  });

  test("refuse to fetch from hosts that resolve to loopback", async () => {
    await expect(
      fetchClientMetadataDocument(new URL("https://localhost/client.json")),
    ).rejects.toMatchObject({ code: "INVALID_CLIENT" });
  });
});

describe("client metadata documents", () => {
  test("parse a valid public client", () => {
    expect(parseClientMetadataDocument(CLIENT_ID, document())).toEqual({
      clientName: "Example MCP Client",
      redirectUris: ["https://app.example.com/callback", "http://127.0.0.1:3000/callback"],
    });
  });

  test("reject mismatched or incomplete documents", () => {
    const cases: Array<[string, string]> = [
      ["not json", "not valid JSON"],
      ["[]", "JSON object"],
      [document({ client_id: "https://other.example.com/c.json" }), "does not match"],
      [document({ client_name: " " }), "client_name"],
      [document({ redirect_uris: [] }), "redirect_uris"],
      [document({ redirect_uris: ["http://evil.example.com/cb"] }), "redirect_uris"],
      [document({ token_endpoint_auth_method: "private_key_jwt" }), "public clients"],
      [document({ grant_types: ["client_credentials"] }), "authorization_code"],
      [document({ response_types: ["token"] }), "response_types"],
    ];
    for (const [body, message] of cases) {
      expect(() => parseClientMetadataDocument(CLIENT_ID, body), message).toThrow(message);
    }
  });

  test("accepts ChatGPT CIMD public-client intersection while rejecting unsupported methods", () => {
    const chatgptDocument = document({
      client_name: "ChatGPT",
      redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
      token_endpoint_auth_method: "private_key_jwt",
      token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
      grant_types: [
        "authorization_code",
        "refresh_token",
        "urn:ietf:params:oauth:grant-type:jwt-bearer",
      ],
      jwks_uri: "https://chatgpt.com/oauth/jwks.json",
    });
    expect(parseClientMetadataDocument(CLIENT_ID, chatgptDocument)).toEqual({
      clientName: "ChatGPT",
      redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
    });
    expect(() =>
      parseClientMetadataDocument(
        CLIENT_ID,
        document({
          token_endpoint_auth_method: "private_key_jwt",
          token_endpoint_auth_methods_supported: ["private_key_jwt"],
        }),
      ),
    ).toThrow("Only public clients");
    expect(() =>
      parseClientMetadataDocument(
        CLIENT_ID,
        document({ token_endpoint_auth_methods_supported: "none" }),
      ),
    ).toThrow("Only public clients");
    expect(() =>
      parseClientMetadataDocument(
        CLIENT_ID,
        document({
          token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
          token_endpoint_auth_method: "client_secret_post",
        }),
      ),
    ).toThrow("Only public clients");
  });

  test("accepts Claude CIMD additional grant declarations without granting them", () => {
    const metadata = document({
      client_name: "Claude",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      token_endpoint_auth_method: "none",
      grant_types: [
        "authorization_code",
        "refresh_token",
        "urn:ietf:params:oauth:grant-type:jwt-bearer",
      ],
    });
    expect(parseClientMetadataDocument(CLIENT_ID, metadata)).toEqual({
      clientName: "Claude",
      redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
    });
    for (const invalid of [
      { grant_types: ["urn:ietf:params:oauth:grant-type:jwt-bearer"] },
      { grant_types: [42, "authorization_code"] },
      { grant_types: "authorization_code" },
      { response_types: ["token", "code"] },
    ]) {
      expect(() => parseClientMetadataDocument(CLIENT_ID, document(invalid))).toThrow();
    }
  });

  test("accept JSON media types with parameters and structured suffixes", () => {
    expect(isJsonMediaType("application/json")).toBe(true);
    expect(isJsonMediaType("Application/JSON; charset=utf-8")).toBe(true);
    expect(isJsonMediaType("application/vnd.example+json")).toBe(true);
    expect(isJsonMediaType("application/jsonx")).toBe(false);
    expect(isJsonMediaType("text/json")).toBe(false);
    expect(isJsonMediaType(undefined)).toBe(false);
  });

  test("derive a bounded cache lifetime from Cache-Control", () => {
    expect(cacheSeconds(undefined)).toBe(3600);
    expect(cacheSeconds("public, max-age=60")).toBe(300);
    expect(cacheSeconds("max-age=7200")).toBe(7200);
    expect(cacheSeconds("max-age=9999999")).toBe(86400);
    expect(cacheSeconds("no-store")).toBe(300);
  });
});

describe("client metadata resolver", () => {
  function setup(responses: FetchedDocument[]) {
    const directory = mkdtempSync(join(tmpdir(), "cimd-"));
    directories.push(directory);
    const store = new RemoteStore(join(directory, "remote.db"));
    const events: Array<Omit<AuditEvent, "id" | "createdAt">> = [];
    let clock = 1_000_000;
    let calls = 0;
    const resolver = new ClientMetadataResolver(
      store,
      (event) => events.push(event),
      () => {
        const response = responses[Math.min(calls, responses.length - 1)];
        calls++;
        if (!response) throw new Error("no response");
        return Promise.resolve(response);
      },
      () => clock,
    );
    return {
      store,
      events,
      resolver,
      calls: () => calls,
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }

  test("registers the client once and reuses it while the cache is fresh", async () => {
    const t = setup([ok(document(), "max-age=600")]);
    try {
      await Promise.all([t.resolver.ensureClient(CLIENT_ID), t.resolver.ensureClient(CLIENT_ID)]);
      expect(t.calls()).toBe(1);
      expect(t.store.getClient(CLIENT_ID)).toMatchObject({
        clientName: "Example MCP Client",
        tokenEndpointAuthMethod: "none",
        redirectUris: ["https://app.example.com/callback", "http://127.0.0.1:3000/callback"],
      });
      expect(t.events.map((event) => event.eventType)).toEqual([
        "oauth_client_metadata_registered",
      ]);
      await t.resolver.ensureClient(CLIENT_ID);
      expect(t.calls()).toBe(1);
      await t.resolver.ensureClient("cli_registered");
      expect(t.calls()).toBe(1);
    } finally {
      t.store.close();
    }
  });

  test("registers ChatGPT/Claude metadata as PKCE-only clients, ignoring extra declared grants", async () => {
    const metadata = [
      {
        client_name: "ChatGPT",
        token_endpoint_auth_method: "private_key_jwt",
        token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
        redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
      },
      {
        client_name: "Claude",
        token_endpoint_auth_method: "none",
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      },
    ];
    for (const provider of metadata) {
      const t = setup([
        ok(
          document({
            ...provider,
            grant_types: [
              "authorization_code",
              "refresh_token",
              "urn:ietf:params:oauth:grant-type:jwt-bearer",
            ],
          }),
        ),
      ]);
      try {
        await t.resolver.ensureClient(CLIENT_ID);
        const registered = t.store.getClient(CLIENT_ID);
        expect(registered).toMatchObject({
          clientName: provider.client_name,
          tokenEndpointAuthMethod: "none",
          grantTypes: ["authorization_code", "refresh_token"],
          responseTypes: ["code"],
          redirectUris: provider.redirect_uris,
        });
        expect(registered?.grantTypes).not.toContain("urn:ietf:params:oauth:grant-type:jwt-bearer");
      } finally {
        t.store.close();
      }
    }
  });

  test("refreshes redirect URIs after the cache expires", async () => {
    const t = setup([
      ok(document(), "max-age=300"),
      ok(document({ redirect_uris: ["https://app.example.com/new-callback"] })),
    ]);
    try {
      await t.resolver.ensureClient(CLIENT_ID);
      t.advance(301_000);
      await t.resolver.ensureClient(CLIENT_ID);
      expect(t.calls()).toBe(2);
      expect(t.store.getClient(CLIENT_ID)?.redirectUris).toEqual([
        "https://app.example.com/new-callback",
      ]);
    } finally {
      t.store.close();
    }
  });

  test("fails closed on bad responses and audits the rejection", async () => {
    for (const response of [
      { status: 404, contentType: "application/json", cacheControl: undefined, body: "{}" },
      { status: 200, contentType: "text/html", cacheControl: undefined, body: document() },
      ok(document({ client_id: "https://evil.example.com/c.json" })),
    ]) {
      const t = setup([response]);
      try {
        await expect(t.resolver.ensureClient(CLIENT_ID)).rejects.toMatchObject({
          code: "INVALID_CLIENT",
        });
        expect(t.store.getClient(CLIENT_ID)).toBeUndefined();
        expect(t.events).toEqual([
          expect.objectContaining({
            eventType: "oauth_client_metadata_rejected",
            metadata: { client_host: "app.example.com" },
          }),
        ]);
      } finally {
        t.store.close();
      }
    }
  });
});
