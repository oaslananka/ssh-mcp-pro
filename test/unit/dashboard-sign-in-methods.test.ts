import { afterEach, describe, expect, test, vi } from "vitest";
import type { ServerResponse } from "node:http";
import { AccountPlans } from "../../src/remote/account-plans.js";
import { hashSecret } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { connectSignInMethod, disconnectSignInMethod } from "../../src/remote/sign-in-methods.js";
import {
  captureResponse,
  request,
  withDashboardControlPlane,
  type DashboardTestContext,
} from "../helpers/web-dashboard-fixture.js";

const LINK = "/api/dashboard/account/sign-in-methods/github";
const GITHUB = { provider: "github", id: "501", label: "octo" } as const;
const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

function answerAsGitHub(user = { id: 501, login: "octo" }): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) =>
      String(input).includes("access_token")
        ? Response.json({ access_token: "mock" })
        : Response.json(user),
    ),
  );
}

function addGitHubAccount(cp: DashboardTestContext["cp"], id = "501"): void {
  cp.store.upsertUser({ id, login: "octo", internalId: `github:${id}`, now: iso() });
}

function addDevice(cp: DashboardTestContext["cp"], userId: string, status = "offline"): void {
  cp.store.insertAgent({
    id: `agt_${userId}`,
    userId,
    alias: "pc",
    status: status as "offline",
    profile: "read-only",
    policy: createAgentPolicy("read-only"),
    policyVersion: 1,
    createdAt: iso(),
    updatedAt: iso(),
  });
}

async function startLink(ctx: DashboardTestContext, cookie: string) {
  const started = await ctx.call("POST", LINK, cookie);
  expect(started.status).toBe(200);
  const url = new URL(String(started.json.url));
  const state = url.searchParams.get("state")!;
  return { url, state, cookie: String(started.cookie).split(";")[0]! };
}

async function returnFromGitHub(
  ctx: DashboardTestContext,
  state: string,
  cookie: string,
  query = "code=one-time",
) {
  const res = captureResponse();
  await ctx.cp.handleHttp(
    request("GET", `/auth/callback/github?state=${state}&${query}`, { cookie }),
    res as unknown as ServerResponse,
    "/auth/callback/github",
  );
  return String(res.getHeader("location"));
}

afterEach(() => vi.unstubAllGlobals());

