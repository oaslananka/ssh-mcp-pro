import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import { randomToken } from "../../src/remote/crypto.js";
import { pkceChallenge } from "../../src/remote/http-util.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { testConfig } from "../helpers/web-dashboard-fixture.js";

const USER_ID = "github:owner";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), "ssh-device-setup-"));
  let cp!: RemoteControlPlane;
  const server: Server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    void cp
      .handleHttp(req, res, pathname)
      .then((handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404);
          res.end("Not found");
        }
      })
      .catch((error: { status?: number }) => {
        if (!res.writableEnded) {
          res.writeHead(error.status ?? 500);
          res.end("request_failed");
        }
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server address");
  const base = `http://127.0.0.1:${address.port}`;
  cp = new RemoteControlPlane({
    ...testConfig(dir),
    publicBaseUrl: base,
    mcpResourceUrl: `${base}/mcp`,
    githubClientId: "gh-client",
    githubClientSecret: "gh-secret",
    githubCallbackUrl: `${base}/oauth/callback/github`,
    allowAllUsers: true,
    allowedClientRedirectHosts: ["claude.ai"],
  });
  await cp.initialize();
  cp.oauth.fetchGitHubUser = async () => ({ id: "owner", login: "owner", name: "Owner" });
  cleanups.push(async () => {
    cp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  cp.store.insertClient({
    id: "oc_setup",
    clientId: "cli_setup",
    clientName: "ChatGPT",
    redirectUris: ["https://claude.ai/callback"],
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    tokenEndpointAuthMethod: "none",
    createdAt: new Date().toISOString(),
  });

  /** What the next sign-in chooses on the consent screen. */
  const consent = {
    deviceAccess: "current",
    grantMode: "read_only",
    scope: "hosts:read agents:read status:read",
  };

  /** Walk authorize → approve → provider callback, as a browser would. */
  async function signIn() {
    const verifier = randomToken(32);
    const url = new URL(`${base}/oauth/authorize`);
    url.searchParams.set("client_id", "cli_setup");
    url.searchParams.set("redirect_uri", "https://claude.ai/callback");
    url.searchParams.set("response_type", "code");
    url.searchParams.set("code_challenge", pkceChallenge(verifier));
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("scope", consent.scope);
    const start = await fetch(url);
    const issuedCookie = start.headers.get("set-cookie") ?? "";
    const cookie = issuedCookie.split(";")[0]!;
    const transaction = hiddenFields(await start.text()).transaction!;
    await fetch(`${base}/oauth/approve`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        transaction,
        provider: "github",
        device_access: consent.deviceAccess,
        grant_mode: consent.grantMode,
      }),
    });
    const callback = await fetch(
      `${base}/oauth/callback/github?code=gh&state=${encodeURIComponent(transaction)}`,
      { headers: { Cookie: cookie }, redirect: "manual" },
    );
    const headers = { Cookie: cookie, "User-Agent": "Mozilla/5.0 (X11; Linux x86_64)" };
    const setupUrl = `${base}/oauth/setup?transaction=${transaction}`;
    const devicesUrl = `${base}/oauth/setup/devices?transaction=${transaction}`;
    return { verifier, cookie, issuedCookie, transaction, callback, headers, setupUrl, devicesUrl };
  }

  type Session = Awaited<ReturnType<typeof signIn>>;

  /** Submit the setup form and redeem the code like the AI client. */
  async function finish({
    session,
    fields,
  }: {
    session: Session;
    fields: Array<[string, string]>;
  }) {
    const setupPage = new URL(`${base}/oauth/setup`);
    setupPage.searchParams.set("transaction", session.transaction);
    const html = await (await fetch(setupPage, { headers: session.headers })).text();
    const body = new URLSearchParams([
      ["transaction", session.transaction],
      ["confirm_token", hiddenFields(html).confirm_token!],
      ...fields,
    ]);
    const confirm = await fetch(`${base}/oauth/confirm-devices`, {
      method: "POST",
      headers: { Cookie: session.cookie, "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    expect(confirm.status).toBe(200);
    const code = (await confirm.text()).split("code=")[1]!.split("&")[0]!;
    const token = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: "cli_setup",
        code,
        redirect_uri: "https://claude.ai/callback",
        code_verifier: session.verifier,
      }),
    });
    expect(token.status).toBe(200);
    return cp.store.listUserOAuthConnections(USER_ID)[0]!;
  }

  function addDevice(id: string, alias: string, status = "offline") {
    const now = new Date().toISOString();
    const policy = createAgentPolicy("read-only");
    cp.store.insertAgent({
      id,
      alias,
      userId: USER_ID,
      status: status as "offline" | "pending" | "revoked",
      profile: policy.profile,
      policy,
      policyVersion: policy.version,
      createdAt: now,
      updatedAt: now,
    });
  }
  return { cp, base, consent, signIn, finish, addDevice };
}

