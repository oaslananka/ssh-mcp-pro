import { describe, expect, test } from "vitest";
import { RemoteStore } from "../../src/remote/store.js";
import { REVIEWER_DEMO_USER_ID, type OAuthConnectionIntent } from "../../src/remote/types.js";

function seed(store: RemoteStore, clientId: string, name: string, redirect: string) {
  const now = new Date().toISOString();
  store.insertClient({
    id: "row_" + clientId,
    clientId,
    clientName: name,
    redirectUris: [redirect],
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    tokenEndpointAuthMethod: "none",
    createdAt: now,
  });
}

const FULL = "https://example.com/mcp";
const DEVICES = "https://example.com/mcp/devices";
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

/** One completed sign-in: a redeemed authorization code and its refresh token. */
function signIn(
  store: RemoteStore,
  clientId: string,
  resource: string,
  label: string,
  intent: OAuthConnectionIntent = { selection: true },
): string {
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const connectionId = "con_" + label;
  const shared = {
    clientId,
    userId: "github:1",
    connectionId,
    resource,
    scope: "agents:read",
    expiresAt,
    createdAt: now,
  };
  store.insertAuthorizationCode({
    ...shared,
    id: "code_" + label,
    codeHash: "code_hash_" + label,
    connectionIntent: intent,
    redirectUri: CLAUDE_CALLBACK,
    codeChallenge: "challenge",
    codeChallengeMethod: "S256",
  });
  store.redeemAuthorizationCode("code_hash_" + label, now, {
    ...shared,
    familyId: "family_" + label,
    tokenHash: "refresh_hash_" + label,
  });
  return connectionId;
}

function withClaudeAccount(run: (store: RemoteStore) => void) {
  const store = new RemoteStore(":memory:");
  try {
    store.upsertUser({
      internalId: "github:1",
      id: "1",
      login: "alice",
      now: new Date().toISOString(),
    });
    seed(store, "cli_claude", "Claude", CLAUDE_CALLBACK);
    run(store);
  } finally {
    store.close();
  }
}

const activeIds = (store: RemoteStore) =>
  store
    .listUserOAuthConnections("github:1")
    .filter((connection) => connection.status === "active")
    .map((connection) => connection.id)
    .sort();

describe("one app connected to several endpoints", () => {
  test("signing in to another endpoint keeps the first connection working", () => {
    withClaudeAccount((store) => {
      const full = signIn(store, "cli_claude", FULL, "full");
      const devices = signIn(store, "cli_claude", DEVICES, "devices");
      expect(activeIds(store)).toEqual([devices, full]);
      expect(store.getRefreshTokenByHash("refresh_hash_full")?.revokedAt).toBeUndefined();
      expect(store.getRefreshTokenByHash("refresh_hash_devices")?.revokedAt).toBeUndefined();
    });
  });

  test("a new registration of the same app does not end a connection to another endpoint", () => {
    withClaudeAccount((store) => {
      const full = signIn(store, "cli_claude", FULL, "full");
      seed(store, "cli_claude_again", "Claude", CLAUDE_CALLBACK);
      const devices = signIn(store, "cli_claude_again", DEVICES, "devices");
      expect(activeIds(store)).toEqual([devices, full]);
      expect(store.getRefreshTokenByHash("refresh_hash_full")?.revokedAt).toBeUndefined();
    });
  });

  test("signing in to the same endpoint again still replaces only that connection", () => {
    withClaudeAccount((store) => {
      const full = signIn(store, "cli_claude", FULL, "full");
      signIn(store, "cli_claude", DEVICES, "devices_old");
      const devices = signIn(store, "cli_claude", DEVICES, "devices_new");
      expect(activeIds(store)).toEqual([devices, full]);
      expect(store.getRefreshTokenByHash("refresh_hash_devices_old")?.revokedAt).toBeTruthy();
    });
  });

  test("offers to reconnect only a connection to the same endpoint", () => {
    withClaudeAccount((store) => {
      const full = signIn(store, "cli_claude", FULL, "full");
      const candidates = (resource: string) =>
        store
          .listReconnectCandidates("github:1", {
            clientId: "cli_claude",
            redirectUri: CLAUDE_CALLBACK,
            resource,
          })
          .map((connection) => connection.id);
      expect(candidates(DEVICES)).toEqual([]);
      expect(candidates(FULL)).toEqual([full]);
      // A crafted request cannot replace it across endpoints either.
      expect(() =>
        signIn(store, "cli_claude", DEVICES, "devices", { replaceConnectionId: full }),
      ).toThrow(/no longer available/);
      expect(activeIds(store)).toEqual([full]);
    });
  });
});

