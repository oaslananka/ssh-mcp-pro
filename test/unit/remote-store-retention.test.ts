import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { RemoteStore } from "../../src/remote/store.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

const OLD = "2025-01-01T00:00:00.000Z";
const FRESH = "2026-06-20T00:00:00.000Z";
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

  function addAction(id: string, at: string): void {
    store.insertAction({
      id,
      userId: "usr",
      agentId: "agt",
      tool: "run_shell",
      capability: "shell.exec",
      status: "sent",
      issuedAt: at,
      deadline: at,
    });
  }

  test("stores what ran and how it ended, never what was asked or returned", () => {
    addAction("act", FRESH);
    const record = {
      id: "act",
      userId: "usr",
      agentId: "agt",
      tool: "run_shell" as const,
      capability: "shell.exec" as const,
      status: "completed" as const,
      issuedAt: FRESH,
      deadline: FRESH,
      completedAt: FRESH,
    };
    // A caller that passes content anyway cannot get it stored.
    const withContent = {
      ...record,
      args: { command: "secret-command" },
      result: { stdout: "secret-output" },
    };
    store.insertAction({ ...withContent, id: "act_with_content" });
    store.updateAction(withContent);

    const stored = rows("SELECT * FROM actions ORDER BY id");
    expect(stored).toHaveLength(2);
    expect(JSON.stringify(stored)).not.toContain("secret");
    expect(stored[0]).toMatchObject({
      tool: "run_shell",
      status: "completed",
      completed_at: FRESH,
      args_json: "{}",
      result_json: null,
    });
  });

  test("clears content stored by an earlier version and deletes old records", () => {
    for (const [id, at] of [
      ["old", OLD],
      ["edge", HISTORY_BEFORE],
      ["fresh", FRESH],
    ] as const) {
      addAction(id, at);
      store.run(
        "UPDATE actions SET args_json = ?, result_json = ? WHERE id = ?",
        '{"command":"secret-command"}',
        '{"stdout":"secret-output"}',
        id,
      );
      store.insertAudit({
        id: "aud_" + id,
        userId: "usr",
        eventType: "action_requested",
        severity: "info",
        metadata: {},
        createdAt: at,
      });
    }

    store.setupCounts.add("approved", new Date(OLD));
    store.setupCounts.add("approved", new Date(FRESH));

    store.pruneHistory(HISTORY_BEFORE);
    store.pruneHistory(HISTORY_BEFORE);

    expect(rows("SELECT day, step, total FROM setup_counts")).toEqual([
      { day: "2026-06-20", step: "approved", total: 1 },
    ]);

    expect(rows("SELECT id, args_json, result_json, tool FROM actions ORDER BY issued_at")).toEqual(
      [
        { id: "edge", args_json: "{}", result_json: null, tool: "run_shell" },
        { id: "fresh", args_json: "{}", result_json: null, tool: "run_shell" },
      ],
    );
    expect(store.listAudit("usr", undefined, 10).map((event) => event.id)).toEqual([
      "aud_fresh",
      "aud_edge",
    ]);
    // The cleared text is overwritten in the file, not only unlinked.
    expect(readFileSync(file).includes("secret-")).toBe(false);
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

    store.pruneUnusedOAuthClients("2026-06-01T00:00:00.000Z", new Set(["signing-in"]));

    expect(
      rows("SELECT client_id FROM oauth_clients ORDER BY client_id").map((row) => row.client_id),
    ).toEqual(["connected", "new", "revoked", "signing-in", "with-code", "with-token"]);
  });
});
