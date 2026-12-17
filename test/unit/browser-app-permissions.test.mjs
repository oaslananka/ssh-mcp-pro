import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import {
  addSitesForApp,
  isOriginAllowedByAppPolicy,
  normalizePermissionState,
  parseBulkSiteInput,
  PERMISSIONS_SCHEMA_VERSION,
  permissionScopeKey,
  pruneRevokedBrowserPermissions,
  removeSiteForApp,
  resolveLegacySites,
  setAccessDefault,
  setAppMode,
  toggleExcludedSite,
} from "../../apps/browser-direct/permissions.js";
import { createWorkspace, site } from "../../apps/browser-direct/workspace.js";
import { browserUrlAllowed } from "../../src/remote/browser-origins.js";
import { buildProductionBrowserExtensions } from "../../scripts/build-browser-extension-prod.mjs";

const policy = {
  capabilities: { "browser.read": true, "browser.control": true },
  allowBrowserOrigins: ["shared-tabs"],
};

function makeReq(overrides = {}) {
  return {
    tool: "browser_navigate",
    capability: "browser.control",
    user_id: "github:100",
    connection_id: "con_chatgpt_custom",
    grant_revision: 1,
    args: { url: "https://example.com/", tab_id: 0 },
    deadline: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  };
}

describe("app-scoped browser site permissions and unified extension popup", () => {
  test("isolates permissions between apps, accounts, and subdomains even when browser host permission is shared", async () => {
    const scopeA = {
      scopeKey: permissionScopeKey({ user_id: "github:100", connection_id: "con_chatgpt_custom" }),
      userId: "github:100",
      connectionId: "con_chatgpt_custom",
      clientName: "ChatGPT",
    };
    const state = addSitesForApp(normalizePermissionState({}), scopeA, ["https://example.com"]);
    const storage = { ...state, paused: false };
    let nextTabId = 10;
    const api = {
      storage: { local: { get: async () => storage } },
      permissions: { contains: vi.fn(async () => true) },
      tabs: {
        create: vi.fn(async (args) => ({ id: nextTabId++, ...args })),
        get: vi.fn(async (id) => ({
          id,
          url: "https://example.com/",
          status: "complete",
          title: "Example Domain",
        })),
        update: vi.fn(),
      },
    };
    const prompt = vi.fn(async () => false);
    const workspace = createWorkspace(api, {}, browserUrlAllowed, prompt);

    // Same app & approved site across 10 new tabs => 0 re-prompts!
    for (let i = 0; i < 10; i++) {
      const res = await workspace.execute(makeReq(), policy);
      expect(res.origin).toBe("https://example.com");
    }
    expect(prompt).not.toHaveBeenCalled();

    // Different AI app (e.g. Claude or official ChatGPT) must NOT inherit ChatGPT custom's site!
    await expect(
      workspace.execute(makeReq({ connection_id: "con_claude_app" }), policy),
    ).rejects.toThrow("Site permission required for example.com");
    expect(prompt).toHaveBeenCalledTimes(1);

    // Different user account with same connection ID shape must NOT inherit!
    await expect(workspace.execute(makeReq({ user_id: "github:200" }), policy)).rejects.toThrow(
      "Site permission required for example.com",
    );

    // Subdomain must NOT be auto-included!
    await expect(
      workspace.execute(makeReq({ args: { url: "https://sub.example.com/", tab_id: 0 } }), policy),
    ).rejects.toThrow("Site permission required for sub.example.com");
  });

  test("quarantines legacy v1 profile-wide sites instead of silently copying them to apps", async () => {
    const legacyStored = {
      sites: ["https://example.com", "https://docs.example.org"],
      paused: false,
    };
    const normalized = normalizePermissionState(legacyStored);
    expect(normalized.permissionsVersion).toBe(PERMISSIONS_SCHEMA_VERSION);
    expect(normalized.migrated).toBe(true);
    expect(normalized.legacySites).toEqual(["https://example.com", "https://docs.example.org"]);
    expect(normalized.appPermissions).toEqual({});

    const api = {
      storage: { local: { get: async () => legacyStored } },
      permissions: { contains: vi.fn(async () => true) },
      tabs: { create: vi.fn(), get: vi.fn(), update: vi.fn() },
    };
    const workspace = createWorkspace(api, {}, browserUrlAllowed, async () => false);
    // Legacy v1 sites must NEVER auto-authorize any connection
    await expect(workspace.execute(makeReq(), policy)).rejects.toThrow("Site permission required");
    expect(api.tabs.create).not.toHaveBeenCalled();

    // Explicit one-time review assigns only to the chosen app
    const scopeA = {
      scopeKey: "github:100:con_chatgpt_custom",
      userId: "github:100",
      connectionId: "con_chatgpt_custom",
      clientName: "ChatGPT",
    };
    const resolved = resolveLegacySites(normalized, scopeA, ["https://example.com"]);
    expect(resolved.legacySites).toEqual([]);
    expect(resolved.appPermissions[scopeA.scopeKey]?.sites).toEqual(["https://example.com"]);
  });

  test("supports optional opt-in auto mode with exclusions, private-origin blocks, and revocation isolation", async () => {
    const scopeA = {
      scopeKey: "github:100:con_app_a",
      userId: "github:100",
      connectionId: "con_app_a",
      clientName: "ChatGPT",
    };
    const scopeB = {
      scopeKey: "github:100:con_app_b",
      userId: "github:100",
      connectionId: "con_app_b",
      clientName: "Claude",
    };
    let state = normalizePermissionState({});
    state = addSitesForApp(state, scopeA, ["https://example.com"]);
    state = addSitesForApp(state, scopeB, ["https://example.com"]);

    // Removing App A's site must preserve App B's grant
    const removed = removeSiteForApp(state, scopeA.scopeKey, "https://example.com");
    expect(removed.stillUsedByOtherApps).toBe(true);
    expect(removed.state.appPermissions[scopeB.scopeKey].sites).toEqual(["https://example.com"]);

    // Opt-in auto mode for App A only, with exclusion on bank.example.com
    state = setAppMode(removed.state, scopeA, "auto");
    state = toggleExcludedSite(state, scopeA.scopeKey, "https://bank.example.com", true);
    const storage = { ...state, paused: false };
    let wideGranted = true;
    const api = {
      storage: { local: { get: async () => storage } },
      permissions: {
        contains: vi.fn(async ({ origins }) =>
          origins.includes("https://*/*") ? wideGranted : false,
        ),
      },
      tabs: {
        create: vi.fn(async (args) => ({ id: 44, ...args })),
        get: vi.fn(),
        update: vi.fn(),
      },
    };
    const workspace = createWorkspace(api, {}, browserUrlAllowed, async () => false);

    // Eligible public HTTPS site allowed for App A in auto mode
    await expect(
      workspace.execute(
        makeReq({
          connection_id: "con_app_a",
          args: { url: "https://wikipedia.org/", tab_id: 0 },
        }),
        policy,
      ),
    ).resolves.toMatchObject({ origin: "https://wikipedia.org" });

    // Excluded site blocked for App A
    await expect(
      workspace.execute(
        makeReq({
          connection_id: "con_app_a",
          args: { url: "https://bank.example.com/", tab_id: 0 },
        }),
        policy,
      ),
    ).rejects.toThrow("Site permission required");

    // Local/private network blocked even in auto mode
    await expect(
      workspace.execute(
        makeReq({
          connection_id: "con_app_a",
          args: { url: "https://router.local/", tab_id: 0 },
        }),
        policy,
      ),
    ).rejects.toThrow("Choose a public HTTPS site");

    // App B is still in selected mode and NOT affected by App A's auto mode
    await expect(
      workspace.execute(
        makeReq({
          connection_id: "con_app_b",
          args: { url: "https://wikipedia.org/", tab_id: 0 },
        }),
        policy,
      ),
    ).rejects.toThrow("Site permission required");

    // Browser revocation of broad permission immediately blocks auto mode & prunes back to selected
    wideGranted = false;
    await expect(
      workspace.execute(
        makeReq({
          connection_id: "con_app_a",
          args: { url: "https://wikipedia.org/", tab_id: 0 },
        }),
        policy,
      ),
    ).rejects.toThrow("Site permission required");

    const pruned = await pruneRevokedBrowserPermissions(
      state,
      async () => true,
      async () => false,
    );
    expect(pruned.appPermissions[scopeA.scopeKey].mode).toBe("selected");
  });

  test("parses multi-site input cleanly and skips invalid origins", () => {
    const parsed = parseBulkSiteInput(
      "example.com, https://docs.example.org/path\nhttp://bad.test 127.0.0.1",
      site,
    );
    expect(parsed.valid).toEqual(["https://example.com", "https://docs.example.org"]);
    expect(parsed.invalid).toEqual(["http://bad.test", "127.0.0.1"]);
  });

  test("unified production build defaults toolbar popup to direct Agent tabs while preserving standalone local build", () => {
    const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-ext-popup-"));
    try {
      mkdirSync(join(dir, "unified"), { recursive: true });
      mkdirSync(join(dir, "local"), { recursive: true });
      const unified = buildProductionBrowserExtensions(join(dir, "unified"), true);
      const unifiedChrome = JSON.parse(
        readFileSync(join(unified.packages.chromium.dir, "manifest.json"), "utf8"),
      );
      const unifiedFirefox = JSON.parse(
        readFileSync(join(unified.packages.firefox.dir, "manifest.json"), "utf8"),
      );
      expect(unifiedChrome.action.default_popup).toBe("direct/popup.html");
      expect(unifiedFirefox.action.default_popup).toBe("direct/popup.html");

      const localOnly = buildProductionBrowserExtensions(join(dir, "local"), false);
      const localChrome = JSON.parse(
        readFileSync(join(localOnly.packages.chromium.dir, "manifest.json"), "utf8"),
      );
      expect(localChrome.action.default_popup).toBe("popup.html");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("one-time automatic site access", () => {
  const scope = { scopeKey: "github:100:con_a", connectionId: "con_a", userId: "github:100" };
  const request = makeReq({ connection_id: "con_a" });

  test("asks nothing until the user chooses, then covers apps that appear later", () => {
    const fresh = normalizePermissionState({});
    expect(fresh.accessDefault).toBe("");
    expect(isOriginAllowedByAppPolicy(fresh, request, "https://example.com").allowed).toBe(false);

    const auto = setAccessDefault(fresh, "auto");
    const decision = isOriginAllowedByAppPolicy(auto, request, "https://example.com");
    expect(decision).toMatchObject({ allowed: true, requiresWidePermission: true, mode: "auto" });
  });

  test("keeps an explicit per-app exclusion stronger than the profile default", () => {
    let state = setAccessDefault(normalizePermissionState({}), "auto");
    state = setAppMode(state, scope, "auto");
    state = toggleExcludedSite(state, scope.scopeKey, "https://bank.example.com", true);
    expect(isOriginAllowedByAppPolicy(state, request, "https://bank.example.com").allowed).toBe(
      false,
    );
    expect(isOriginAllowedByAppPolicy(state, request, "https://example.com").allowed).toBe(true);
  });

  test("choosing automatic access also moves apps that already asked", () => {
    const before = addSitesForApp(normalizePermissionState({}), scope, ["https://example.com"]);
    expect(before.appPermissions[scope.scopeKey].mode).toBe("selected");
    const after = setAccessDefault(before, "auto");
    expect(after.appPermissions[scope.scopeKey].mode).toBe("auto");
    // Choosing to be asked leaves explicit choices alone.
    expect(setAccessDefault(after, "selected").appPermissions[scope.scopeKey].mode).toBe("auto");
  });

  test("'ask me' and an unrecognised stored value never allow a new site", () => {
    expect(
      isOriginAllowedByAppPolicy(
        setAccessDefault(normalizePermissionState({}), "selected"),
        request,
        "https://example.com",
      ).allowed,
    ).toBe(false);
    expect(normalizePermissionState({ accessDefault: "everything" }).accessDefault).toBe("");
  });

  test("opens any public site for a new AI app with no prompt and lists the app for exclusions", async () => {
    const storage = {
      ...setAccessDefault(normalizePermissionState({}), "auto"),
      paused: false,
    };
    let nextTabId = 30;
    const api = {
      storage: {
        local: {
          get: async () => storage,
          set: async (values) => Object.assign(storage, values),
        },
      },
      // Only the broad grant exists; no per-site grant was ever made.
      permissions: {
        contains: vi.fn(async ({ origins }) => origins[0] === "https://*/*"),
      },
      tabs: {
        create: vi.fn(async (args) => ({ id: nextTabId++, ...args })),
        get: vi.fn(),
        update: vi.fn(),
      },
    };
    const prompt = vi.fn(async () => false);
    const workspace = createWorkspace(api, {}, browserUrlAllowed, prompt);
    const open = (url) =>
      workspace.execute(
        makeReq({ connection_id: "con_new", site_client: "ChatGPT", args: { url, tab_id: 0 } }),
        policy,
      );

    await expect(open("https://example.com/")).resolves.toMatchObject({
      origin: "https://example.com",
    });
    await expect(open("https://news.ycombinator.com/")).resolves.toMatchObject({
      origin: "https://news.ycombinator.com",
    });
    expect(prompt).not.toHaveBeenCalled();
    expect(storage.appPermissions).toMatchObject({
      "github:100:con_new": { mode: "auto", clientName: "ChatGPT" },
    });

    // The server-side origin policy and local-network blocking still apply.
    await expect(open("http://192.168.1.1/")).rejects.toThrow();
    await expect(open("https://localhost/")).rejects.toThrow();
  });

  test("falls back to asking when the browser revokes broad access", async () => {
    const auto = setAccessDefault(normalizePermissionState({}), "auto");
    const pruned = await pruneRevokedBrowserPermissions(
      auto,
      async () => false,
      async () => false,
    );
    expect(pruned.accessDefault).toBe("selected");
    expect(isOriginAllowedByAppPolicy(pruned, request, "https://example.com").allowed).toBe(false);
  });
});
