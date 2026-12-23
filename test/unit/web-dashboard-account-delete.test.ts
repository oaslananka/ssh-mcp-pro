import { describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import { hashSecret, randomToken } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { renderDashboardHtml } from "../../src/remote/web-dashboard-html.js";
import {
  captureResponse,
  jsonRequest,
  request,
  testConfig,
} from "../helpers/web-dashboard-fixture.js";

const MUTATION = { origin: "http://127.0.0.1:3000", "x-ssh-mcp-dashboard": "1" };

async function withControlPlane(
  run: (ctx: {
    cp: RemoteControlPlane;
    call: (
      method: string,
      url: string,
      cookie?: string,
      body?: unknown,
      headers?: Record<string, string>,
    ) => Promise<{
      status: number;
      json: Record<string, unknown>;
      cookie: string | string[] | undefined;
    }>;
    addTenant: (id: string, email: string) => string;
  }) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "account-delete-test-"));
  const cp = new RemoteControlPlane(testConfig(dir));
  await cp.initialize();
  try {
    const call = async (
      method: string,
      url: string,
      cookie?: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      const res = captureResponse();
      const requestHeaders = {
        ...(cookie ? { cookie } : {}),
        ...(method === "GET" ? {} : MUTATION),
        ...headers,
      };
      const req =
        body === undefined
          ? request(method, url, requestHeaders)
          : jsonRequest(method, url, body, requestHeaders);
      await cp.handleHttp(req, res as unknown as ServerResponse, url.split("?")[0]!);
      return {
        status: res.statusCode,
        json: res.body ? JSON.parse(res.body) : {},
        cookie: res.headers.get("set-cookie"),
      };
    };
    const addTenant = (id: string, email: string): string => {
      const now = new Date().toISOString();
      cp.store.upsertGoogleUser({ id, email, name: email, internalId: `google:${id}`, now });
      const token = randomToken(32);
      cp.store.createDashboardSession(
        hashSecret(token),
        `google:${id}`,
        new Date(Date.now() + 60_000).toISOString(),
        now,
      );
      return `ssh_mcp_web_session=${token}`;
    };
    await run({ cp, call, addTenant });
  } finally {
    cp.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("hosted self-service account deletion", () => {
  test("requires a session, dashboard mutation headers, and the typed account label", async () => {
    await withControlPlane(async ({ call, addTenant, cp }) => {
      const tenant = addTenant("tenant-1", "alice@example.test");
      expect(
        (
          await call("POST", "/api/dashboard/account/delete", undefined, {
            confirm: "alice@example.test",
          })
        ).status,
      ).toBe(401);
      await expect(
        call(
          "POST",
          "/api/dashboard/account/delete",
          tenant,
          { confirm: "alice@example.test" },
          {
            origin: "http://evil.test",
          },
        ),
      ).rejects.toThrow("Cross-site dashboard mutation is not allowed");
      const wrong = await call("POST", "/api/dashboard/account/delete", tenant, {
        confirm: "alice",
      });
      expect(wrong.status).toBe(400);
      expect(cp.store.getUserById("google:tenant-1")).toBeDefined();
    });
  });

  test("erases only the signed-in account and clears the dashboard session", async () => {
    await withControlPlane(async ({ call, addTenant, cp }) => {
      const alice = addTenant("tenant-1", "alice@example.test");
      addTenant("tenant-2", "bob@example.test");
      const policy = createAgentPolicy("read-only");
      const now = new Date().toISOString();
      cp.store.insertAgent({
        id: "agt_alice",
        userId: "google:tenant-1",
        alias: "alice-laptop",
        status: "offline",
        profile: policy.profile,
        policy,
        policyVersion: policy.version,
        createdAt: now,
        updatedAt: now,
      });

      const me = await call("GET", "/api/dashboard/me", alice);
      expect(me.json).toMatchObject({
        authenticated: true,
        user: { accountLabel: "alice@example.test" },
      });

      const done = await call("POST", "/api/dashboard/account/delete", alice, {
        confirm: "alice@example.test",
      });
      expect(done.status).toBe(200);
      expect(done.json).toEqual({ deleted: true });
      expect(String(done.cookie)).toContain("Max-Age=0");
      expect(cp.store.getUserById("google:tenant-1")).toBeUndefined();
      expect(cp.store.admin.listAgentIds("google:tenant-1")).toEqual([]);
      expect(cp.store.getUserById("google:tenant-2")).toBeDefined();
      expect((await call("GET", "/api/dashboard/me", alice)).json.authenticated).toBe(false);

      const deleted = cp.store
        .listAudit("google:tenant-1", undefined, 20)
        .find((event) => event.eventType === "user_self_deleted");
      expect(deleted).toBeDefined();
      expect(JSON.stringify(deleted?.metadata)).not.toContain("alice@example.test");
    });
  });

  test("renders the usage-tab confirmation form for a signed-in account", () => {
    const html = renderDashboardHtml(
      Buffer.from(
        JSON.stringify({
          id: "google:tenant-1",
          displayName: "Alice",
          email: "alice@example.test",
          provider: "google",
          accountLabel: "alice@example.test",
        }),
      ).toString("base64"),
      JSON.stringify("https://example.test/mcp"),
      JSON.stringify("https://example.test"),
    );
    expect(html).toContain("function renderAccountDeleteCard()");
    expect(html).toContain("/api/dashboard/account/delete");
    expect(html).toContain("Delete this account");
  });
});
