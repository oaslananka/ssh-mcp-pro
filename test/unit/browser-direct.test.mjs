import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { describe, expect, test, vi } from "vitest";
import { createWorkspace, site } from "../../apps/browser-direct/workspace.js";
import { createSiteReview } from "../../apps/browser-direct/site-review.js";
import { createChannel, identity } from "../../apps/browser-direct/wire.js";
import {
  PERMISSIONS_SCHEMA_VERSION,
  permissionScopeKey,
} from "../../apps/browser-direct/permissions.js";
import { browserUrlAllowed } from "../../src/remote/browser-origins.js";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import { capabilitiesFromScopes } from "../../src/remote/scopes.js";
import { hashSecret, randomToken } from "../../src/remote/crypto.js";
import { testConfig, captureResponse, jsonRequest } from "../helpers/web-dashboard-fixture.js";
import { directManifest } from "../../scripts/build-browser-direct.mjs";

const url = "https://example.test";
const owner = "github:42";
function fixture(scope = { connection_id: "one" }) {
  const scopeKey = permissionScopeKey(scope);
  const local = {
    permissionsVersion: PERMISSIONS_SCHEMA_VERSION,
    appPermissions: {
      [scopeKey]: {
        connectionId: scope.connection_id,
        userId: scope.user_id ?? "",
        clientName: "Test AI",
        mode: "selected",
        sites: [url],
        excludedSites: [],
        updatedAt: Date.now(),
      },
    },
    legacySites: [],
    paused: false,
  };
  const setAppSites = (sites, targetScope = scope) => {
    const key = permissionScopeKey(targetScope);
    local.appPermissions[key] = {
      connectionId: targetScope.connection_id,
      userId: targetScope.user_id ?? "",
      clientName: "Test AI",
      mode: "selected",
      sites,
      excludedSites: [],
      updatedAt: Date.now(),
    };
  };
  const tabs = {
    create: vi.fn(async (args) => ({ id: 17, ...args })),
    get: vi.fn(async (id) => ({ id, url, status: "complete", title: "Example" })),
    update: vi.fn(),
  };
  const permissions = { contains: vi.fn(async () => true) };
  const api = { storage: { local: { get: async () => local } }, permissions, tabs };
  const workspace = createWorkspace(api, {}, browserUrlAllowed);
  return { workspace, local, setAppSites, tabs, permissions, api };
}
const policy = {
  capabilities: { "browser.read": true, "browser.control": true },
  allowBrowserOrigins: ["shared-tabs"],
};
const request = (tool, args = {}, extra = {}) => ({
  tool,
  args,
  capability: ["browser_list_tabs", "browser_read_page"].includes(tool)
    ? "browser.read"
    : "browser.control",
  connection_id: "one",
  grant_revision: 1,
  deadline: new Date(Date.now() + 60000).toISOString(),
  ...extra,
});
const open = request("browser_navigate", { url, tab_id: 0 });
describe("paired browser workspace", () => {
  test("existing tabs require Full access, a matching grant and ongoing site permission", async () => {
    const { workspace, local, tabs, setAppSites } = fixture();
    const candidate = { id: 9, url, status: "complete", incognito: false };
    tabs.get.mockImplementation(async (id) => ({ ...candidate, id }));
    tabs.query = vi.fn(async () => [
      candidate,
      { ...candidate, id: 10, incognito: true },
      { ...candidate, id: 11, url: "chrome://settings" },
      { ...candidate, id: 12, url: "https://blocked.test" },
    ]);
    const run = (tool, args = {}, extra = {}) =>
      workspace.execute(request(tool, args, extra), policy);
    const agentOnly = await run("browser_list_tabs");
    expect(agentOnly.tabs).toEqual([]);
    expect(agentOnly).not.toHaveProperty("visibility");
    expect(tabs.query).not.toHaveBeenCalled();
    local.fullAccess = true;
    // An explicit exclusion is the one thing Full access does not override.
    local.appPermissions[permissionScopeKey({ connection_id: "one" })].excludedSites = [
      "https://blocked.test",
    ];
    tabs.get.mockImplementation(async (id) => ({
      ...candidate,
      id,
      url: id === 12 ? "https://blocked.test" : url,
    }));
    const result = await run("browser_list_tabs");
    expect(result.tabs.map((t) => t.tab_id)).toEqual([9]);
    expect(result.visibility).toEqual({
      inspected: 3,
      available: 1,
      restricted: 1,
      unavailable: 1,
    });
    expect(JSON.stringify(result)).not.toMatch(/blocked\.test|chrome:\/\/settings|incognito/);
    const activate = (extra = {}) => run("browser_activate_tab", { tab_id: 9 }, extra);
    await expect(activate({ grant_revision: 2 })).rejects.toThrow();
    await expect(activate()).resolves.toMatchObject({ activated: true });
    // Full access covers every eligible site, even for an app with no chosen sites.
    setAppSites([]);
    await expect(activate()).resolves.toMatchObject({ activated: true });
    setAppSites([url]);
    local.fullAccess = false;
    await expect(activate()).rejects.toThrow();
    expect(tabs.update).toHaveBeenCalledTimes(2);
  });
  test("Full access lets an app with no chosen sites list, open and navigate without asking", async () => {
    const { local, tabs, setAppSites, api } = fixture();
    setAppSites([]);
    local.fullAccess = true;
    const candidate = { id: 9, url: "https://news.test/a", status: "complete", incognito: false };
    tabs.query = vi.fn(async () => [candidate]);
    tabs.get.mockImplementation(async (id) => ({ ...candidate, id }));
    const prompt = vi.fn(async () => false);
    const asking = createWorkspace(api, {}, browserUrlAllowed, prompt);
    const run = (tool, args = {}) => asking.execute(request(tool, args), policy);
    expect((await run("browser_list_tabs")).tabs.map((t) => t.tab_id)).toEqual([9]);
    await expect(
      run("browser_navigate", { tab_id: 0, url: "https://other.test/x" }),
    ).resolves.toMatchObject({ tab_id: 17, origin: "https://other.test" });
    await expect(
      run("browser_navigate", { tab_id: 9, url: "https://news.test/b" }),
    ).resolves.toMatchObject({ tab_id: 9 });
    expect(prompt).not.toHaveBeenCalled();
  });
  test("Full access can move an open tab to another eligible site, otherwise a tab stays on its site", async () => {
    const { local, tabs, setAppSites, api } = fixture();
    setAppSites([]);
    local.fullAccess = true;
    const candidate = { id: 9, url: "https://news.test/a", status: "complete", incognito: false };
    tabs.query = vi.fn(async () => [candidate]);
    tabs.get.mockImplementation(async (id) => ({ ...candidate, id }));
    tabs.update = vi.fn(async (id, change) => {
      Object.assign(candidate, { url: change.url });
    });
    const workspace = createWorkspace(api, {}, browserUrlAllowed);
    const run = (tool, args = {}) => workspace.execute(request(tool, args), policy);
    await run("browser_list_tabs");
    await expect(
      run("browser_navigate", { tab_id: 9, url: "https://elsewhere.test/x" }),
    ).resolves.toMatchObject({ tab_id: 9, origin: "https://elsewhere.test" });
    expect(tabs.update).toHaveBeenCalledWith(9, { url: "https://elsewhere.test/x" });
    // The tab keeps working after the move, still under Full access.
    await expect(run("browser_activate_tab", { tab_id: 9 })).resolves.toMatchObject({ tab_id: 9 });
    local.fullAccess = false;
    local.appPermissions[permissionScopeKey({ connection_id: "one" })].sites = [
      "https://elsewhere.test",
      "https://third.test",
    ];
    await expect(
      run("browser_navigate", { tab_id: 9, url: "https://third.test/y" }),
    ).rejects.toThrow();
    expect(tabs.update).not.toHaveBeenCalledWith(9, { url: "https://third.test/y" });
  });
  test("Full access still honors explicit exclusions, Pause and the missing browser permission", async () => {
    const { local, tabs, permissions, api } = fixture();
    const scopeKey = permissionScopeKey({ connection_id: "one" });
    local.fullAccess = true;
    local.appPermissions[scopeKey].sites = [];
    local.appPermissions[scopeKey].mode = "auto";
    local.appPermissions[scopeKey].excludedSites = ["https://bank.test"];
    const workspace = createWorkspace(api, {}, browserUrlAllowed);
    const nav = (target) =>
      workspace.execute(request("browser_navigate", { tab_id: 0, url: target }), policy);
    await expect(nav("https://bank.test/login")).rejects.toThrow();
    await expect(nav("https://fine.test/")).resolves.toMatchObject({ origin: "https://fine.test" });
    permissions.contains.mockResolvedValue(false);
    await expect(nav("https://nopermission.test/")).rejects.toThrow();
    permissions.contains.mockResolvedValue(true);
    local.paused = true;
    await expect(nav("https://fine.test/")).rejects.toThrow();
    expect(tabs.create).toHaveBeenCalledTimes(1);
  });
  test("the action log keeps the raw name and adds a plain-language label", async () => {
    const { tabs, api, local } = fixture();
    local.fullAccess = true;
    tabs.query = vi.fn(async () => []);
    const session = {};
    api.storage.session = {
      get: async () => session,
      set: async (values) => Object.assign(session, values),
    };
    const logged = createWorkspace(api, {}, browserUrlAllowed);
    await logged.execute(request("browser_list_tabs"), policy);
    await logged.execute(
      request("browser_navigate", { tab_id: 0, url: "https://example.test/page?q=secret" }),
      policy,
    );
    expect(session.actionLog.map(({ what, label }) => [what, label])).toEqual([
      ["browser_navigate example.test", "Opened example.test"],
      ["browser_list_tabs", "Listed open tabs"],
    ]);
    expect(JSON.stringify(session.actionLog)).not.toContain("secret");
  });
  test("does not return visibility after Pause wins a concurrent tab query", async () => {
    const { workspace, local, tabs } = fixture();
    local.fullAccess = true;
    tabs.query = vi.fn(async () => {
      local.paused = true;
      return [{ id: 11, url: "chrome://settings", status: "complete", incognito: false }];
    });
    await expect(workspace.execute(request("browser_list_tabs"), policy)).rejects.toThrow(
      "Not permitted",
    );
  });
  test("the SSH MCP Pro site follows normal HTTPS site permissions", async () => {
    const host = "https://ssh-mcp-pro.oaslananka.dev";
    const candidate = {
      id: 9,
      url: host + "/dashboard?fixture=redacted",
      status: "complete",
      incognito: false,
    };
    const { workspace, local, tabs, setAppSites } = fixture();
    local.fullAccess = true;
    tabs.query = vi.fn(async () => [candidate]);
    tabs.get.mockResolvedValue(candidate);
    const list = () => workspace.execute(request("browser_list_tabs"), policy);
    expect((await list()).tabs).toEqual([]);
    setAppSites([host]);
    const result = await list();
    expect(result.tabs).toMatchObject([{ tab_id: 9, url: host, origin: host }]);
    expect(JSON.stringify(result)).not.toContain("fixture=redacted");
  });
  test("optional origins, no all-tab or native access", () => {
    for (const target of ["firefox", "chromium"]) {
      const manifest = directManifest(target);
      expect(manifest.permissions).toEqual(["activeTab", "scripting", "storage", "alarms"]);
      expect(manifest.host_permissions).toEqual(["https://ssh-mcp-pro.oaslananka.dev/*"]);
      expect(manifest.optional_host_permissions).toEqual(["https://*/*"]);
    }
    for (const value of [
      "about:blank",
      "http://example.test",
      "https://127.0.0.1",
      "https://user@example.test",
      "https://chromewebstore.google.com",
    ]) {
      expect(() => site(value)).toThrow();
    }
  });
  test("remembers the site but never inherits another tab or connection", async () => {
    const { workspace, tabs, local } = fixture();
    const run = (msg) => workspace.execute(msg, policy);
    await expect(run(open)).resolves.toMatchObject({ tab_id: 17 });
    await expect(run(request("browser_read_page", { tab_id: 9 }))).rejects.toThrow();
    expect(tabs.get).not.toHaveBeenCalled();
    for (const grant of [{ connection_id: "other" }, { grant_revision: 2 }]) {
      await expect(run(request("browser_list_tabs", {}, grant))).resolves.toMatchObject({
        tabs: [],
        access_mode: "agent_tabs",
        empty_reason: "no_agent_tabs_yet",
      });
    }
    expect((await run(request("browser_list_tabs"))).tabs).toHaveLength(1);
    workspace.changed(17, { url: "https://elsewhere.test" });
    await expect(run(request("browser_list_tabs"))).resolves.toMatchObject({
      tabs: [],
      access_mode: "agent_tabs",
      empty_reason: "no_agent_tabs_yet",
    });
    await run(open);
    local.paused = true;
    await expect(run(open)).rejects.toThrow();
    expect(tabs.create).toHaveBeenCalledTimes(2);
    local.paused = false;
    workspace.stop();
    await expect(run(open)).rejects.toThrow();
  });
  test("one local decision survives reconnects while old tabs stay private", async () => {
    const { api, setAppSites, tabs } = fixture();
    setAppSites([]);
    const prompt = vi.fn();
    const start = () => createWorkspace(api, {}, browserUrlAllowed, prompt);
    const first = start();
    await expect(first.execute(open, policy)).rejects.toThrow();
    expect(prompt).toHaveBeenCalledWith(url, open);
    expect(tabs.create).not.toHaveBeenCalled();
    setAppSites([url]);
    await first.execute(open, policy);
    first.stop();
    const next = start();
    await expect(next.execute(request("browser_list_tabs"), policy)).resolves.toMatchObject({
      tabs: [],
      access_mode: "agent_tabs",
    });
    await next.execute(open, policy);
    expect(prompt).toHaveBeenCalledOnce();
    next.changed(17, { status: "complete" }, {});
    await expect(next.execute(request("browser_list_tabs"), policy)).resolves.toMatchObject({
      tabs: [],
      access_mode: "agent_tabs",
    });
  });
  test.each(["paused", "stopped", "removed", "no browser permission"])(
    "checks access after site approval (%s)",
    async (reason) => {
      const { api, local, setAppSites, tabs, permissions } = fixture();
      setAppSites([]);
      const workspace = createWorkspace(api, {}, browserUrlAllowed, async () => {
        if (reason !== "removed") setAppSites([url]);
        if (reason === "paused") local.paused = true;
        if (reason === "stopped") workspace.stop();
        if (reason === "no browser permission") permissions.contains.mockResolvedValue(false);
        return true;
      });
      await expect(workspace.execute(open, policy)).rejects.toThrow();
      expect(tabs.create).not.toHaveBeenCalled();
    },
  );
  test("never waits on or replays existing-tab operations", async () => {
    const { api, setAppSites, tabs } = fixture();
    const prompt = vi.fn();
    const workspace = createWorkspace(api, {}, browserUrlAllowed, prompt);
    await workspace.execute(open, policy);
    setAppSites([]);
    for (const tool of [
      "browser_navigate",
      "browser_click",
      "browser_type",
      "browser_press_keys",
    ]) {
      await expect(workspace.execute(request(tool, { url, tab_id: 17 }), policy)).rejects.toThrow();
    }
    expect(prompt).not.toHaveBeenCalled();
    expect(tabs.update).not.toHaveBeenCalled();
    expect(tabs.create).toHaveBeenCalledOnce();
  });
  test("restricts page actions to the approved document and declines sensitive operations", async () => {
    const { api } = fixture();
    const page = {
      detectSensitivePageState: vi.fn(() => ({ sensitiveVisible: false })),
      extractPageSnapshot: vi.fn((documentToken) => ({
        documentToken,
        origin: url,
        text: "Example",
      })),
      inspectOrClickElement: vi.fn(() => ({
        ok: true,
        requiresConfirmation: true,
        fingerprint: "action",
      })),
    };
    api.scripting = {
      executeScript: async ({ target, func, args }) => {
        if (target.frameIds) return [{ documentId: "doc", result: url }];
        expect(target.documentIds).toEqual(["doc"]);
        return [{ documentId: "doc", result: func(...args) }];
      },
    };
    const workspace = createWorkspace(api, page, browserUrlAllowed);
    const run = (msg) => workspace.execute(msg, policy);
    await run(open);
    const read = request("browser_read_page", { tab_id: 17 });
    const click = request("browser_click", { tab_id: 17, ref: "choice" });
    page.detectSensitivePageState.mockReturnValueOnce({ sensitiveVisible: true });
    await expect(run(read)).rejects.toThrow();
    expect(page.extractPageSnapshot).not.toHaveBeenCalled();
    await expect(run(read)).resolves.toMatchObject({ text: "Example" });
    await expect(run(click)).rejects.toThrow();
    expect(page.inspectOrClickElement).toHaveBeenCalledTimes(1);
    workspace.changed(17, { status: "loading" });
    await expect(run(click)).rejects.toThrow();
    expect(page.inspectOrClickElement).toHaveBeenCalledTimes(1);
  });
  test("requires both grants on every operation", async () => {
    const { workspace, setAppSites, tabs, permissions } = fixture();
    await expect(workspace.execute(open, { ...policy, allowBrowserOrigins: [] })).rejects.toThrow();
    await expect(
      workspace.execute({ ...open, capability: "browser.read" }, policy),
    ).rejects.toThrow();
    await expect(workspace.execute(request("shell_exec"), policy)).rejects.toThrow();
    permissions.contains.mockResolvedValueOnce(false);
    await expect(workspace.execute(open, policy)).rejects.toThrow();
    setAppSites([]);
    await expect(workspace.execute(open, policy)).rejects.toThrow();
    expect(tabs.create).not.toHaveBeenCalled();
  });
});
test("dashboard pairing to signed WebSocket and grant-bound server dispatch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paired-browser-"));
  const config = testConfig(dir);
  const cp = new RemoteControlPlane(config);
  const http = createServer();
  let socket;
  try {
    await cp.initialize();
    const now = new Date().toISOString();
    cp.store.upsertUser({ internalId: owner, id: "42", login: "test", now });
    const session = randomToken(32);
    cp.store.createDashboardSession(
      hashSecret(session),
      owner,
      new Date(Date.now() + 60000).toISOString(),
      now,
    );
    const headers = {
      cookie: "ssh_mcp_web_session=" + session,
      origin: config.publicBaseUrl,
      "x-ssh-mcp-dashboard": "1",
      "sec-fetch-site": "same-origin",
    };
    const keys = await identity();
    expect(keys.privateKey.extractable).toBe(false);
    const body = { alias: "Test browser", owner, publicKey: keys.publicKey };
    const pair = async (data = body, h = headers) => {
      const path = "/api/dashboard/browser-pair";
      const res = captureResponse();
      await cp.handleHttp(jsonRequest("POST", path, data, h), res, path);
      expect(res.statusCode).toBe(201);
      return JSON.parse(res.body);
    };
    await expect(pair(body, { ...headers, origin: "https://other.test" })).rejects.toMatchObject({
      status: 403,
    });
    await expect(pair({ ...body, owner: "github:1" })).rejects.toMatchObject({ status: 403 });
    await expect(pair({ ...body, publicKey: "invalid" })).rejects.toMatchObject({ status: 400 });
    const info = await pair();
    expect(await pair()).toEqual(info);
    const second = await identity();
    await expect(pair({ ...body, publicKey: second.publicKey })).rejects.toMatchObject({
      status: 409,
    });
    const agent = cp.store.getAgent(info.agentId);
    expect(
      Object.entries(agent.policy.capabilities)
        .filter(([, enabled]) => enabled)
        .map(([name]) => name)
        .sort(),
    ).toEqual(["browser.control", "browser.read"]);
    const computer = { ...agent, id: "agt_home", alias: "AMD2700X", status: "offline" };
    cp.store.insertAgent(computer);
    const update = async (data) => {
      const path = "/api/dashboard/browser-profile";
      const res = captureResponse();
      await cp.handleHttp(
        jsonRequest("PUT", path, { browserId: agent.id, ...data }, headers),
        res,
        path,
      );
      expect(res.statusCode).toBe(200);
      return JSON.parse(res.body);
    };
    const placement = { action: "link", family: "Chrome", computerId: computer.id };
    await expect(update({ ...placement, computerId: agent.id })).rejects.toMatchObject({
      status: 404,
    });
    cp.store.upsertUser({ internalId: "github:88", id: "88", login: "other", now });
    cp.store.insertAgent({ ...computer, userId: "github:88", id: "agt_other" });
    await expect(update({ ...placement, computerId: "agt_other" })).rejects.toMatchObject({
      status: 404,
    });
    expect(await update(placement)).toMatchObject({ computerId: computer.id, family: "Chrome" });
    const personal = await pair({
      ...body,
      alias: "Personal",
      publicKey: second.publicKey,
      computerId: computer.id,
      family: "Chrome",
    });
    await expect(
      update({ action: "revoke-group", computerId: computer.id, browsers: [agent.id] }),
    ).rejects.toMatchObject({ status: 409 });
    http.on("upgrade", (req, peer, head) => cp.handleUpgrade(req, peer, head, req.url));
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const { api, setAppSites, tabs } = fixture();
    const review = createSiteReview(
      async () => {},
      (msg) => socket.send(JSON.stringify(msg)),
    );
    const workspace = createWorkspace(api, {}, browserUrlAllowed, review.request);
    const channel = await createChannel(
      { ...keys, ...info },
      "1.0.0",
      workspace,
      new Map(),
      review,
    );
    socket = new WebSocket("ws://127.0.0.1:" + http.address().port + info.wsPath);
    await once(socket, "open");
    async function exchange(msg) {
      const next = once(socket, "message");
      socket.send(JSON.stringify(msg));
      return JSON.parse((await next)[0].data);
    }
    const ready = await exchange(await channel.hello());
    expect(ready.type).toBe("agent.ready");
    await expect(
      channel.handle({ ...ready, policy: { ...ready.policy, version: 91 } }),
    ).rejects.toThrow();
    socket.send(JSON.stringify(await channel.handle(ready)));
    expect(await exchange({ type: "browser.ping" })).toEqual({ type: "browser.pong" });
    const clientId = "cli_browser";
    cp.store.insertClient({
      id: "row_browser",
      clientId,
      clientName: "Test AI",
      redirectUris: ["https://example.test/cb"],
      grantTypes: ["authorization_code"],
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "none",
      createdAt: now,
    });
    cp.store.insertClient({
      id: "row_browser_2",
      clientId: "cli_browser_2",
      clientName: "Second Test AI",
      redirectUris: ["https://second.example.test/cb"],
      grantTypes: ["authorization_code"],
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "none",
      createdAt: now,
    });
    const connectionId = cp.store.createOAuthConnection(owner, clientId, now);
    const scopes = ["browser:read", "browser:control", "agents:admin", "status:read"];
    const principal = {
      userId: owner,
      clientId,
      connectionId,
      scopes,
      capabilities: capabilitiesFromScopes(scopes),
    };
    const args = { agent_id_or_alias: info.agentId, browser: "default", url, tab_id: 0 };
    const navigate = () => cp.callRemoteTool(principal, "browser_navigate", args);
    await expect(navigate()).rejects.toThrow();
    const byComputer = () =>
      cp.callRemoteTool(principal, "browser_navigate", {
        ...args,
        agent_id_or_alias: computer.id,
        browser: "paired:Chrome",
      });
    const preference = { ...placement, action: "default", connectionId };
    await expect(update(preference)).rejects.toMatchObject({ status: 403 });
    cp.store.setOAuthConnectionDevices(owner, connectionId, [computer.id, personal.agentId], now);
    await expect(byComputer()).rejects.toThrow();
    await update({ action: "share", connectionId });
    await expect(byComputer()).rejects.toMatchObject({ status: 409 });
    await update(preference);
    expect(cp.store.listGrantedDevices(owner, connectionId)).toEqual(
      expect.arrayContaining([computer.id, personal.agentId, agent.id]),
    );
    const other = cp.store.createOAuthConnection(owner, "cli_browser_2", now, true);
    await expect(
      cp.callRemoteTool(
        { ...principal, clientId: "cli_browser_2", connectionId: other },
        "browser_navigate",
        {
          ...args,
          agent_id_or_alias: computer.id,
          browser: "paired:Chrome",
        },
      ),
    ).rejects.toMatchObject({ status: 409 });
    await update({ ...placement, computerId: null });
    await expect(byComputer()).rejects.toThrow();
    await update(placement);
    await update(preference);
    await expect(
      cp.callRemoteTool(principal, "get_system_status", { agent_id_or_alias: info.agentId }),
    ).rejects.toThrow();
    const next = once(socket, "message");
    const result = byComputer();
    const action = JSON.parse((await next)[0].data);
    await expect(
      channel.handle({ ...action, args: { ...args, url: "https://other.test" } }),
    ).rejects.toThrow();
    expect(action.site_client).toBe("Test AI");
    setAppSites([], { user_id: owner, connection_id: connectionId });
    const waiting = channel.handle(action);
    await vi.waitFor(() => expect(review.current()?.origin).toBe(url));
    expect(tabs.create).not.toHaveBeenCalled();
    setAppSites([url], { user_id: owner, connection_id: connectionId });
    const check = once(socket, "message");
    expect(review.respond(action.action_id, true)).toBe(true);
    expect(review.respond(action.action_id, true)).toBe(false);
    const decision = JSON.parse((await check)[0].data);
    expect(decision.allowed).toBe(true);
    await expect(channel.handle({ ...decision, nonce: "wrong" })).rejects.toThrow();
    await channel.handle(decision);
    const reply = await waiting;
    await expect(channel.handle(action)).rejects.toThrow();
    socket.send(JSON.stringify(reply));
    await expect(result).resolves.toMatchObject({ tab_id: 17, device: body.alias });
    // A default change or a revoked grant while the confirmation is open cancels this tab.
    async function deniedDuringReview(changeAccess) {
      setAppSites([], { user_id: owner, connection_id: connectionId });
      const nextAction = once(socket, "message");
      const denied = expect(byComputer()).rejects.toMatchObject({ code: "POLICY_DENIED" });
      const pending = JSON.parse((await nextAction)[0].data);
      const response = channel.handle(pending);
      await vi.waitFor(() => expect(review.current()?.id).toBe(pending.action_id));
      await changeAccess();
      setAppSites([url], { user_id: owner, connection_id: connectionId });
      const received = once(socket, "message");
      review.respond(pending.action_id, true);
      const verdict = JSON.parse((await received)[0].data);
      expect(verdict.allowed).toBe(false);
      await channel.handle(verdict);
      socket.send(JSON.stringify(await response));
      await denied;
      expect(tabs.create).toHaveBeenCalledOnce();
    }
    await deniedDuringReview(() => update({ ...preference, browserId: personal.agentId }));
    await update(preference);
    await deniedDuringReview(() =>
      cp.store.setOAuthConnectionDevices(owner, connectionId, [], now),
    );
    await expect(navigate()).rejects.toThrow();
    await expect(byComputer()).rejects.toThrow();
    expect(tabs.create).toHaveBeenCalledOnce();
    await update({
      action: "revoke-group",
      computerId: computer.id,
      browsers: [agent.id, personal.agentId],
    });
    for (const id of [computer.id, agent.id, personal.agentId])
      expect(cp.store.getAgent(id).status).toBe("revoked");
    expect(cp.store.getAgent("agt_other").status).toBe("offline");
  } finally {
    socket?.close();
    http.close();
    cp.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 12000);
