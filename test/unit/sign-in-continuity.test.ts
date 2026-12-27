import { mkdtempSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import { safeError } from "../../src/remote/http-util.js";
import { renderSignInProblem } from "../../src/remote/sign-in-problem-page.js";
import { captureResponse, request, testConfig } from "../helpers/web-dashboard-fixture.js";

const HTML = { accept: "text/html" };

describe("workspace sign-in continuity", () => {
  let dir: string;
  let cp: RemoteControlPlane;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "sign-in-continuity-"));
    vi.stubGlobal("fetch", async (input: string | URL | Request) =>
      Response.json(
        String(input).includes("access_token")
          ? { access_token: "fixture" }
          : { id: 7, login: "person", name: "Person" },
      ),
    );
    cp = new RemoteControlPlane({ ...testConfig(dir), allowAllUsers: true });
    await cp.initialize();
  });

  afterEach(() => {
    cp.close();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  async function get(url: string, headers: Record<string, string> = {}) {
    const response = captureResponse();
    const { pathname } = new URL(url, "http://127.0.0.1");
    await cp.handleHttp(
      request("GET", url, headers),
      response as unknown as ServerResponse,
      pathname,
    );
    return response;
  }

  /** Start a workspace sign-in and return its provider callback. */
  async function begin(query = "") {
    const login = await get(`/auth/login/github${query}`);
    const state = new URL(String(login.getHeader("location"))).searchParams.get("state")!;
    return {
      callback: `/auth/callback/github?code=valid&state=${encodeURIComponent(state)}`,
      cookie: String(login.getHeader("set-cookie")).split(";")[0]!,
    };
  }

  test.each(["device", "browser", "check", "account", "paid"])(
    "keeps the %s task through the sign-in",
    async (task) => {
      const signIn = await begin(`?next=${task}`);
      const done = await get(signIn.callback, { cookie: signIn.cookie });
      expect(done.statusCode).toBe(302);
      expect(done.getHeader("location")).toBe(`/dashboard?setup=${task}`);
    },
  );

  test.each(["", "?next=https://evil.example", "?next=//evil.example", "?next=device%26x=1"])(
    "opens the workspace start page for %j",
    async (query) => {
      const signIn = await begin(query);
      const done = await get(signIn.callback, { cookie: signIn.cookie });
      expect(done.getHeader("location")).toBe("/dashboard");
    },
  );

  test("reopening a used sign-in continues to the workspace without a new session", async () => {
    const signIn = await begin();
    const done = await get(signIn.callback, { cookie: signIn.cookie });
    const session = (done.getHeader("set-cookie") as string[])[0]!.split(";")[0]!;
    const again = await get(signIn.callback, { cookie: session, ...HTML });
    expect(again.statusCode).toBe(302);
    expect(again.getHeader("location")).toBe("/dashboard");
    expect(again.getHeader("set-cookie")).toBeUndefined();
  });

  test("without a session a used sign-in offers to sign in again", async () => {
    const signIn = await begin();
    await get(signIn.callback, { cookie: signIn.cookie });
    const page = await get(signIn.callback, HTML);
    expect(page.statusCode).toBe(403);
    expect(page.body).toContain("This sign-in has ended");
    expect(page.body).toContain('href="/dashboard">Sign in again</a>');
    // API callers keep the plain error.
    await expect(get(signIn.callback)).rejects.toMatchObject({ status: 403 });
  });

  test("a sign-in started in this browser is never skipped by an older session", async () => {
    const first = await begin();
    const done = await get(first.callback, { cookie: first.cookie });
    const session = (done.getHeader("set-cookie") as string[])[0]!.split(";")[0]!;
    const second = await begin("?next=device");
    const next = await get(second.callback, { cookie: `${session}; ${second.cookie}` });
    expect(next.getHeader("location")).toBe("/dashboard?setup=device");
  });
});

describe("sign-in problem page", () => {
  function render(pathname: string, error: unknown, url = pathname, headers = HTML) {
    const response = captureResponse();
    const shown = renderSignInProblem(
      request("GET", url, headers),
      response as unknown as ServerResponse,
      pathname,
      error,
    );
    return { shown, response };
  }

  test("names the reason when the account may not sign in", () => {
    const { response } = render(
      "/oauth/callback/google",
      safeError("FORBIDDEN", "This account has been suspended", 403),
    );
    expect(response.statusCode).toBe(403);
    expect(response.body).toContain("sign in with this account");
    expect(response.body).toContain("This account has been suspended.");
  });

  test("tells the two Google sign-ins apart by their state", () => {
    const stale = safeError("INVALID_TOKEN", "missing or expired", 403);
    const workspace = render(
      "/oauth/callback/google",
      stale,
      "/oauth/callback/google?state=webauth_1",
    );
    expect(workspace.response.body).toContain("Sign in again");
    const app = render("/oauth/callback/google", stale, "/oauth/callback/google?state=code_1");
    expect(app.response.body).toContain("connect again");
  });

  test.each([
    ["an API path", "/oauth/token", safeError("INVALID_TOKEN", "x", 403)],
    ["the background poll", "/oauth/setup/devices", safeError("INVALID_TOKEN", "x", 403)],
    ["a server fault", "/oauth/callback/google", safeError("INTERNAL_ERROR", "x", 503)],
    ["an unexpected error", "/oauth/callback/google", new Error("secret detail")],
  ])("leaves %s alone", (_name, pathname, error) => {
    expect(render(pathname, error).shown).toBe(false);
  });
});
