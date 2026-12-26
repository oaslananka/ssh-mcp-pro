import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { RemoteStore } from "../../src/remote/store.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

const OLD = "2025-01-01T00:00:00.000Z";
const AGING = "2026-05-01T00:00:00.000Z";
const FRESH = "2026-06-20T00:00:00.000Z";
const CONTENT_BEFORE = "2026-06-01T00:00:00.000Z";
const HISTORY_BEFORE = "2025-07-01T00:00:00.000Z";

describe("hosted record retention", () => {
  let dir: string;
  let file: string;
  let store: RemoteStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "remote-retention-"));
    file = path.join(dir, "remote.db");
    store = new RemoteStore(file);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function rows(sql: string): Array<Record<string, unknown>> {
    const db = new DatabaseSync(file);
    try {
      return db.prepare(sql).all() as Array<Record<string, unknown>>;
    } finally {
      db.close();
    }
  }

  function addClient(clientId: string, createdAt: string): void {
    store.insertClient({
      id: "row_" + clientId,
      clientId,
      clientName: clientId,
      redirectUris: ["https://example.org/callback"],
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "none",
      createdAt,
    });
  }

  test("clears command content first and deletes the whole record later", () => {
    for (const [id, at] of [
      ["old", OLD],
      ["aging", AGING],
      ["edge", CONTENT_BEFORE],
      ["fresh", FRESH],
    ] as const) {
      store.insertAction({
        id,
        userId: "usr",
        agentId: "agt",
        tool: "run_shell",
        capability: "shell.exec",
        args: { command: "secret-command-" + id },
        status: "completed",
        issuedAt: at,
        deadline: at,
        completedAt: at,
      });
      store.run("UPDATE actions SET result_json = ? WHERE id = ?", '{"stdout":"output"}', id);
      store.insertAudit({
        id: "aud_" + id,
        userId: "usr",
        eventType: "action_requested",
        severity: "info",
        metadata: {},
        createdAt: at,
      });
    }

    store.pruneHistory({ contentBefore: CONTENT_BEFORE, historyBefore: HISTORY_BEFORE });
    store.pruneHistory({ contentBefore: CONTENT_BEFORE, historyBefore: HISTORY_BEFORE });

    const output = '{"stdout":"output"}';
    expect(
      rows("SELECT id, args_json, result_json, status FROM actions ORDER BY issued_at"),
    ).toEqual([
      { id: "aging", args_json: "{}", result_json: null, status: "completed" },
      {
        id: "edge",
        args_json: '{"command":"secret-command-edge"}',
        result_json: output,
        status: "completed",
      },
      {
        id: "fresh",
        args_json: '{"command":"secret-command-fresh"}',
        result_json: output,
        status: "completed",
      },
    ]);
    expect(store.listAudit("usr", undefined, 10).map((event) => event.id)).toEqual([
      "aud_fresh",
      "aud_edge",
      "aud_aging",
    ]);
  });

  test("deletes only client registrations nobody has used", () => {
    store.upsertUser({ id: "1", login: "octo", internalId: "usr", now: OLD });
    for (const id of ["abandoned", "signing-in", "connected", "revoked", "with-token", "with-code"])
      addClient(id, OLD);
    addClient("new", FRESH);
    store.createOAuthConnection("usr", "connected", OLD);
    const revoked = store.createOAuthConnection("usr", "revoked", OLD);
    store.run("UPDATE oauth_connections SET status = 'revoked' WHERE id = ?", revoked);
    store.run(
      `INSERT INTO oauth_refresh_tokens
       (token_hash, family_id, client_id, user_id, resource, scope, expires_at, created_at)
       VALUES ('hash', 'family', 'with-token', 'usr', 'r', 's', ?, ?)`,
      FRESH,
      OLD,
    );
    store.insertAuthorizationCode({
      id: "code",
      codeHash: "code-hash",
      clientId: "with-code",
      userId: "usr",
      redirectUri: "https://example.org/callback",
      codeChallenge: "pkce",
      codeChallengeMethod: "S256",
      resource: "https://example.org/mcp",
      scope: "hosts:read",
      expiresAt: FRESH,
      createdAt: OLD,
    });

    store.pruneUnusedOAuthClients(CONTENT_BEFORE, new Set(["signing-in"]));

    expect(
      rows("SELECT client_id FROM oauth_clients ORDER BY client_id").map((row) => row.client_id),
    ).toEqual(["connected", "new", "revoked", "signing-in", "with-code", "with-token"]);
  });
});
