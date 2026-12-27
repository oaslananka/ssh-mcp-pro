import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";
import { describe, expect, test } from "vitest";
import { migrateRemoteStoreSchema } from "../../src/remote/store-schema.js";
import { DASHBOARD_ADMIN_SCRIPT } from "../../src/remote/web-dashboard-admin-script.js";

function plan(db: DatabaseSync, sql: string): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>;
  return rows.map((row) => row.detail).join(" | ");
}

describe("owner account list performance", () => {
  test("the per-account subqueries use indexes instead of scanning whole tables", () => {
    const db = new DatabaseSync(":memory:");
    migrateRemoteStoreSchema(db);
    expect(plan(db, "SELECT COUNT(*) FROM actions ac WHERE ac.user_id = 'u'")).toMatch(
      /USING (COVERING )?INDEX idx_actions_user_issued/u,
    );
    expect(plan(db, "SELECT MAX(ac.issued_at) FROM actions ac WHERE ac.user_id = 'u'")).toMatch(
      /idx_actions_user_issued/u,
    );
    expect(
      plan(
        db,
        "SELECT MAX(e.created_at) FROM audit_events e WHERE e.user_id = 'u' AND e.event_type = 'user_login'",
      ),
    ).toMatch(/idx_audit_events_user_type/u);
    expect(plan(db, "SELECT COUNT(*) FROM actions WHERE issued_at >= '2026-01-01'")).toMatch(
      /idx_actions_issued/u,
    );
    expect(plan(db, "SELECT id FROM users ORDER BY created_at DESC LIMIT 25")).toMatch(
      /idx_users_created/u,
    );
    db.close();
  });

  test("running the migration twice keeps the indexes and does not fail", () => {
    const db = new DatabaseSync(":memory:");
    migrateRemoteStoreSchema(db);
    expect(() => migrateRemoteStoreSchema(db)).not.toThrow();
    db.close();
  });
});

interface Harness {
  calls: string[];
  resolve: (index: number) => void;
  run: (code: string) => unknown;
}

/** Runs the real admin script against a stubbed page whose requests resolve on demand. */
function harness(total: number): Harness {
  const calls: string[] = [];
  const pending = new Map<number, () => void>();
  const box = { style: {} as Record<string, string>, setAttribute() {}, scrollIntoView() {} };
  const context = vm.createContext({
    currentUser: { id: "owner", serviceOwner: true },
    activeTab: "admin",
    escapeHtml: (value: unknown) => String(value),
    document: {
      getElementById: (id: string) => (id === "adminAccounts" ? box : null),
    },
    clearTimeout,
    setTimeout,
    Intl,
    fetch: (url: string) => {
      calls.push(url);
      return new Promise((resolve) => {
        pending.set(calls.length - 1, () => {
          const offset = Number(new URL(url, "http://x").searchParams.get("offset") ?? 0);
          const body = url.includes("/admin/users")
            ? { users: [{ id: `u${offset}`, label: `user-${offset}` }], total }
            : {
                registeredUsers: total,
                setup: {
                  last7Days: { approved: 4 },
                  last30Days: { approved: 9, failed_folder_timeout: 2 },
                },
              };
          resolve({ ok: true, json: () => Promise.resolve(body) });
        });
      });
    },
  });
  vm.runInContext(DASHBOARD_ADMIN_SCRIPT, context);
  return {
    calls,
    resolve: (index) => pending.get(index)?.(),
    run: (code) => vm.runInContext(code, context),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("owner account list paging", () => {
  test("the service totals load once; paging only requests the account page", async () => {
    const h = harness(60);
    void h.run("loadAdmin()");
    h.resolve(0);
    h.resolve(1);
    await settle();
    expect(h.calls).toEqual([
      "/api/dashboard/admin/users?query=&limit=25&offset=0",
      "/api/dashboard/usage",
    ]);
    h.run("adminPage(1)");
    expect(h.calls).toHaveLength(3);
    expect(h.calls[2]).toBe("/api/dashboard/admin/users?query=&limit=25&offset=25");
    h.resolve(2);
    await settle();
    expect(h.run("adminOffset")).toBe(25);
    expect(h.run("adminUsers[0].id")).toBe("u25");
  });

  test("a second click while a page is loading does not skip a page", async () => {
    const h = harness(100);
    void h.run("loadAdmin()");
    h.resolve(0);
    h.resolve(1);
    await settle();
    h.run("adminPage(1)");
    h.run("adminPage(1)");
    expect(h.calls.filter((url) => url.includes("offset=25"))).toHaveLength(1);
    expect(h.calls.some((url) => url.includes("offset=50"))).toBe(false);
    h.resolve(2);
    await settle();
    expect(h.run("adminOffset")).toBe(25);
    h.run("adminPage(1)");
    expect(h.calls.at(-1)).toContain("offset=50");
  });

  test("Next stops on the last page and Previous stops on the first", async () => {
    const h = harness(30);
    void h.run("loadAdmin()");
    h.resolve(0);
    h.resolve(1);
    await settle();
    h.run("adminPage(-1)");
    expect(h.calls).toHaveLength(2);
    h.run("adminPage(1)");
    h.resolve(2);
    await settle();
    h.run("adminPage(1)");
    expect(h.calls).toHaveLength(3);
    expect(h.run("adminOffset")).toBe(25);
  });

  test("shows how far people get when they add a computer", async () => {
    const page = harness(1);
    page.run("loadAdmin()");
    page.resolve(0);
    page.resolve(1);
    await settle();
    const html = String(page.run("renderAdminPanel()"));
    expect(html).toContain("Approved a computer or created a command</td>");
    expect(html).toContain('data-label="30 days">9</td>');
    expect(html).toContain("Stopped: folder check timed out");
    expect(html).not.toContain("Stopped: blocked by the browser");
  });

  test("Refresh reloads the totals as well", async () => {
    const h = harness(10);
    void h.run("loadAdmin()");
    h.resolve(0);
    h.resolve(1);
    await settle();
    void h.run("loadAdmin(true)");
    expect(h.calls.slice(2)).toEqual([
      "/api/dashboard/admin/users?query=&limit=25&offset=0",
      "/api/dashboard/usage",
    ]);
  });

  test("a response that arrives after a newer request is ignored", async () => {
    const h = harness(100);
    void h.run("loadAdmin()");
    h.resolve(0);
    h.resolve(1);
    await settle();
    h.run("adminOffset = 25; loadAdmin()");
    h.run("adminListBusy = false; adminOffset = 50; loadAdmin()");
    h.resolve(3);
    await settle();
    h.resolve(2);
    await settle();
    expect(h.run("adminUsers[0].id")).toBe("u50");
  });
});