describe("AI connection de-duplication", () => {
  test("a repeated login replaces the earlier connection of the same client", () => {
    const store = new RemoteStore(":memory:");
    const now = new Date().toISOString();
    try {
      store.upsertUser({ internalId: "github:1", id: "1", login: "alice", now });
      seed(store, "cli_chatgpt", "ChatGPT", "https://chatgpt.com/connector/oauth/a");
      store.createOAuthConnection("github:1", "cli_chatgpt", now, true);
      store.createOAuthConnection("github:1", "cli_chatgpt", now, true);
      const list = store.listUserOAuthConnections("github:1");
      expect(list).toHaveLength(1);
      expect(list[0]?.clientName).toBe("ChatGPT");
    } finally {
      store.close();
    }
  });

  test("a dynamic re-registration with the same name and host replaces the old entry", () => {
    const store = new RemoteStore(":memory:");
    const now = new Date().toISOString();
    try {
      store.upsertUser({ internalId: "github:1", id: "1", login: "alice", now });
      seed(store, "cli_old", "Restored ChatGPT Connector", "https://chatgpt.com/connector/oauth/a");
      seed(store, "cli_new", "ChatGPT", "https://chatgpt.com/connector/oauth/b");
      seed(store, "cli_claude", "Claude", "https://claude.ai/api/mcp/auth_callback");
      store.createOAuthConnection("github:1", "cli_old", now, true);
      store.createOAuthConnection("github:1", "cli_claude", now, true);
      store.createOAuthConnection("github:1", "cli_new", now, true);
      const names = store
        .listUserOAuthConnections("github:1")
        .map((c) => c.clientName)
        .sort();
      expect(names).toEqual(["ChatGPT", "Claude"]);
    } finally {
      store.close();
    }
  });

  test("local tools on loopback redirects are never merged by name", () => {
    const store = new RemoteStore(":memory:");
    const now = new Date().toISOString();
    try {
      store.upsertUser({ internalId: "github:1", id: "1", login: "alice", now });
      seed(store, "cli_laptop", "Claude Code", "http://127.0.0.1:41001/callback");
      seed(store, "cli_desktop", "Claude Code", "http://127.0.0.1:52002/callback");
      store.createOAuthConnection("github:1", "cli_laptop", now, true);
      store.createOAuthConnection("github:1", "cli_desktop", now, true);
      expect(store.listUserOAuthConnections("github:1")).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  test("other accounts are never affected", () => {
    const store = new RemoteStore(":memory:");
    const now = new Date().toISOString();
    try {
      store.upsertUser({ internalId: "github:1", id: "1", login: "alice", now });
      store.upsertUser({ internalId: "github:2", id: "2", login: "bob", now });
      seed(store, "cli_chatgpt", "ChatGPT", "https://chatgpt.com/connector/oauth/a");
      store.createOAuthConnection("github:1", "cli_chatgpt", now, true);
      store.createOAuthConnection("github:2", "cli_chatgpt", now, true);
      expect(store.listUserOAuthConnections("github:1")).toHaveLength(1);
      expect(store.listUserOAuthConnections("github:2")).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test("keeps independent ChatGPT reviewer registrations renewable across sign-ins", () => {
    const store = new RemoteStore(":memory:");
    const now = new Date().toISOString();
    const userId = REVIEWER_DEMO_USER_ID;
    try {
      store.upsertReviewerUser(now);
      seed(store, "cli_scan", "ChatGPT", "https://chatgpt.com/connector/oauth/scan");
      seed(store, "cli_test", "ChatGPT", "https://chatgpt.com/connector/oauth/test");
      const connectionId = store.createOAuthConnection(userId, "cli_scan", now, false);
      const grant = {
        userId,
        connectionId,
        clientId: "cli_scan",
        familyId: "review_family",
        tokenHash: "first_hash",
        scope: "hosts:read agents:read status:read",
        resource: "https://example.com/mcp",
        createdAt: now,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
      store.createRefreshToken(grant);
      const otherId = store.createOAuthConnection(userId, "cli_test", now, false);
      const next = { ...grant, tokenHash: "rotated_hash" };
      expect(store.rotateRefreshToken(grant.tokenHash, grant.clientId, next, now)).toBe(true);
      expect(store.getOAuthConnection(userId, connectionId)?.status).toBe("active");
      expect(store.listUserOAuthConnections(userId)).toHaveLength(2);

      // A parallel sign-in with the same registration must not revoke the first.
      const parallelId = store.createOAuthConnection(userId, "cli_scan", now, false);
      expect(store.getOAuthConnection(userId, connectionId)?.status).toBe("active");
      expect(store.getRefreshTokenByHash(next.tokenHash)?.revokedAt).toBeUndefined();
      expect(store.getOAuthConnection(userId, otherId)?.status).toBe("active");
      expect(store.getOAuthConnection(userId, parallelId)?.status).toBe("active");
      expect(store.listUserOAuthConnections(userId)).toHaveLength(3);
    } finally {
      store.close();
    }
  });

  test("reviewer sign-ins from one registration coexist, and only the oldest past the limit go", () => {
    const store = new RemoteStore(":memory:");
    const userId = REVIEWER_DEMO_USER_ID;
    const base = Date.parse("2026-12-19T00:00:00.000Z");
    try {
      store.upsertReviewerUser(new Date(base).toISOString());
      seed(store, "cli_scan", "ChatGPT", "https://chatgpt.com/connector/oauth/scan");
      const ids = Array.from({ length: 27 }, (_, index) =>
        store.createOAuthConnection(
          userId,
          "cli_scan",
          new Date(base + index * 1000).toISOString(),
          false,
        ),
      );
      const kept = store.listUserOAuthConnections(userId).map((connection) => connection.id);
      expect(kept).toHaveLength(25);
      expect(kept).toEqual(expect.arrayContaining(ids.slice(2)));
      expect(store.getOAuthConnection(userId, ids[0] ?? "")).toBeUndefined();
      expect(store.getOAuthConnection(userId, ids[1] ?? "")).toBeUndefined();
    } finally {
      store.close();
    }
  });
});
