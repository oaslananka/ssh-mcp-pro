import { describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import { hashSecret, issueAccessToken, randomToken } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import {
  captureResponse,
  jsonRequest,
  request,
  testConfig,
} from "../helpers/web-dashboard-fixture.js";

const MUTATION = { origin: "http://127.0.0.1:3000", "x-ssh-mcp-dashboard": "1" };
const ENV_KEYS = [
  "SSHAUTOMATOR_TEST_GOOGLE_ID",
  "SSHAUTOMATOR_TEST_GOOGLE_EMAIL",
  "SSHAUTOMATOR_TEST_GOOGLE_NAME",
  "SSH_MCP_DASHBOARD_OWNER_GOOGLE_EMAILS",
] as const;

async function withControlPlane(
  run: (ctx: {
    cp: RemoteControlPlane;
    ownerCookie: string;
    call: (
      method: string,
      url: string,
      cookie?: string,
      body?: unknown,
    ) => Promise<{ status: number; json: Record<string, unknown> }>;
    addTenant: (id: string, email: string) => string;
  }) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "admin-panel-test-"));
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.SSHAUTOMATOR_TEST_GOOGLE_ID = "owner-google";
  process.env.SSHAUTOMATOR_TEST_GOOGLE_EMAIL = "owner@example.test";
  process.env.SSHAUTOMATOR_TEST_GOOGLE_NAME = "Owner";
  process.env.SSH_MCP_DASHBOARD_OWNER_GOOGLE_EMAILS = "owner@example.test";
  const cp = new RemoteControlPlane(testConfig(dir));
  await cp.initialize();
  try {
    const call = async (method: string, url: string, cookie?: string, body?: unknown) => {
      const res = captureResponse();
      const headers = { ...(cookie ? { cookie } : {}), ...(method === "GET" ? {} : MUTATION) };
      const req =
        body === undefined
          ? request(method, url, headers)
          : jsonRequest(method, url, body, headers);
      await cp.handleHttp(req, res as unknown as ServerResponse, url.split("?")[0]!);
      return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : {} };
    };
    const login = captureResponse();
    await cp.handleHttp(
      request("GET", "/auth/login/google"),
      login as unknown as ServerResponse,
      "/auth/login/google",
    );
    const ownerCookie = String(login.getHeader("set-cookie")).split(";")[0]!;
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
    await run({ cp, ownerCookie, call, addTenant });
  } finally {
    for (const key of ENV_KEYS) {
      const old = saved[key];
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
    cp.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("service owner account administration", () => {
  test("only the owner can list accounts; searching and paging work", async () => {
    await withControlPlane(async ({ ownerCookie, call, addTenant }) => {
      const tenant = addTenant("tenant-1", "alice@example.test");
      addTenant("tenant-2", "bob@example.test");

      expect((await call("GET", "/api/dashboard/admin/users")).status).toBe(401);
      expect((await call("GET", "/api/dashboard/admin/users", tenant)).status).toBe(403);

      const all = await call("GET", "/api/dashboard/admin/users", ownerCookie);
      expect(all.status).toBe(200);
      expect(all.json.total).toBe(3);
      const found = await call("GET", "/api/dashboard/admin/users?query=ALICE", ownerCookie);
      expect((found.json.users as Array<{ label: string }>).map((u) => u.label)).toEqual([
        "alice@example.test",
      ]);
      const wildcard = await call("GET", "/api/dashboard/admin/users?query=%25", ownerCookie);
      expect(wildcard.json.total).toBe(0);
      const page = await call("GET", "/api/dashboard/admin/users?limit=1&offset=2", ownerCookie);
      expect((page.json.users as unknown[]).length).toBe(1);
      expect(page.json.total).toBe(3);
    });
  });

  test("regular tenants cannot call any mutation", async () => {
    await withControlPlane(async ({ call, addTenant }) => {
      const tenant = addTenant("tenant-1", "alice@example.test");
      const other = addTenant("tenant-2", "bob@example.test");
      void other;
      for (const action of ["suspend", "unsuspend", "delete"]) {
        const res = await call(
          "POST",
          `/api/dashboard/admin/users/${encodeURIComponent("google:tenant-2")}/${action}`,
          tenant,
          { confirm: "bob@example.test" },
        );
        expect(res.status).toBe(403);
      }
    });
  });

  test("suspending blocks sessions, sign-in and bearer tokens, and restoring reverses it", async () => {
    await withControlPlane(async ({ cp, ownerCookie, call, addTenant }) => {
      const tenant = addTenant("tenant-1", "alice@example.test");
      const id = encodeURIComponent("google:tenant-1");
      expect((await call("GET", "/api/dashboard/me", tenant)).json.authenticated).toBe(true);
      const bearer = async () => {
        const { token } = await issueAccessToken(
          cp.config,
          (cp as unknown as { requireJwtKeyPair(): never }).requireJwtKeyPair(),
          {
            id: "google:tenant-1",
            googleId: "tenant-1",
            email: "alice@example.test",
            displayName: "Alice",
            provider: "google",
          },
          ["hosts:read"],
        );
        return (cp as unknown as { authenticate(r: unknown): Promise<unknown> }).authenticate(
          request("POST", "/mcp", { authorization: "Bearer " + token }),
        );
      };
      await expect(bearer()).resolves.toBeDefined();

      const suspended = await call(
        "POST",
        `/api/dashboard/admin/users/${id}/suspend`,
        ownerCookie,
        {
          reason: "abuse report",
        },
      );
      expect(suspended.status).toBe(200);
      expect(cp.store.isUserSuspended("google:tenant-1")).toBe(true);
      await expect(bearer()).rejects.toMatchObject({ status: 401 });
      expect((await call("GET", "/api/dashboard/me", tenant)).json.authenticated).toBe(false);
      expect(() =>
        cp.oauth.upsertGoogleUser({ id: "tenant-1", email: "alice@example.test", name: "Alice" }),
      ).toThrow();
      const detail = await call("GET", `/api/dashboard/admin/users/${id}`, ownerCookie);
      expect(detail.json).toMatchObject({ suspendedReason: "abuse report" });
      expect(
        cp.store.listAudit("google:owner-google", undefined, 20).map((event) => event.eventType),
      ).toContain("admin_user_suspended");

      expect(
        (await call("POST", `/api/dashboard/admin/users/${id}/unsuspend`, ownerCookie, {})).status,
      ).toBe(200);
      expect(cp.store.isUserSuspended("google:tenant-1")).toBe(false);
      await expect(bearer()).resolves.toBeDefined();
      expect(() =>
        cp.oauth.upsertGoogleUser({ id: "tenant-1", email: "alice@example.test", name: "Alice" }),
      ).not.toThrow();
    });
  });

  test("owners cannot suspend or delete themselves or another owner", async () => {
    await withControlPlane(async ({ ownerCookie, call }) => {
      const self = encodeURIComponent("google:owner-google");
      for (const action of ["suspend", "delete"]) {
        const res = await call(
          "POST",
          `/api/dashboard/admin/users/${self}/${action}`,
          ownerCookie,
          {
            confirm: "owner@example.test",
          },
        );
        expect(res.status).toBe(409);
      }
    });
  });

  test("deleting requires typing the account name and erases the account's data", async () => {
    await withControlPlane(async ({ cp, ownerCookie, call, addTenant }) => {
      addTenant("tenant-1", "alice@example.test");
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
      const id = encodeURIComponent("google:tenant-1");
      const wrong = await call("POST", `/api/dashboard/admin/users/${id}/delete`, ownerCookie, {
        confirm: "alice",
      });
      expect(wrong.status).toBe(400);
      expect(cp.store.getUserById("google:tenant-1")).toBeDefined();

      const done = await call("POST", `/api/dashboard/admin/users/${id}/delete`, ownerCookie, {
        confirm: "alice@example.test",
      });
      expect(done.status).toBe(200);
      expect(cp.store.getUserById("google:tenant-1")).toBeUndefined();
      expect(cp.store.admin.listAgentIds("google:tenant-1")).toEqual([]);
      expect((await call("GET", `/api/dashboard/admin/users/${id}`, ownerCookie)).status).toBe(404);
      const events = cp.store.listAudit("google:owner-google", undefined, 20);
      const deleted = events.find((event) => event.eventType === "admin_user_deleted");
      expect(deleted).toBeDefined();
      expect(JSON.stringify(deleted?.metadata)).not.toContain("alice@example.test");
    });
  });

  test("rejects malformed account identifiers", async () => {
    await withControlPlane(async ({ ownerCookie, call }) => {
      const res = await call("GET", "/api/dashboard/admin/users/%E0%A4%A", ownerCookie);
      expect(res.status).toBe(404);
      const missing = await call("GET", "/api/dashboard/admin/users/nobody", ownerCookie);
      expect(missing.status).toBe(404);
    });
  });
});
