import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Script, createContext } from "node:vm";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  AccountPlans,
  assertRoomForDevice,
  countPlanDevices,
} from "../../src/remote/account-plans.js";
import { loadRemoteConfig } from "../../src/remote/config.js";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import type { RemoteAgentRecord, RemotePrincipal } from "../../src/remote/types.js";
import { redirectPaymentReturn } from "../../src/remote/web-dashboard-plan-routes.js";
import { DASHBOARD_PLAN_SCRIPT } from "../../src/remote/web-dashboard-plan-script.js";

const CONFIG = {
  billingServiceUrl: "https://billing.example.test",
  billingServiceToken: "fixture-value",
};
const FREE = { tier: "free", limit: 2, expires_at: null, upgrade_limit: 10 };
const PRO = { tier: "pro", limit: 10, expires_at: "2027-01-31T00:00:00Z", upgrade_limit: null };

function service(answer: () => Response | Promise<Response>, clock = { now: 1_000_000 }) {
  const request = vi.fn(async (_url: string, _init: RequestInit) => answer());
  const plans = new AccountPlans(CONFIG, request as unknown as typeof fetch, () => clock.now);
  return { plans, request, clock };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("account plans", () => {
  test("self-hosted installations have no plans and send nothing", async () => {
    const request = vi.fn();
    const plans = new AccountPlans({}, request as unknown as typeof fetch);
    expect(await plans.current("github:1")).toBeUndefined();
    await expect(plans.paymentPage("checkout", "github:1")).rejects.toMatchObject({ status: 503 });
    expect(request).not.toHaveBeenCalled();
  });

  test("sends only the account ID, over https, without following redirects", async () => {
    const { plans, request } = service(() => Response.json(FREE));
    expect(await plans.current("github:1")).toEqual({
      tier: "free",
      deviceLimit: 2,
      expiresAt: null,
      cancelled: false,
      upgradeLimit: 10,
    });
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe("https://billing.example.test/v1/products/ssh-mcp-pro/entitlement");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(init.body).toBe(JSON.stringify({ user_id: "github:1" }));
  });

  test("a zero limit means not ready, and a Pro account is offered no upgrade", async () => {
    expect(
      await service(() => Response.json({ ...FREE, limit: 0 })).plans.current("a"),
    ).toBeUndefined();
    const pro = await service(() => Response.json({ ...PRO, upgrade_limit: 50 })).plans.current(
      "a",
    );
    expect(pro).toMatchObject({ tier: "pro", upgradeLimit: null });
  });

  test("caches answers and keeps the last plan through an outage of up to 72 hours", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let up = true;
    const { plans, request, clock } = service(() =>
      up ? Response.json(PRO) : new Response("", { status: 503 }),
    );
    await plans.current("a");
    await plans.current("a");
    expect(request).toHaveBeenCalledTimes(1);
    up = false;
    clock.now += 61_000;
    expect(await plans.current("a")).toMatchObject({ tier: "pro" });
    await plans.current("a");
    expect(request).toHaveBeenCalledTimes(2);
    clock.now += 73 * 3_600_000;
    expect(await plans.current("a")).toBeUndefined();
    expect(await plans.current("never-seen")).toBeUndefined();
  });

  test("opens only the payment provider's pages and refreshes the plan afterwards", async () => {
    let url = "https://sandbox.polar.sh/checkout/abc";
    const { plans, request } = service(() => Response.json({ ...FREE, url }));
    await plans.current("a");
    expect(await plans.paymentPage("checkout", "a")).toBe(url);
    expect(request.mock.calls.at(-1)?.[1].body).toBe(
      JSON.stringify({ user_id: "a", all_plans: true }),
    );
    await plans.current("a");
    expect(request).toHaveBeenCalledTimes(3);
    for (url of [
      "http://polar.sh/checkout",
      "https://polar.sh.evil.test/",
      "https://notpolar.sh/",
      "https://user:pw@polar.sh/",
      "javascript:alert(1)",
    ]) {
      await expect(plans.paymentPage("portal", "a")).rejects.toMatchObject({ status: 503 });
    }
  });

  test("notices a purchase within seconds after the payment page was opened", async () => {
    let answer: object = FREE;
    const { plans, clock } = service(() =>
      Response.json({ ...answer, url: "https://polar.sh/checkout/abc" }),
    );
    await plans.current("a");
    await plans.paymentPage("checkout", "a");
    // The buyer is back before the billing service heard about the payment.
    expect(await plans.current("a")).toMatchObject({ tier: "free" });
    answer = { ...PRO, cancelled: true };
    clock.now += 5_000;
    expect(await plans.current("a")).toMatchObject({ tier: "pro", cancelled: true });
    clock.now += 3_600_000;
    await plans.current("a");
    answer = FREE;
    clock.now += 5_000;
    expect(await plans.current("a")).toMatchObject({ tier: "pro" });
  });

  test("counts connected computers, not revoked, browser or abandoned entries", () => {
    const now = Date.now();
    const agent = (id: string, status: string, ageSeconds = 0) =>
      ({
        id,
        status,
        createdAt: new Date(now - ageSeconds * 1000).toISOString(),
      }) as RemoteAgentRecord;
    const agents = [
      agent("agt_1", "online"),
      agent("agt_2", "offline", 90_000),
      agent("agt_3", "revoked"),
      agent("agt_browser_4", "offline"),
      agent("agt_5", "pending", 30),
      agent("agt_6", "pending", 700),
    ];
    expect(countPlanDevices(agents, 600, now)).toBe(3);
    const store = { listAgents: () => agents };
    const plan = {
      tier: "free" as const,
      deviceLimit: 3,
      expiresAt: null,
      cancelled: false,
      upgradeLimit: 10,
    };
    expect(() => assertRoomForDevice(undefined, store, "a", 600)).not.toThrow();
    expect(() => assertRoomForDevice({ ...plan, deviceLimit: 4 }, store, "a", 600)).not.toThrow();
    let refusal: { message?: string; status?: number } = {};
    try {
      assertRoomForDevice(plan, store, "a", 600);
    } catch (error) {
      refusal = error as typeof refusal;
    }
    expect(refusal.status).toBe(403);
    // AI apps can show this text, and app stores forbid selling there.
    expect(refusal.message).not.toMatch(/upgrade|pro\b|price|buy/i);

    // Approving an unfinished setup again replaces it, so the last place stays usable.
    const waiting = agents.find((item) => item.id === "agt_5")!;
    waiting.alias = "laptop";
    expect(() => assertRoomForDevice(plan, store, "a", 600, " laptop ")).not.toThrow();
    expect(() => assertRoomForDevice(plan, store, "a", 600, "other")).toThrow();
  });

  test("accepts only a plain https billing address", () => {
    vi.stubEnv("BILLING_SERVICE_URL", "https://billing.example.test/sandbox/");
    expect(loadRemoteConfig().billingServiceUrl).toBe("https://billing.example.test/sandbox");
    for (const value of ["http://billing.example.test", "https://u:p@billing.example.test"]) {
      vi.stubEnv("BILLING_SERVICE_URL", value);
      expect(() => loadRemoteConfig()).toThrow("BILLING_SERVICE_URL");
    }
  });

  test("the trial setting accepts only true or false", () => {
    expect(loadRemoteConfig().billingOwnersOnly).toBe(false);
    for (const [value, expected] of [
      [" TRUE ", true],
      ["false", false],
      ["", false],
    ] as const) {
      vi.stubEnv("BILLING_OWNERS_ONLY", value);
      expect(loadRemoteConfig().billingOwnersOnly).toBe(expected);
    }
    vi.stubEnv("BILLING_OWNERS_ONLY", "yes");
    expect(() => loadRemoteConfig()).toThrow("BILLING_OWNERS_ONLY");
  });

  test("during the trial phase nothing is asked or applied for other accounts", async () => {
    const request = vi.fn(async () => Response.json(FREE));
    const trial = new AccountPlans(
      { ...CONFIG, billingOwnersOnly: true },
      request as unknown as typeof fetch,
    );
    expect(await trial.forCustomer("github:2")).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
    expect(await trial.current("github:1")).toMatchObject({ tier: "free" });
    const open = service(() => Response.json(FREE)).plans;
    expect(await open.forCustomer("github:2")).toMatchObject({ tier: "free" });
  });

  test("parallel requests cannot add more devices than the plan allows", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-mcp-plans-"));
    vi.stubGlobal("fetch", async () => Response.json(FREE));
    const plane = new RemoteControlPlane({
      ...loadRemoteConfig(),
      ...CONFIG,
      databaseUrl: ":memory:",
      controlPlaneSigningKeyPath: path.join(dir, "control.json"),
      jwtSigningKeyPath: path.join(dir, "jwt.json"),
    });
    try {
      const now = new Date().toISOString();
      plane.store.upsertUser({ id: "1", login: "tester", internalId: "github:1", now });
      const principal = {
        userId: "github:1",
        tokenId: "web_1",
        capabilities: ["agents.admin"],
      } as RemotePrincipal;
      const harness = plane as unknown as {
        addDevice(principal: RemotePrincipal, args: Record<string, unknown>): Promise<unknown>;
      };
      const results = await Promise.allSettled(
        ["one", "two", "three", "four"].map((alias) => harness.addDevice(principal, { alias })),
      );
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
      expect(plane.store.listAgents("github:1")).toHaveLength(2);
    } finally {
      plane.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("return from the payment page", () => {
  test("drops the billing session from the address", () => {
    const res = { writeHead: vi.fn(), end: vi.fn() };
    const open = (url: string) =>
      redirectPaymentReturn({ url } as IncomingMessage, res as unknown as ServerResponse);
    expect(open("/dashboard?setup=account")).toBe(false);
    expect(res.writeHead).not.toHaveBeenCalled();
    expect(open("/dashboard?customer_session_token=fixture")).toBe(true);
    expect(res.writeHead).toHaveBeenCalledWith(
      302,
      expect.objectContaining({ Location: "/dashboard?setup=paid", "Cache-Control": "no-store" }),
    );
  });
});

describe("plan card", () => {
  function card(plan: unknown): { card: string; deletion: string } {
    const context = createContext({ plan, escapeHtml: (value: unknown) => String(value) });
    return new Script(
      DASHBOARD_PLAN_SCRIPT +
        "; accountPlan = plan; ({ card: renderPlanCard(), deletion: renderPlanDeletionNote() })",
    ).runInContext(context) as { card: string; deletion: string };
  }

  test("offers nothing without a plan or while nothing can be bought", () => {
    expect(card(null)).toEqual({ card: "", deletion: "" });
    const closed = card({ tier: "free", deviceLimit: 2, devicesUsed: 1, upgradeLimit: null });
    expect(closed.card).toContain("1 of 2 devices used.");
    expect(closed.card).not.toContain("Upgrade to Pro");
  });

  test("offers an upgrade on Free, and management plus a deletion warning on Pro", () => {
    const free = card({ tier: "free", deviceLimit: 2, devicesUsed: 3, upgradeLimit: 10 });
    expect(free.card).toContain("Upgrade to Pro");
    expect(free.card).toContain("Your devices stay connected.");
    expect(free.deletion).toBe("");
    const pro = card({
      tier: "pro",
      deviceLimit: 10,
      devicesUsed: 3,
      upgradeLimit: null,
      expiresAt: "2027-01-31T00:00:00Z",
    });
    expect(pro.card).toContain("Manage or cancel");
    expect(pro.card).not.toContain("Upgrade to Pro");
    expect(pro.deletion).toContain("Cancel your subscription first.");
  });

  test("says until when a cancelled plan stays active", () => {
    const { card: html, deletion } = card({
      tier: "pro",
      deviceLimit: 10,
      devicesUsed: 3,
      upgradeLimit: null,
      expiresAt: "2027-01-31T12:00:00Z",
      cancelled: true,
    });
    expect(html).toContain("Cancelled: Pro stays active until ");
    expect(html).toContain("Manage plan");
    expect(html).not.toContain("Current period ends");
    expect(deletion).toBe("");
  });

  function page(plans: unknown[]) {
    const nodes = {
      tabContent: { innerHTML: "" },
      deviceLimitNote: { innerHTML: "" },
    };
    const replaceState = vi.fn();
    let reads = 0;
    const context = createContext({
      activeTab: "usage",
      document: { getElementById: (id: keyof typeof nodes) => nodes[id] },
      window: { history: { replaceState } },
      escapeHtml: String,
      setTimeout: (done: () => void) => done(),
      fetch: async () => ({
        ok: true,
        json: async () => ({ plan: plans[Math.min(reads++, plans.length - 1)] }),
      }),
    });
    const run = (code: string): unknown => new Script(code).runInContext(context);
    run(DASHBOARD_PLAN_SCRIPT + "; function renderUsagePanel() { return renderPlanCard(); }");
    return { nodes, replaceState, run, reads: () => reads };
  }
  const free = { tier: "free", deviceLimit: 3, devicesUsed: 3, upgradeLimit: 20 };
  const paid = { tier: "pro", deviceLimit: 20, devicesUsed: 3, upgradeLimit: null };

  test("tells a service owner that the limit does not apply, on the same screens", async () => {
    const owner = { ...free, devicesUsed: 25, unlimited: true, ownersOnly: true };
    const trial = card(owner).card;
    expect(trial).toContain("25 of 3 devices used.");
    expect(trial).toContain("Upgrade to Pro");
    expect(trial).toContain("the device limit does not apply to you");
    expect(trial).toContain("Other accounts do not see plans or payments yet.");
    expect(card({ ...owner, ownersOnly: false }).card).toContain(
      "Other accounts see the same screen without this note.",
    );
    expect(card(free).card).not.toContain("You run this service");
    const view = page([owner]);
    await view.run("showDeviceLimit()");
    expect(view.nodes.deviceLimitNote.innerHTML).toContain("You have reached your device limit");
    expect(view.nodes.deviceLimitNote.innerHTML).toContain("does not apply to you");
  });

  test("waits for the billing service before it calls a payment confirmed", async () => {
    const view = page([free, free, paid]);
    const done = view.run("confirmPayment()");
    // A second purchase must not be possible while the first one is on its way.
    expect(view.run("accountPlan = { tier: 'free', upgradeLimit: 20 }; renderPlanCard()")).toMatch(
      /disabled>Upgrade to Pro/u,
    );
    await done;
    expect(view.reads()).toBe(3);
    expect(view.replaceState).toHaveBeenCalledWith(null, "", "/dashboard?setup=account");
    expect(view.nodes.tabContent.innerHTML).toContain("Pro is active.");

    const late = page([free]);
    await late.run("confirmPayment()");
    expect(late.nodes.tabContent.innerHTML).toContain("not confirmed yet");
  });

  test("warns about a full plan before a new device is set up", async () => {
    const full = page([free]);
    await full.run("showDeviceLimit()");
    expect(full.nodes.deviceLimitNote.innerHTML).toContain("3 of 3 devices used.");
    for (const plan of [paid, null]) {
      const view = page([plan]);
      await view.run("showDeviceLimit()");
      expect(view.nodes.deviceLimitNote.innerHTML).toBe("");
    }
  });
});
