import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { afterEach, describe, expect, test } from "vitest";
import {
  isAccountGatedCapability,
  scopesGrantCapability,
  withoutAccountGatedCapabilities,
} from "../../src/remote/scopes.js";
import { RemoteStore } from "../../src/remote/store.js";
import type { AuditEvent, RemotePrincipal } from "../../src/remote/types.js";
import { handleShellToolsSetting } from "../../src/remote/web-dashboard-ai-connection-routes.js";

const directories: string[] = [];
const now = "2026-12-14T00:00:00.000Z";

function tempDb(): string {
  const directory = mkdtempSync(join(tmpdir(), "shell-tools-"));
  directories.push(directory);
  return join(directory, "remote.db");
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function seedAccounts(store: RemoteStore): void {
  for (const id of ["1", "2", "3"]) {
    store.upsertUser({ internalId: `github:${id}`, id, login: `user-${id}`, now });
  }
  store.insertClient({
    id: "client-row",
    clientId: "client-fixture",
    clientName: "Fixture client",
    redirectUris: ["https://example.test/callback"],
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    tokenEndpointAuthMethod: "none",
    createdAt: now,
  });
  const grant = (userId: string, scope: string) =>
    store.createRefreshToken({
      tokenHash: `hash-${userId}-${scope}`,
      familyId: `family-${userId}`,
      clientId: "client-fixture",
      userId,
      resource: "https://example.test/mcp",
      scope,
      expiresAt: "2027-01-01T00:00:00.000Z",
      createdAt: now,
    });
  grant("github:1", "agents:read shell:exec");
  grant("github:2", "agents:read status:read");
  grant("github:3", "sudo:exec");
}

describe("shell tools account setting", () => {
  test("is off for new accounts and can be turned on and off", () => {
    const store = new RemoteStore(tempDb());
    try {
      store.upsertUser({ internalId: "github:9", id: "9", login: "new-user", now });
      expect(store.isShellToolsEnabled("github:9")).toBe(false);
      expect(store.setShellToolsEnabled("github:9", true, now)).toBe(true);
      expect(store.setShellToolsEnabled("github:9", true, now)).toBe(false);
      expect(store.isShellToolsEnabled("github:9")).toBe(true);
      expect(store.setShellToolsEnabled("github:9", false, now)).toBe(true);
      expect(store.isShellToolsEnabled("github:9")).toBe(false);
    } finally {
      store.close();
    }
  });

  test("keeps shell tools for accounts that already hold an active shell grant", () => {
    const path = tempDb();
    const original = new RemoteStore(path);
    seedAccounts(original);
    original.close();
    // Simulate a database created before the setting existed.
    const raw = new DatabaseSync(path);
    raw.exec("DROP TABLE shell_tool_users");
    raw
      .prepare("UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE user_id = 'github:3'")
      .run(now);
    raw.close();

    const migrated = new RemoteStore(path);
    try {
      expect(migrated.isShellToolsEnabled("github:1")).toBe(true);
      expect(migrated.isShellToolsEnabled("github:2")).toBe(false);
      expect(migrated.isShellToolsEnabled("github:3")).toBe(false);
      // The one-time migration does not run again once the table exists.
      migrated.setShellToolsEnabled("github:1", false, now);
    } finally {
      migrated.close();
    }
    const reopened = new RemoteStore(path);
    try {
      expect(reopened.isShellToolsEnabled("github:1")).toBe(false);
    } finally {
      reopened.close();
    }
  });
});

describe("account-gated capabilities", () => {
  test("cover only command execution", () => {
    expect(isAccountGatedCapability("shell.exec")).toBe(true);
    expect(isAccountGatedCapability("sudo.exec")).toBe(true);
    expect(isAccountGatedCapability("files.write")).toBe(false);
    expect(
      withoutAccountGatedCapabilities(["agents.read", "shell.exec", "sudo.exec", "files.read"]),
    ).toEqual(["agents.read", "files.read"]);
    expect(scopesGrantCapability(["agents:read", "shell:exec"], "shell.exec")).toBe(true);
    expect(scopesGrantCapability(["agents:read"], "sudo.exec")).toBe(false);
  });
});

describe("dashboard shell tools endpoint", () => {
  function request(body: unknown): IncomingMessage {
    const stream = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage;
    stream.headers = { "content-type": "application/json" };
    return stream;
  }

  function response() {
    const captured: { status?: number; body?: unknown } = {};
    const res = {
      setHeader: () => undefined,
      writeHead(status: number) {
        captured.status = status;
        return res;
      },
      end(chunk?: string) {
        captured.body = chunk ? JSON.parse(chunk) : undefined;
      },
    } as unknown as ServerResponse;
    return { res, captured };
  }

  const principal = { userId: "github:5" } as RemotePrincipal;

  test("saves the choice, audits real changes and validates input", async () => {
    const store = new RemoteStore(tempDb());
    const events: Array<Omit<AuditEvent, "id" | "createdAt">> = [];
    const deps = {
      store,
      audit: (event: Omit<AuditEvent, "id" | "createdAt">) => events.push(event),
    };
    try {
      store.upsertUser({ internalId: "github:5", id: "5", login: "user-5", now });
      const on = response();
      await handleShellToolsSetting(deps, principal, request({ enabled: true }), on.res);
      expect(on.captured).toEqual({ status: 200, body: { shellTools: true } });
      expect(store.isShellToolsEnabled("github:5")).toBe(true);

      const again = response();
      await handleShellToolsSetting(deps, principal, request({ enabled: true }), again.res);
      expect(again.captured.status).toBe(200);
      expect(events.map((event) => event.eventType)).toEqual(["shell_tools_enabled"]);

      const invalid = response();
      await handleShellToolsSetting(deps, principal, request({ enabled: "yes" }), invalid.res);
      expect(invalid.captured.status).toBe(400);

      const anonymous = response();
      await handleShellToolsSetting(deps, undefined, request({ enabled: false }), anonymous.res);
      expect(anonymous.captured.status).toBe(401);
      expect(store.isShellToolsEnabled("github:5")).toBe(true);
    } finally {
      store.close();
    }
  });
});
