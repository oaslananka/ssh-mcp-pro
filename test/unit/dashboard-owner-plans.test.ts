import { afterEach, describe, expect, test, vi } from "vitest";
import { withDashboardControlPlane } from "../helpers/web-dashboard-fixture.js";

const PLAN_URL = "/api/dashboard/plan";
const CHECKOUT_URL = "/api/dashboard/plan/checkout";
const DEVICE_URL = "/api/dashboard/devices/enroll";
const PAYMENT_PAGE = "https://polar.sh/checkout/fixture";

function billing(ownersOnly: string) {
  vi.stubEnv("BILLING_SERVICE_URL", "https://billing.example.test");
  vi.stubEnv("BILLING_SERVICE_TOKEN", "fixture-value");
  vi.stubEnv("BILLING_OWNERS_ONLY", ownersOnly);
  const request = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({
      tier: "free",
      limit: 1,
      expires_at: null,
      upgrade_limit: 20,
      url: PAYMENT_PAGE,
    }),
  );
  vi.stubGlobal("fetch", request);
  return request;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("plans for service owners", () => {
  test("an owner sees the plan and the payment page but is never limited", async () => {
    billing("true");
    await withDashboardControlPlane(
      async ({ call, ownerCookie }) => {
        for (const alias of ["one", "two", "three"]) {
          expect((await call("POST", DEVICE_URL, ownerCookie, { alias })).status).toBe(201);
        }
        expect((await call("GET", PLAN_URL, ownerCookie)).json.plan).toMatchObject({
          tier: "free",
          deviceLimit: 1,
          devicesUsed: 3,
          upgradeLimit: 20,
          unlimited: true,
          ownersOnly: true,
        });
        const checkout = await call("POST", CHECKOUT_URL, ownerCookie);
        expect(checkout).toMatchObject({ status: 200, json: { url: PAYMENT_PAGE } });
      },
      { asOwner: true },
    );
  });

  test("while only owners take part, other accounts have no plan, limit or checkout", async () => {
    const request = billing("true");
    await withDashboardControlPlane(
      async ({ call, addTenant }) => {
        const cookie = addTenant("tenant", "tenant@example.test");
        for (const alias of ["one", "two"]) {
          expect((await call("POST", DEVICE_URL, cookie, { alias })).status).toBe(201);
        }
        expect((await call("GET", PLAN_URL, cookie)).json).toEqual({ plan: null });
        expect((await call("POST", CHECKOUT_URL, cookie)).status).toBe(409);
        expect(request).not.toHaveBeenCalled();
      },
      { asOwner: true },
    );
  });

  test("once open to everyone, other accounts get the limit and no owner fields", async () => {
    billing("false");
    await withDashboardControlPlane(
      async ({ call, addTenant }) => {
        const cookie = addTenant("tenant", "tenant@example.test");
        expect((await call("POST", DEVICE_URL, cookie, { alias: "one" })).status).toBe(201);
        await expect(
          call("POST", DEVICE_URL, cookie, { alias: "two" }).then(({ status }) => {
            if (status >= 400) throw Object.assign(new Error("refused"), { status });
          }),
        ).rejects.toMatchObject({ status: 403 });
        const { plan } = (await call("GET", PLAN_URL, cookie)).json as {
          plan: Record<string, unknown>;
        };
        expect(plan).toMatchObject({ tier: "free", deviceLimit: 1, devicesUsed: 1 });
        expect(plan).not.toHaveProperty("unlimited");
        expect(plan).not.toHaveProperty("ownersOnly");
      },
      { asOwner: true },
    );
  });
});