/** Every named input value in a rendered form. */
function hiddenFields(html: string): Record<string, string> {
  return Object.fromEntries(
    [...html.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((match) => [match[1]!, match[2]!]),
  );
}

/** What a browser sends when a person opens a page. */
const PAGE = { Accept: "text/html,application/xhtml+xml" };

describe("going back or signing in again during the first connection", () => {
  test("signs the browser in to the workspace that approves the computer", async () => {
    const h = await createHarness();
    const session = await h.signIn();
    const cookies = session.callback.headers.getSetCookie();
    const workspace = cookies.find((cookie) => cookie.startsWith("ssh_mcp_web_session="))!;
    expect(workspace).toMatch(/; Path=\/; HttpOnly; SameSite=Lax; Max-Age=86400/u);

    const me = await fetch(`${h.base}/api/dashboard/me`, {
      headers: { Cookie: workspace.split(";")[0]! },
    });
    expect(await me.json()).toMatchObject({ authenticated: true });
  });

  test("does not sign in to the workspace when no computer is needed", async () => {
    const h = await createHarness();
    h.cp.store.upsertUser({
      id: "owner",
      login: "owner",
      internalId: USER_ID,
      now: new Date().toISOString(),
    });
    h.addDevice("agt_ready", "ready");
    const session = await h.signIn();
    expect(session.callback.headers.getSetCookie().join()).not.toContain("ssh_mcp_web_session");
  });

  test("reopening the provider callback returns to the waiting step", async () => {
    const h = await createHarness();
    const session = await h.signIn();
    const callback = `${h.base}/oauth/callback/github?code=gh&state=${session.transaction}`;
    const again = await fetch(callback, { headers: session.headers, redirect: "manual" });
    expect(again.status).toBe(302);
    expect(again.headers.get("location")).toBe(session.setupUrl);
    // Only the first, real sign-in opens a workspace session.
    expect(again.headers.getSetCookie()).toEqual([]);
    const connection = await h.finish({ session, fields: [["confirm_mode", "later"]] });
    expect(connection.status).toBe("active");
  });

  test("another browser cannot resume the step, and sees what to do", async () => {
    const h = await createHarness();
    const session = await h.signIn();
    const callback = `${h.base}/oauth/callback/github?code=gh&state=${session.transaction}`;
    const stranger = await fetch(callback, { headers: PAGE, redirect: "manual" });
    expect(stranger.status).toBe(400);
    const html = await stranger.text();
    expect(html).toContain("This sign-in has ended");
    expect(html).toContain("go back to it and connect again");
    expect(html).not.toContain(session.transaction);
  });

  test("reopening a finished sign-in explains it instead of showing an error code", async () => {
    const h = await createHarness();
    const session = await h.signIn();
    await h.finish({ session, fields: [["confirm_mode", "later"]] });
    const callback = `${h.base}/oauth/callback/github?code=gh&state=${session.transaction}`;
    const page = await fetch(callback, { headers: { ...session.headers, ...PAGE } });
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(await page.text()).toContain("This sign-in has ended");
    // The setup page itself expires the same way; its background poll stays plain.
    const setup = await fetch(session.setupUrl, { headers: { ...session.headers, ...PAGE } });
    expect(setup.status).toBe(403);
    expect(await setup.text()).toContain("This sign-in has ended");
    const poll = await fetch(session.devicesUrl, { headers: { ...session.headers, ...PAGE } });
    expect(await poll.text()).toBe("request_failed");
  });
});

describe("add-your-computer step after signing in without a device", () => {
  test("shows one command per system before returning to the AI app", async () => {
    const h = await createHarness();
    const session = await h.signIn();
    expect(session.callback.status).toBe(302);
    expect(session.callback.headers.get("location")).toBe(session.setupUrl);
    // The cookie set before sign-in must outlast sign-in plus this step.
    expect(session.issuedCookie).toContain("Max-Age=1200");

    const page = await fetch(session.setupUrl, { headers: session.headers });
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toMatch(/script-src 'nonce-[\w-]+'/u);
    // An edge script optimiser may rewrite the tag and load it through its own
    // script, which the nonce policy blocks; the page would then never poll.
    expect(html).toMatch(/<script data-cfasync="false" nonce="[\w-]+">/u);
    expect(html).toContain("install-agent.sh");
    expect(html).toContain("install-agent.ps1");
    expect(html).toContain("--browser");
    expect(html).toContain("Skip for now");
    expect(html).toContain('name="confirm_mode" value="later"');
    // Approving with the other provider would add the computer to another account.
    expect(html).toContain("If that page asks you to sign in, choose GitHub again.");
    expect(html).toContain("keeps itself up to date when a recent GitHub CLI is installed");
    // Linux visitor gets the shell command first.
    expect(html.indexOf("install-agent.sh")).toBeLessThan(html.indexOf("install-agent.ps1"));
    const windows = await fetch(session.setupUrl, {
      headers: { ...session.headers, "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
    });
    const windowsHtml = await windows.text();
    expect(windowsHtml.indexOf("install-agent.ps1")).toBeLessThan(
      windowsHtml.indexOf("install-agent.sh"),
    );
  });

  test("offers a browser instead only when the app may use one", async () => {
    const h = await createHarness();
    const load = async () => {
      const session = await h.signIn();
      return (await fetch(session.setupUrl, { headers: session.headers })).text();
    };
    h.consent.scope += " browser:read browser:control";
    expect(await load()).not.toContain("Use my browser instead");
    h.consent.grantMode = "requested";
    const html = await load();
    expect(html).toContain("Use my browser instead");
    expect(html).toContain(`href="${h.base}/browser-setup"`);
  });

  test("folds the other system away and keeps skipping secondary while waiting", async () => {
    const h = await createHarness();
    const session = await h.signIn();
    const load = async () => (await fetch(session.setupUrl, { headers: session.headers })).text();
    const waiting = await load();
    const folded = waiting.indexOf("<details");
    expect(waiting.indexOf("install-agent.sh")).toBeLessThan(folded);
    expect(waiting.indexOf("install-agent.ps1")).toBeGreaterThan(folded);
    expect(waiting).toContain('class="submit-btn quiet"');
    expect(waiting).toContain("Node.js 24");
    h.addDevice("agt_new", "laptop");
    expect(await load()).toContain('class="submit-btn" id="continue"');
  });

  test("reports the computer once it connects, only to the signed-in browser", async () => {
    const h = await createHarness();
    const session = await h.signIn();
    const list = async () =>
      (await fetch(session.devicesUrl, { headers: session.headers })).json() as Promise<unknown>;
    expect(await list()).toEqual({ devices: [] });
    h.addDevice("agt_wait", "pending-box", "pending");
    h.addDevice("agt_gone", "gone", "revoked");
    expect(await list()).toEqual({ devices: [] });
    h.addDevice("agt_new", "laptop");
    expect(await list()).toEqual({ devices: [{ id: "agt_new", alias: "laptop" }] });
    expect((await fetch(session.devicesUrl)).status).toBe(403);
    expect((await fetch(session.setupUrl)).status).toBe(403);
  });

  test("shares the computer the user leaves checked", async () => {
    const h = await createHarness();
    const session = await h.signIn();
    h.addDevice("agt_new", "laptop");
    const html = await (await fetch(session.setupUrl, { headers: session.headers })).text();
    expect(html).toContain('name="device_id" value="agt_new" checked');
    expect(html).toContain("Continue to ChatGPT");
    const connection = await h.finish({
      session,
      fields: [
        ["confirm_mode", "selected"],
        ["device_id", "agt_new"],
      ],
    });
    expect(connection.deviceIds).toEqual(["agt_new"]);
    expect(connection.allDevices).toBe(false);
    expect(h.cp.store.setupCounts.summary().last7Days).toEqual({
      step_shown: 1,
      step_connected: 1,
    });
  });

  test("lets the user skip and shares nothing", async () => {
    const h = await createHarness();
    const session = await h.signIn();
    const connection = await h.finish({ session, fields: [["confirm_mode", "later"]] });
    expect(connection.deviceIds).toEqual([]);
    expect(h.cp.store.setupCounts.summary().last7Days).toEqual({ step_shown: 1, step_skipped: 1 });
  });

  test("keeps an all-devices choice made on the consent screen", async () => {
    const h = await createHarness();
    h.consent.deviceAccess = "all";
    const session = await h.signIn();
    const html = await (await fetch(session.setupUrl, { headers: session.headers })).text();
    expect(html).toContain('name="confirm_mode" value="all"');
    const connection = await h.finish({ session, fields: [["confirm_mode", "all"]] });
    expect(connection.allDevices).toBe(true);
  });

  test("is not shown to an account that already has a computer", async () => {
    const h = await createHarness();
    await h.signIn();
    h.addDevice("agt_old", "server");
    const again = await h.signIn();
    expect(again.callback.status).toBe(200);
    expect(await again.callback.text()).toContain("Return to MCP client");
    expect((await fetch(again.setupUrl, { headers: again.headers })).status).toBe(403);
  });
});