describe("connecting a second sign-in", () => {
  test("both sign-ins open the same account and the main one keeps its name", async () => {
    await withDashboardControlPlane(async (ctx) => {
      const { cp, call, addTenant } = ctx;
      answerAsGitHub();
      const session = addTenant("g1", "one@example.test");
      const link = await startLink(ctx, session);
      expect(link.url.origin).toBe("https://github.com");
      expect(link.url.searchParams.get("prompt")).toBe("select_account");
      const location = await returnFromGitHub(ctx, link.state, `${session}; ${link.cookie}`);
      expect(location).toBe("/dashboard?setup=account&sign_in=connected");

      const signedIn = cp.oauth.upsertGitHubUser({ id: "501", login: "octo-renamed" });
      expect(signedIn.id).toBe("google:g1");
      const me = await call("GET", "/api/dashboard/me", session);
      expect(me.json.user).toMatchObject({
        id: "google:g1",
        displayName: "one@example.test",
        accountLabel: "one@example.test",
        provider: "google",
        signInMethods: [
          { provider: "google", label: "one@example.test", main: true },
          { provider: "github", label: "octo-renamed", main: false },
        ],
      });
      expect(
        cp.store
          .listAudit("google:g1", undefined, 20)
          .some((e) => e.eventType === "sign_in_method_connected"),
      ).toBe(true);
      expect((await call("POST", LINK, session)).status).toBe(409);
      // One-use: a replayed provider answer is never exchanged. The signed-in
      // person only returns to the workspace; without a session it is refused.
      const provider = vi.fn();
      vi.stubGlobal("fetch", provider);
      expect(await returnFromGitHub(ctx, link.state, `${session}; ${link.cookie}`)).toBe(
        "/dashboard",
      );
      await expect(returnFromGitHub(ctx, link.state, link.cookie)).rejects.toMatchObject({
        status: 403,
      });
      expect(provider).not.toHaveBeenCalled();
    });
  });

  test("a GitHub account can add Google", async () => {
    await withDashboardControlPlane(async ({ cp }) => {
      addGitHubAccount(cp);
      const deps = {
        store: cp.store,
        oauth: cp.oauth,
        plans: new AccountPlans({}),
        audit: vi.fn(),
      };
      const google = { provider: "google", id: "g9", label: "nine@example.test" } as const;
      expect(await connectSignInMethod(deps, "github:501", google)).toBe("connected");
      cp.oauth.upsertGoogleUser({ id: "g9", email: "nine@example.test", name: "Nine" });
      expect(cp.store.getUserById("github:501")).toMatchObject({
        provider: "github",
        displayName: "octo",
        email: "nine@example.test",
      });
      expect(disconnectSignInMethod(deps, "github:501", "google", "none")).toBe(true);
      expect(cp.store.getUserById("github:501")?.email).toBeUndefined();
    });
  });

  test("needs a signed-in page, a recent sign-in and a same-site request", async () => {
    await withDashboardControlPlane(async ({ cp, call, addTenant }) => {
      const session = addTenant("g1", "one@example.test");
      expect((await call("POST", LINK)).status).toBe(401);
      await expect(
        call("POST", LINK, session, undefined, { origin: "https://evil.example" }),
      ).rejects.toMatchObject({ status: 403 });
      const old = "a".repeat(43);
      cp.store.createDashboardSession(hashSecret(old), "google:g1", iso(60_000), iso(-16 * 60_000));
      const refused = await call("POST", LINK, `ssh_mcp_web_session=${old}`);
      expect(refused.status).toBe(403);
      expect(refused.json.code).toBe("recent_sign_in_required");
    });
  });

  test("only the browser session that asked can receive the sign-in", async () => {
    await withDashboardControlPlane(async (ctx) => {
      answerAsGitHub();
      const first = ctx.addTenant("g1", "one@example.test");
      const second = ctx.addTenant("g2", "two@example.test");
      const link = await startLink(ctx, first);
      expect(await returnFromGitHub(ctx, link.state, `${second}; ${link.cookie}`)).toContain(
        "sign_in=expired",
      );
      const noTransaction = await startLink(ctx, first);
      await expect(returnFromGitHub(ctx, noTransaction.state, first)).rejects.toMatchObject({
        status: 403,
      });
      expect(ctx.cp.store.getUserByGitHubId("501")).toBeUndefined();
    });
  });

  test("cancelling or a provider failure changes nothing", async () => {
    await withDashboardControlPlane(async (ctx) => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const session = ctx.addTenant("g1", "one@example.test");
      const cancelled = await startLink(ctx, session);
      expect(
        await returnFromGitHub(
          ctx,
          cancelled.state,
          `${session}; ${cancelled.cookie}`,
          "error=access_denied",
        ),
      ).toContain("sign_in=cancelled");
      const failed = await startLink(ctx, session);
      expect(await returnFromGitHub(ctx, failed.state, `${session}; ${failed.cookie}`)).toContain(
        "sign_in=failed",
      );
      expect(ctx.cp.store.getUserByGitHubId("501")).toBeUndefined();
    });
  });

  test("replaces an empty account but never one in use, suspended or paid", async () => {
    await withDashboardControlPlane(async ({ cp, addTenant }) => {
      addTenant("g1", "one@example.test");
      const audit = vi.fn();
      const deps = { store: cp.store, oauth: cp.oauth, plans: new AccountPlans({}), audit };
      const connect = (plans = deps.plans) =>
        connectSignInMethod({ ...deps, plans }, "google:g1", GITHUB);
      const billing = (answer: () => Promise<Response>) =>
        new AccountPlans(
          { billingServiceUrl: "https://billing.example", billingServiceToken: "test" },
          answer as unknown as typeof fetch,
        );
      vi.spyOn(console, "error").mockImplementation(() => undefined);

      addGitHubAccount(cp);
      addDevice(cp, "github:501");
      expect(await connect()).toBe("in-use");
      cp.store.updateAgent({ ...cp.store.getAgent("agt_github:501")!, status: "revoked" });

      cp.store.admin.setSuspended("github:501", iso(), "abuse");
      expect(await connect()).toBe("unavailable");
      cp.store.admin.setSuspended("github:501", null, null);

      const pro = async () => Response.json({ tier: "pro", limit: 20 });
      expect(await connect(billing(pro))).toBe("in-use");
      const down = async () => Promise.reject(new Error("offline"));
      expect(await connect(billing(down))).toBe("retry");
      expect(cp.store.getUserById("github:501")).toBeDefined();
      expect(audit).not.toHaveBeenCalled();

      const free = async () => Response.json({ tier: "free", limit: 3 });
      expect(await connect(billing(free))).toBe("connected");
      expect(cp.store.getUserById("github:501")).toBeUndefined();
      expect(cp.store.getUserByGitHubId("501")?.id).toBe("google:g1");
      expect(audit.mock.calls[0]?.[0].metadata.replaced_account_ref).toMatch(/^[0-9a-f]{12}$/u);
      // A second, different identity of the same provider is not accepted.
      expect(await connectSignInMethod(deps, "google:g1", { ...GITHUB, id: "777" })).toBe("failed");
    });
  });

  test("an active AI connection keeps the other account", async () => {
    await withDashboardControlPlane(async ({ cp }) => {
      addGitHubAccount(cp);
      cp.store.insertClient({
        id: "c1",
        clientId: "c1",
        clientName: "Claude",
        redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
        grantTypes: ["authorization_code"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: iso(),
      });
      expect(cp.store.signInMethods.isEmptyAccount("github:501")).toBe(true);
      cp.store.createOAuthConnection("github:501", "c1", iso());
      expect(cp.store.signInMethods.isEmptyAccount("github:501")).toBe(false);
    });
  });

  test("the store refuses a replacement that stopped being empty", async () => {
    await withDashboardControlPlane(async ({ cp, addTenant }) => {
      addTenant("g1", "one@example.test");
      addGitHubAccount(cp);
      addDevice(cp, "github:501");
      const { signInMethods } = cp.store;
      expect(signInMethods.attach("google:g1", GITHUB, iso(), "github:501")).toBe(false);
      expect(signInMethods.attach("google:missing", { ...GITHUB, id: "9" }, iso())).toBe(false);
      expect(cp.store.listAgents("github:501")).toHaveLength(1);
    });
  });

  test("disconnecting removes only the added sign-in and ends other sessions", async () => {
    await withDashboardControlPlane(async ({ cp, call, addTenant }) => {
      const session = addTenant("g1", "one@example.test");
      const otherSession = addTenant("g1", "one@example.test");
      cp.store.signInMethods.attach("google:g1", GITHUB, iso());
      expect((await call("DELETE", LINK)).status).toBe(401);
      expect((await call("DELETE", LINK.replace("github", "google"), session)).status).toBe(409);
      const removed = await call("DELETE", LINK, session);
      expect(removed.status).toBe(200);
      expect(removed.json.signInMethods).toEqual([
        { provider: "google", label: "one@example.test", main: true },
      ]);
      expect((await call("GET", "/api/dashboard/devices", otherSession)).status).toBe(401);
      expect((await call("GET", "/api/dashboard/devices", session)).status).toBe(200);
      expect(cp.oauth.upsertGitHubUser({ id: "501", login: "octo" }).id).toBe("github:501");
    });
  });

  test("an ordinary sign-in can return to the Account page", async () => {
    await withDashboardControlPlane(async (ctx) => {
      answerAsGitHub();
      const res = captureResponse();
      await ctx.cp.handleHttp(
        request("GET", "/auth/login/github?next=account"),
        res as unknown as ServerResponse,
        "/auth/login/github",
      );
      const state = new URL(String(res.getHeader("location"))).searchParams.get("state")!;
      expect(await returnFromGitHub(ctx, state, `ssh_mcp_web_tx=${state}`)).toBe(
        "/dashboard?setup=account",
      );
    });
  });
});
