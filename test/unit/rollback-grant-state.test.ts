import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { RemoteStore } from "../../src/remote/store.js";
import { createAgentPolicy } from "../../src/remote/policy.js";

function withFixture(run: (store: RemoteStore, dbPath: string, now: string) => void) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ssh-rollback-grants-"));
  const dbPath = path.join(root, "fixture.db");
  const now = new Date().toISOString();
  const store = new RemoteStore(dbPath);
  try {
    store.upsertUser({ internalId: "github:1", id: "1", login: "fixture", now });
    // Connections of the same client supersede each other, so each connection gets its own client.
    for (const clientId of ["cli_fixture", "cli_fixture_b", "cli_fixture_c"]) {
      store.insertClient({
        id: `${clientId}_row`,
        clientId,
        clientName: `Fixture ${clientId}`,
        redirectUris: [`https://${clientId}.example.test/callback`],
        grantTypes: ["authorization_code", "refresh_token"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: now,
      });
    }
    const policy = createAgentPolicy("read-only");
    for (const id of ["agt_previous", "agt_current"]) {
      store.insertAgent({
        id,
        alias: id,
        userId: "github:1",
        status: "offline",
        profile: policy.profile,
        policy,
        policyVersion: policy.version,
        createdAt: now,
        updatedAt: now,
      });
    }
    run(store, dbPath, now);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function standaloneRows(dbPath: string, connectionId: string) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare("SELECT agent_id FROM oauth_connection_devices WHERE connection_id = ?")
      .all(connectionId)
      .map((row) => row.agent_id);
  } finally {
    db.close();
  }
}

describe("rollback-safe grant state", () => {
  test("profile attachment discards superseded standalone grants and preserves effective access", () => {
    withFixture((store, dbPath, now) => {
      const id = store.createOAuthConnection("github:1", "cli_fixture", now, {
        deviceIds: ["agt_previous"],
      });
      const profile = store.oauthProfiles.createProfile(
        "github:1",
        "Fixture",
        ["agt_current"],
        now,
      );
      store.oauthProfiles.assignConnectionProfile("github:1", id, profile.id, now);
      expect(store.listGrantedDevices("github:1", id)).toEqual(["agt_current"]);
      expect(standaloneRows(dbPath, id)).toEqual([]);
      store.oauthProfiles.assignConnectionProfile("github:1", id, null, now);
      expect(standaloneRows(dbPath, id)).toEqual(["agt_current"]);
    });
  });

  test("startup cleans preexisting shadow grants without widening access or changing independent grants", () => {
    withFixture((store, dbPath, now) => {
      const independent = store.createOAuthConnection("github:1", "cli_fixture", now, {
        deviceIds: ["agt_previous"],
      });
      const id = store.createOAuthConnection("github:1", "cli_fixture_b", now);
      const all = store.createOAuthConnection("github:1", "cli_fixture_c", now, true);
      const profile = store.oauthProfiles.createProfile(
        "github:1",
        "Fixture",
        ["agt_current"],
        now,
      );
      store.oauthProfiles.assignConnectionProfile("github:1", id, profile.id, now);
      const revision = store.getDeviceGrantRevision("github:1", id, "agt_current");
      const legacy = new DatabaseSync(dbPath);
      try {
        for (const connection of [id, all]) {
          legacy
            .prepare("INSERT INTO oauth_connection_devices (connection_id, agent_id) VALUES (?, ?)")
            .run(connection, "agt_previous");
        }
        legacy.prepare("UPDATE oauth_connections SET all_devices = 1 WHERE id = ?").run(id);
      } finally {
        legacy.close();
      }
      const reopened = new RemoteStore(dbPath);
      try {
        expect(reopened.listGrantedDevices("github:1", id)).toEqual(["agt_current"]);
        expect(reopened.getDeviceGrantRevision("github:1", id, "agt_current")).toBe(revision);
        expect(standaloneRows(dbPath, id)).toEqual([]);
        expect(standaloneRows(dbPath, all)).toEqual([]);
        expect(standaloneRows(dbPath, independent)).toEqual(["agt_previous"]);
        expect(reopened.listGrantedDevices("github:1", all)).toEqual([
          "agt_current",
          "agt_previous",
        ]);
      } finally {
        reopened.close();
      }
    });
  });
});
