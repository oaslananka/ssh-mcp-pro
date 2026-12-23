import { describe, expect, test } from "vitest";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { renderDashboardHtml } from "../../src/remote/web-dashboard-html.js";
import { withDashboardControlPlane } from "../helpers/web-dashboard-fixture.js";

describe("hosted self-service account deletion", () => {
  test("requires a session, dashboard mutation headers, and the typed account label", async () => {
    await withDashboardControlPlane(async ({ call, addTenant, cp }) => {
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
          { origin: "http://evil.test" },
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
    await withDashboardControlPlane(async ({ call, addTenant, cp }) => {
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
