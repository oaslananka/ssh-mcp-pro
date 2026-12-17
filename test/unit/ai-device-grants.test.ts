import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { RemoteStore } from "../../src/remote/store.js";
import { hashSecret, randomToken } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";

describe("AI connection device access", () => {
  test("migrates existing token tables in place without deleting historical grants", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-ai-grants-upgrade-"));
    const dbPath = path.join(dir, "existing.db");
    const sqlite = new DatabaseSync(dbPath);
    try {
      sqlite.exec(
        "CREATE TABLE oauth_authorization_codes (" +
          "id TEXT, code_hash TEXT, client_id TEXT, user_id TEXT, redirect_uri TEXT, " +
          "code_challenge TEXT, code_challenge_method TEXT, resource TEXT, scope TEXT, " +
          "expires_at TEXT, used_at TEXT, created_at TEXT);" +
          "CREATE TABLE oauth_refresh_tokens (" +
          "token_hash TEXT, family_id TEXT, client_id TEXT, user_id TEXT, resource TEXT, " +
          "scope TEXT, expires_at TEXT, used_at TEXT, revoked_at TEXT, created_at TEXT);",
      );
      sqlite
        .prepare("INSERT INTO oauth_refresh_tokens VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(
          "hash_previous",
          "fam",
          "cli_old",
          "github:1",
          "https://x.test/mcp",
          "agents:read",
          "2027-01-01T00:00:00Z",
          null,
          null,
          "2026-01-01T00:00:00Z",
        );
    } finally {
      sqlite.close();
    }
    const store = new RemoteStore(dbPath);
    try {
      const readOnly = new DatabaseSync(dbPath, { readOnly: true });
      try {
        for (const table of ["oauth_authorization_codes", "oauth_refresh_tokens"]) {
          expect(readOnly.prepare("PRAGMA table_info(" + table + ")").all()).toEqual(
            expect.arrayContaining([expect.objectContaining({ name: "connection_id" })]),
          );
        }
        expect(
          readOnly.prepare("SELECT COUNT(*) AS count FROM oauth_refresh_tokens").get(),
        ).toMatchObject({ count: 1 });
        expect(readOnly.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        readOnly.close();
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("invalidates old unbound refresh grants when first enabling visibility controls", () => {
    const store = new RemoteStore(":memory:");
    const now = new Date().toISOString();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    try {
      store.upsertUser({ internalId: "github:1", id: "1", login: "alice", now });
      store.insertClient({
        id: "row_legacy",
        clientId: "cli_legacy",
        clientName: "Old AI",
        redirectUris: ["https://example.test/cb"],
        grantTypes: ["authorization_code", "refresh_token"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: now,
      });
      const legacySecret = randomToken(32);
      store.createRefreshToken({
        tokenHash: hashSecret(legacySecret),
        familyId: "legacy_family",
        clientId: "cli_legacy",
        userId: "github:1",
        resource: "https://example.test/mcp",
        scope: "hosts:read",
        createdAt: now,
        expiresAt: future,
      });
      const connectionId = store.createOAuthConnection("github:1", "cli_legacy", now);
      expect(store.getRefreshTokenByHash(hashSecret(legacySecret))?.revokedAt).toBeUndefined();
      store.setOAuthConnectionDevices("github:1", connectionId, [], now);
      expect(store.getRefreshTokenByHash(hashSecret(legacySecret))?.revokedAt).toBe(now);
    } finally {
      store.close();
    }
  });

  test("migrates existing device grants in place and persists revision across reopen", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-grant-revision-"));
    const dbPath = path.join(dir, "legacy.db");
    const now = new Date().toISOString();
    let store: RemoteStore | undefined;
    try {
      store = new RemoteStore(dbPath);
      store.upsertUser({ internalId: "github:1", id: "1", login: "fixture", now });
      store.insertClient({
        id: "client_row",
        clientId: "cli_fixture",
        clientName: "Fixture",
        redirectUris: ["https://example.test/cb"],
        grantTypes: ["authorization_code", "refresh_token"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: now,
      });
      const policy = createAgentPolicy("read-only");
      store.insertAgent({
        id: "agt_fixture",
        alias: "fixture",
        userId: "github:1",
        status: "offline",
        profile: policy.profile,
        policy,
        policyVersion: policy.version,
        createdAt: now,
        updatedAt: now,
      });
      const id = store.createOAuthConnection("github:1", "cli_fixture", now);
      store.setOAuthConnectionDevices("github:1", id, ["agt_fixture"], now);
      store.close();
      store = undefined;
      const legacy = new DatabaseSync(dbPath);
      try {
        legacy.exec("ALTER TABLE oauth_connections DROP COLUMN device_grant_revision");
      } finally {
        legacy.close();
      }
      store = new RemoteStore(dbPath);
      expect(store.listGrantedDevices("github:1", id)).toEqual(["agt_fixture"]);
      expect(store.getOAuthConnection("github:1", id)?.status).toBe("active");
      expect(store.getDeviceGrantRevision("github:1", id, "agt_fixture")).toBe(0);
      expect(store.getDeviceGrantRevision("github:2", id, "agt_fixture")).toBeUndefined();
      expect(() =>
        store!.setOAuthConnectionDevices("github:1", id, ["agt_missing"], now),
      ).toThrow();
      expect(store.getDeviceGrantRevision("github:1", id, "agt_fixture")).toBe(0);
      store.setOAuthConnectionDevices("github:1", id, ["agt_fixture"], now);
      expect(store.getDeviceGrantRevision("github:1", id, "agt_fixture")).toBe(1);
      store.close();
      store = undefined;
      store = new RemoteStore(dbPath);
      expect(store.getDeviceGrantRevision("github:1", id, "agt_fixture")).toBe(1);
      store.setOAuthConnectionDevices("github:1", id, [], now);
      expect(store.getDeviceGrantRevision("github:1", id, "agt_fixture")).toBeUndefined();
      store.setOAuthConnectionDevices("github:1", id, ["agt_fixture"], now);
      expect(store.getDeviceGrantRevision("github:1", id, "agt_fixture")).toBe(3);
      store.revokeOAuthConnection("github:1", id, now);
      expect(store.getDeviceGrantRevision("github:1", id, "agt_fixture")).toBeUndefined();
    } finally {
      store?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("all-devices grants cover later devices of the same account only", () => {
    const store = new RemoteStore(":memory:");
    const now = new Date().toISOString();
    const policy = createAgentPolicy("read-only");
    const agent = (id: string, userId: string, status: "offline" | "revoked" = "offline") => ({
      id,
      alias: id,
      userId,
      status,
      profile: policy.profile,
      policy,
      policyVersion: policy.version,
      createdAt: now,
      updatedAt: now,
    });
    try {
      store.upsertUser({ internalId: "github:1", id: "1", login: "alpha", now });
      store.upsertUser({ internalId: "github:2", id: "2", login: "beta", now });
      store.insertClient({
        id: "client_row",
        clientId: "cli_all",
        clientName: "Claude",
        redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
        grantTypes: ["authorization_code", "refresh_token"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: now,
      });
      for (const [clientId, clientName] of [
        ["cli_current", "Claude Code"],
        ["cli_explicit", "Gemini"],
      ] as const) {
        store.insertClient({
          id: "row_" + clientId,
          clientId,
          clientName,
          redirectUris: ["https://" + clientId + ".example.test/callback"],
          grantTypes: ["authorization_code", "refresh_token"],
          responseTypes: ["code"],
          tokenEndpointAuthMethod: "none",
          createdAt: now,
        });
      }
      store.insertAgent(agent("agt_first", "github:1"));
      store.insertAgent(agent("agt_foreign", "github:2"));
      const all = store.createOAuthConnection("github:1", "cli_all", now, true);
      expect(store.listGrantedDevices("github:1", all)).toEqual(["agt_first"]);
      expect(store.getDeviceGrantRevision("github:1", all, "agt_first")).toBe(0);
      // A current-only connection receives the account-owned snapshot, not future devices.
      const current = store.createOAuthConnection("github:1", "cli_current", now, "current");
      expect(store.listGrantedDevices("github:1", current)).toEqual(["agt_first"]);
      expect(store.getDeviceGrantRevision("github:1", current, "agt_first")).toBe(0);
      expect(store.isDeviceGranted("github:1", current, "agt_foreign")).toBe(false);
      // A device enrolled later is covered without another selection.
      store.insertAgent(agent("agt_later", "github:1"));
      expect(store.isDeviceGranted("github:1", all, "agt_later")).toBe(true);
      expect(store.isDeviceGranted("github:1", current, "agt_later")).toBe(false);
      expect(store.isDeviceGranted("github:1", all, "agt_foreign")).toBe(false);
      expect(
        store.listUserOAuthConnections("github:1").find((entry) => entry.id === all),
      ).toMatchObject({
        id: all,
        allDevices: true,
        deviceIds: ["agt_first", "agt_later"],
      });
      store.updateAgent(agent("agt_later", "github:1", "revoked"));
      expect(store.isDeviceGranted("github:1", all, "agt_later")).toBe(false);

      // Switching to an explicit list ends the all-devices grant and advances the revision.
      store.setOAuthConnectionDevices("github:1", all, ["agt_first"], now);
      expect(
        store.listUserOAuthConnections("github:1").find((entry) => entry.id === all)?.allDevices,
      ).toBe(false);
      expect(store.getDeviceGrantRevision("github:1", all, "agt_first")).toBe(1);
      store.insertAgent(agent("agt_newest", "github:1"));
      expect(store.isDeviceGranted("github:1", all, "agt_newest")).toBe(false);

      // Switching back covers every device again, with a new revision.
      const explicit = store.createOAuthConnection("github:1", "cli_explicit", now);
      expect(store.listGrantedDevices("github:1", explicit)).toEqual([]);
      store.setOAuthConnectionDevices("github:1", explicit, "all", now);
      expect(store.listGrantedDevices("github:1", explicit)).toEqual(["agt_first", "agt_newest"]);
      expect(store.getDeviceGrantRevision("github:1", explicit, "agt_newest")).toBe(1);
      expect(store.isStrictVisibilityEnabled("github:1")).toBe(true);
      expect(() => store.setOAuthConnectionDevices("github:2", explicit, "all", now)).toThrow();
      store.revokeOAuthConnection("github:1", explicit, now);
      expect(store.isDeviceGranted("github:1", explicit, "agt_first")).toBe(false);
    } finally {
      store.close();
    }
  });

  test("starts with no devices and cannot select another owner's device", () => {
    const store = new RemoteStore(":memory:");
    const now = new Date().toISOString();
    const policy = createAgentPolicy("read-only");
    try {
      for (const [id, login] of [
        ["github:1", "alpha"],
        ["github:2", "beta"],
      ]) {
        store.upsertUser({ internalId: id, id: id.split(":")[1]!, login, now });
      }
      store.insertClient({
        id: "client_row",
        clientId: "cli_test",
        clientName: "Example",
        redirectUris: ["https://example.test/callback"],
        grantTypes: ["authorization_code", "refresh_token"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: now,
      });
      store.insertClient({
        id: "client_row_2",
        clientId: "cli_test_2",
        clientName: "Another Example",
        redirectUris: ["https://another.example.test/callback"],
        grantTypes: ["authorization_code", "refresh_token"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: now,
      });
      for (const [userId, id, alias] of [
        ["github:1", "agt_one", "one"],
        ["github:2", "agt_other", "other"],
      ]) {
        store.insertAgent({
          id,
          alias,
          userId,
          status: "offline",
          profile: policy.profile,
          policy,
          policyVersion: policy.version,
          createdAt: now,
          updatedAt: now,
        });
      }
      const one = store.createOAuthConnection("github:1", "cli_test", now);
      // Different AI clients keep independently scoped connections.
      const sameApp = store.createOAuthConnection("github:1", "cli_test_2", now);
      const other = store.createOAuthConnection("github:2", "cli_test", now);
      expect(sameApp).not.toBe(one);
      expect(store.listGrantedDevices("github:1", one)).toEqual([]);
      expect(store.isDeviceGranted("github:1", one, "agt_one")).toBe(false);
      expect(() => store.setOAuthConnectionDevices("github:1", one, ["agt_other"], now)).toThrow();
      expect(store.isStrictVisibilityEnabled("github:1")).toBe(false);
      store.setOAuthConnectionDevices("github:1", one, ["agt_one"], now);
      expect(store.isStrictVisibilityEnabled("github:1")).toBe(true);
      expect(store.isDeviceGranted("github:1", sameApp, "agt_one")).toBe(false);
      store.setOAuthConnectionDevices("github:1", sameApp, ["agt_one"], now);
      expect(store.isDeviceGranted("github:1", sameApp, "agt_one")).toBe(true);
      expect(store.listGrantedDevices("github:1", one)).toEqual(["agt_one"]);
      expect(store.isDeviceGranted("github:1", one, "agt_other")).toBe(false);
      expect(store.isDeviceGranted("github:2", other, "agt_one")).toBe(false);
      // Device removal/revocation never leaves a displayable or usable stale grant.
      const revoke = {
        id: "agt_one",
        alias: "one",
        userId: "github:1",
        status: "revoked" as const,
        profile: policy.profile,
        policy,
        policyVersion: policy.version,
        createdAt: now,
        updatedAt: now,
      };
      store.updateAgent(revoke);
      expect(store.listGrantedDevices("github:1", one)).toEqual([]);
      expect(store.isDeviceGranted("github:1", one, "agt_one")).toBe(false);
      expect(() => store.setOAuthConnectionDevices("github:2", one, [], now)).toThrow();
      store.revokeOAuthConnection("github:1", one, now);
      expect(store.isDeviceGranted("github:1", one, "agt_one")).toBe(false);
      expect(store.getOAuthConnection("github:1", sameApp)?.status).toBe("active");
    } finally {
      store.close();
    }
  });
});
