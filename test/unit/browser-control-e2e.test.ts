import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  inspectBrowserHostStatus,
  installBrowserHost,
  uninstallBrowserHost,
  type BrowserRegistryAdapter,
} from "../../src/remote/agent-browser-installer.js";
import { BrowserControlSession } from "../../src/remote/browser-control-session.js";
import { describeBrowserAccess } from "../../src/remote/browser-device-policy.js";
import { dashboardPolicyInput } from "../../src/remote/desktop-support.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { RemoteStore } from "../../src/remote/store.js";
import { callAuthorizedBrowserTool } from "../../src/remote/control-plane-browser.js";
import { makeBrowserTestAgent as makeAgentRecord } from "../helpers/browser-control-fixtures.js";
import type { RemotePrincipal } from "../../src/remote/types.js";
import { ExtensionSessionController } from "../../apps/browser-extension/prod/session-core.js";
import { buildProductionBrowserExtensions } from "../../scripts/build-browser-extension-prod.mjs";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("device browser policy independence", () => {
  test("stays off by default even on full-admin and stays independent of desktop and profile", () => {
    const agent = makeAgentRecord();
    expect(describeBrowserAccess(agent)).toEqual({
      supported: true,
      read: false,
      control: false,
      allowed_origins: [],
      supports_shared_tabs: false,
    });

    const withBrowser = dashboardPolicyInput(agent, {
      browser: "read",
      allowBrowserOrigins: ["https://Example.COM/"],
    });
    expect((withBrowser.capabilities as Record<string, boolean>)["browser.read"]).toBe(true);
    expect((withBrowser.capabilities as Record<string, boolean>)["browser.control"]).toBe(false);
    expect((withBrowser.capabilities as Record<string, boolean>)["desktop.view"]).toBe(false);
    expect(withBrowser.allowBrowserOrigins).toEqual(["https://example.com"]);

    // Changing desktop preserves browser level and allowed sites.
    const browserAgent = makeAgentRecord({
      policy: {
        ...agent.policy,
        capabilities: {
          ...agent.policy.capabilities,
          "browser.read": true,
          "browser.control": true,
        },
        allowBrowserOrigins: ["https://example.com"],
      },
    });
    const afterDesktop = dashboardPolicyInput(browserAgent, { desktop: "view" });
    expect((afterDesktop.capabilities as Record<string, boolean>)["desktop.view"]).toBe(true);
    expect((afterDesktop.capabilities as Record<string, boolean>)["browser.control"]).toBe(true);
    expect(afterDesktop.allowBrowserOrigins).toEqual(["https://example.com"]);

    // New native agents can use any site on the tab explicitly shared locally,
    // without forcing the owner to maintain a second per-site list.
    const newer = makeAgentRecord({
      hostMetadata: { agentVersion: "1.25.2", platform: "win32" },
    });
    expect(describeBrowserAccess(newer).supports_shared_tabs).toBe(true);
    const sharedPolicy = dashboardPolicyInput(newer, { browser: "control" });
    expect(sharedPolicy.allowBrowserOrigins).toEqual(["shared-tabs"]);
    expect(
      dashboardPolicyInput(newer, { browser: "read", allowBrowserOrigins: ["https://docs.test"] })
        .allowBrowserOrigins,
    ).toEqual(["https://docs.test"]);

    // Older native agents must not be handed a token they cannot recognize.
    expect(() =>
      dashboardPolicyInput(agent, { browser: "control", allowBrowserOrigins: ["shared-tabs"] }),
    ).toThrow("Update the agent");

    // Wildcard sites are rejected.
    expect(() =>
      dashboardPolicyInput(agent, { allowBrowserOrigins: ["https://*.example.com"] }),
    ).toThrow("not an explicit allowed site");
  });
});

describe("explicitly shared websites without a site list", () => {
  test("only exposes an explicitly shared tab and keeps other origins/tabs inaccessible", () => {
    const ctrl = new ExtensionSessionController();
    const authority = {
      connection_id: "conn_1",
      grant_revision: 1,
      can_read: true,
      can_control: true,
      allowed_origins: ["shared-tabs"],
    };
    expect(ctrl.authorize("page.read", authority, 7, "https://one.example/a").ok).toBe(false);
    ctrl.startShare({ tabId: 7, url: "https://one.example/a", title: "One", mode: "control" });
    expect(ctrl.authorize("page.read", authority, 7, "https://one.example/a").ok).toBe(true);
    expect(ctrl.authorize("page.read", authority, 9, "https://one.example/a").ok).toBe(false);
    expect(ctrl.authorize("page.read", authority, 7, "https://other.example/a").ok).toBe(false);
    expect(ctrl.getState().active).toBe(false); // origin departure cancels the share
    ctrl.startShare({ tabId: 9, url: "https://two.example/", title: "Two", mode: "read" });
    expect(ctrl.authorize("page.read", authority, 9, "https://two.example/").ok).toBe(true);
    expect(ctrl.authorize("page.click", authority, 9, "https://two.example/").ok).toBe(false);
    ctrl.stop();
    expect(ctrl.authorize("page.read", authority, 9, "https://two.example/").ok).toBe(false);
  });
});

describe("extension session controller security invariants", () => {
  test("enforces local share, exact origin, document navigation invalidation, pause, and consequential approvals", async () => {
    let now = 1_000_000;
    const ctrl = new ExtensionSessionController(() => now);
    const authority = {
      connection_id: "conn_1",
      grant_revision: 3,
      can_read: true,
      can_control: true,
      allowed_origins: ["https://docs.example.com"],
    };

    // Denied before user shares a tab.
    expect(ctrl.authorize("page.read", authority, 7, "https://docs.example.com/a").ok).toBe(false);

    // Share tab 7 in read-only mode.
    const shared = ctrl.startShare({
      tabId: 7,
      url: "https://docs.example.com/a",
      title: "Docs",
      mode: "read",
    });
    expect(shared.active).toBe(true);
    const initialToken = shared.session?.documentToken;

    // Read succeeds on shared tab; control denied in read mode; other tab denied; other origin denied.
    expect(ctrl.authorize("page.read", authority, 7, "https://docs.example.com/a").ok).toBe(true);
    expect(ctrl.authorize("page.click", authority, 7, "https://docs.example.com/a").ok).toBe(false);
    expect(ctrl.authorize("page.read", authority, 99, "https://docs.example.com/a").ok).toBe(false);
    expect(
      ctrl.authorize(
        "page.read",
        { ...authority, allowed_origins: ["https://other.example.com"] },
        7,
        "https://docs.example.com/a",
      ).ok,
    ).toBe(false);

    // Same-origin navigation rotates document token (invalidates stale element refs).
    ctrl.handleTabUpdated(7, "https://docs.example.com/b", "Docs B");
    expect(ctrl.getState().session?.documentToken).not.toBe(initialToken);

    // Pause blocks dispatch; resume restores it.
    ctrl.pause();
    expect(ctrl.authorize("page.read", authority, 7, "https://docs.example.com/b").ok).toBe(false);
    ctrl.resume();
    expect(ctrl.authorize("page.read", authority, 7, "https://docs.example.com/b").ok).toBe(true);

    // Grant revision change immediately stops sharing and denies.
    expect(
      ctrl.authorize(
        "page.read",
        { ...authority, grant_revision: 4 },
        7,
        "https://docs.example.com/b",
      ).ok,
    ).toBe(false);
    expect(ctrl.getState().active).toBe(false);

    // Control session consequential approval and denial flow.
    ctrl.startShare({
      tabId: 7,
      url: "https://docs.example.com/form",
      title: "Form",
      mode: "control",
    });
    const pendingPromise = ctrl.requestApproval({
      op: "page.click",
      summary: 'Click button "Delete project"',
      origin: "https://docs.example.com",
      timeoutMs: 10_000,
    });
    const pendingId = ctrl.getState().pendingApproval?.id;
    expect(pendingId).toBeTruthy();
    expect(ctrl.decideApproval(pendingId!, false)).toBe(true);
    expect(await pendingPromise).toEqual({ approved: false, reason: "Denied by user" });

    // Cross-origin navigation immediately stops sharing.
    ctrl.handleTabUpdated(7, "https://evil.example.net/phish", "Other");
    expect(ctrl.getState().active).toBe(false);

    // Idle sharing persists until explicitly stopped or revoked.
    ctrl.startShare({
      tabId: 7,
      url: "https://docs.example.com/a",
      title: "Docs",
      mode: "read",
    });
    now += 24 * 60 * 60 * 1000;
    expect(ctrl.authorize("page.read", authority, 7, "https://docs.example.com/a").ok).toBe(true);
    ctrl.stop();
    expect(ctrl.authorize("page.read", authority, 7, "https://docs.example.com/a").ok).toBe(false);
  });

  test("rejects a late approval even when the browser timer has not fired", async () => {
    let now = 1_000;
    const controller = new ExtensionSessionController(() => now);
    controller.startShare({ tabId: 7, url: "https://docs.example.com", mode: "control" });
    const pending = controller.requestApproval({
      op: "page.click",
      summary: "Click fixture",
      origin: "https://docs.example.com",
      timeoutMs: 1000,
    });
    const id = controller.getState().pendingApproval?.id;
    now += 1001;
    expect(controller.decideApproval(id!, true)).toBe(false);
    expect(await pending).toMatchObject({ approved: false });
    expect(controller.getState().pendingApproval).toBeNull();
  });
  test("BrowserControlSession rejects stale document element refs", () => {
    const session = new BrowserControlSession(() => 1000);
    const doc = {
      tabId: 1,
      documentId: "doc_1",
      url: "https://docs.example.com/page",
      incognito: false,
    };
    const started = session.share({
      connectionId: "conn_1",
      grantRevision: 1,
      policyVersion: 1,
      transportId: "tr_1",
      document: doc,
      mode: "control",
      ttlMs: 60_000,
    });
    expect(started).toBe(true);
    session.registerDocumentRefs(doc, [
      { ref: "e1", tag: "button", label: "Save", sensitive: false, consequential: true },
    ]);
    expect(session.resolveElementRef(doc, "e1")?.label).toBe("Save");
    expect(session.resolveElementRef({ ...doc, documentId: "doc_2" }, "e1")).toBeUndefined();
    session.documentChanged(1);
    expect(session.resolveElementRef(doc, "e1")).toBeUndefined();
  });
});

describe("control-plane browser authority fail-closed dispatch", () => {
  test("rejects response if OAuth connection is revoked mid-flight", async () => {
    const dir = makeTempDir("ssh-mcp-browser-cp-");
    const store = new RemoteStore(join(dir, "store.sqlite"));
    try {
      const now = new Date().toISOString();
      store.upsertUser({
        internalId: "usr_owner",
        id: "gh-1",
        login: "owner",
        name: "Owner",
        email: "owner@example.com",
        now,
      });
      const policy = createAgentPolicy("operations");
      policy.capabilities["browser.read"] = true;
      policy.allowBrowserOrigins = ["https://docs.example.com"];
      const agent = makeAgentRecord({
        id: "agt_laptop",
        userId: "usr_owner",
        alias: "laptop",
        profile: "operations",
        policy,
        policyVersion: 1,
      });
      store.insertAgent(agent);
      store.insertClient({
        id: "ocl_1",
        clientId: "cli_1",
        clientName: "Claude",
        redirectUris: ["https://claude.ai/callback"],
        grantTypes: ["authorization_code"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: now,
      });
      const connectionId = store.createOAuthConnection("usr_owner", "cli_1", now, false);
      store.setOAuthConnectionDevices("usr_owner", connectionId, [agent.id], now);
      const principal: RemotePrincipal = {
        userId: "usr_owner",
        provider: "github",
        clientId: "cli_1",
        connectionId,
        scopes: ["browser:read"],
        capabilities: ["browser.read"],
      };
      const audits: string[] = [];
      await expect(
        callAuthorizedBrowserTool(
          {
            store,
            audit: (e) => audits.push(e.eventType),
            dispatchAction: async () => {
              // Simulate owner revoking the OAuth connection while browser action is in flight.
              store.revokeOAuthConnection("usr_owner", connectionId, now);
              return {
                type: "action.result",
                action_id: "a1",
                agent_id: agent.id,
                nonce: "n1",
                status: "ok",
                exit_code: 0,
                stdout: JSON.stringify({ title: "Secret" }),
                stderr: "",
                started_at: now,
                finished_at: now,
                truncated: false,
                signature: "sig",
              };
            },
          },
          principal,
          agent,
          "browser_read_page",
          "browser.read",
          {},
        ),
      ).rejects.toThrow("authorization changed before completion");
      expect(audits).toContain("browser_action_revoked_in_flight");
    } finally {
      store.close();
    }
  });
});

describe("native host installer lifecycle and conflict safety", () => {
  test.skipIf(process.platform === "win32")(
    "preserves a separately registered Chrome for Testing host during other removals",
    () => {
      const dir = makeTempDir("ssh-mcp-cft-");
      const env = {
        platform: "linux" as const,
        homeDir: dir,
        nodeExecutable: process.execPath,
        hostScript: join(dir, "browser-native-bin.js"),
        packageVersion: "1.25.0",
      };
      const id = "abcdefghijklmnopabcdefghijklmnop";
      installBrowserHost(env, { browser: "chrome-for-testing,firefox", extensionIds: [id] });
      expect(uninstallBrowserHost(env, "firefox").skippedConflicts).toEqual([]);
      expect(inspectBrowserHostStatus(env, "chrome-for-testing")[0]?.healthy).toBe(true);
      expect(() =>
        installBrowserHost(env, { browser: "chrome", extensionIds: ["a".repeat(32)] }),
      ).toThrow("Select every installed Chromium browser");
      const launcher = inspectBrowserHostStatus(env, "chrome-for-testing")[0]!.launcher;
      expect(uninstallBrowserHost(env, "chrome-for-testing").removed).toEqual([
        "chrome-for-testing",
      ]);
      expect(() => readFileSync(launcher, "utf8")).toThrow();
    },
  );
  test(
    "installs idempotently, upgrades, detects conflicts, and uninstalls cleanly",
    () => {
      const dir = makeTempDir("ssh-mcp-browser-inst-");
      const hostScript = join(dir, "browser-native-bin.js");
      writeFileSync(hostScript, "// host\n", "utf8");
      const regMap = new Map<string, string>();
      const registry: BrowserRegistryAdapter = {
        readDefault: (key) => regMap.get(key),
        writeDefault: (key, value) => {
          regMap.set(key, value);
        },
        deleteKey: (key) => {
          regMap.delete(key);
        },
      };
      const platform = process.platform === "win32" ? "win32" : "linux";
      const env = {
        platform: platform as "win32" | "linux",
        homeDir: dir,
        localAppData: dir,
        nodeExecutable: process.execPath,
        hostScript,
        packageVersion: "1.25.0",
        registry,
      };

      const storeId = "abcdefghijklmnopabcdefghijklmnop";
      const first = installBrowserHost(env, {
        browser: "chrome,edge,firefox",
        extensionIds: [storeId],
      });
      expect(first.targets.every((t) => t.action === "installed")).toBe(true);

      const repeat = installBrowserHost(env, { browser: "chrome,edge,firefox" });
      expect(repeat.targets.every((t) => t.action === "unchanged")).toBe(true);

      const statusOk = inspectBrowserHostStatus(env, "chrome,edge,firefox");
      const chromeFile = statusOk.find((s) => s.browser === "chrome")!.manifestFile;
      expect(JSON.parse(readFileSync(chromeFile, "utf8")).allowed_origins).toEqual([
        "chrome-extension://" + storeId + "/",
      ]);
      expect(statusOk.every((s) => s.healthy && s.installedVersion === "1.25.0")).toBe(true);

      // Upgrade to 1.26.0 detects mismatch in status and upgrades cleanly.
      const envUpgrade = { ...env, packageVersion: "1.26.0" };
      expect(inspectBrowserHostStatus(envUpgrade, "chrome")[0]?.issues).toContain(
        "version_mismatch:1.25.0->1.26.0",
      );
      const upgraded = installBrowserHost(envUpgrade, { browser: "chrome,edge,firefox" });
      expect(upgraded.targets.every((t) => t.action === "upgraded")).toBe(true);

      expect(JSON.parse(readFileSync(chromeFile, "utf8")).allowed_origins).toEqual([
        "chrome-extension://" + storeId + "/",
      ]);
      // Foreign conflict is refused rather than overwritten.
      if (platform === "win32") {
        const chromeKey = statusOk.find((s) => s.browser === "chrome")?.registryKey!;
        regMap.set(chromeKey, join(dir, "other-vendor.json"));
      } else {
        const chromeManifest = statusOk.find((s) => s.browser === "chrome")?.manifestFile!;
        writeFileSync(chromeManifest, JSON.stringify({ name: "foreign", path: "/other" }), "utf8");
      }
      expect(() => installBrowserHost(envUpgrade, { browser: "chrome" })).toThrow(
        "Conflicting native host registration",
      );

      // Uninstall removes owned Edge/Firefox entries and skips foreign Chrome entry.
      const launcher = statusOk[0]!.launcher;
      const originalLauncher = readFileSync(launcher, "utf8");
      const uninstalled = uninstallBrowserHost(envUpgrade, "chrome,edge,firefox");
      expect(uninstalled.removed).toEqual(["edge", "firefox"]);
      expect(uninstalled.skippedConflicts).toEqual(["chrome"]);
      expect(readFileSync(launcher, "utf8")).toBe(originalLauncher);
      expect(inspectBrowserHostStatus(envUpgrade, "chrome")[0]?.installedVersion).toBe("1.26.0");
    },
    process.platform === "win32" ? 120_000 : 15_000,
  );
});

describe("production extension deterministic packaging", () => {
  test("combined store packages retain native sharing and add opt-in agent tabs", () => {
    const a = makeTempDir("paired-build-");
    const b = makeTempDir("paired-rebuild-");
    const first = buildProductionBrowserExtensions(a, true);
    const next = buildProductionBrowserExtensions(b, true);
    for (const target of ["chromium", "firefox"] as const) {
      expect(first.packages[target].sha256).toBe(next.packages[target].sha256);
      const read = (name: string) => readFileSync(join(a, target, name), "utf8");
      const manifest = JSON.parse(read("manifest.json"));
      // Warning-bearing permissions are opt-in at runtime, never install-time.
      expect(manifest.permissions).toEqual(
        expect.arrayContaining(["activeTab", "scripting", "storage", "alarms"]),
      );
      expect(manifest.permissions).not.toContain("nativeMessaging");
      expect(manifest.permissions).not.toContain("tabs");
      // Chrome has no optional debugger permission, so DevTools control is declared up front.
      expect(manifest.permissions.includes("debugger")).toBe(target === "chromium");
      // Everything else full control needs is asked for once, together, when the person opts in.
      expect(manifest.optional_permissions).toEqual(
        expect.arrayContaining(["nativeMessaging", "tabs"]),
      );
      if (target === "firefox") {
        expect(manifest.optional_permissions).toEqual(
          expect.arrayContaining(["cookies", "history"]),
        );
      } else {
        // Purple Potassium: the Chrome Web Store rejects requested-but-uncalled permissions.
        for (const unused of [
          "tabGroups",
          "cookies",
          "history",
          "bookmarks",
          "sessions",
          "readingList",
          "webNavigation",
          "search",
          "topSites",
          "browsingData",
          "contentSettings",
          "idle",
          "system.cpu",
          "system.memory",
          "system.display",
          "system.storage",
          "management",
        ]) {
          expect(manifest.optional_permissions).not.toContain(unused);
        }
      }
      // Unused permissions are rejected by the Chrome Web Store, so they must not be requested.
      expect(manifest.optional_permissions).not.toContain("downloads");
      expect(manifest.optional_permissions).not.toContain("notifications");
      expect(manifest.optional_permissions).not.toContain("debugger");
      expect(manifest.host_permissions).toEqual(["https://ssh-mcp-pro.oaslananka.dev/*"]);
      expect(manifest.optional_host_permissions).toEqual(["https://*/*", "http://*/*"]);
      expect(manifest.content_scripts[0].js).toEqual(["direct/pair.js"]);
      expect(read("background.js")).toContain("./direct/background.js");
      expect(read("direct/origins.js")).toContain("browserUrlAllowed");
      expect(read("popup.html")).toContain("direct/popup.html");
      expect(read("direct/popup.html")).toContain("../popup.html");
      if (target === "firefox")
        expect(manifest.browser_specific_settings.gecko.id).toBe("browser-control@ssh-mcp-pro");
    }
  });
  test("toolbar popup has an intrinsic width independent of viewport sizing", () => {
    const out = makeTempDir("ssh-popup-size-");
    buildProductionBrowserExtensions(out);
    for (const target of ["chromium", "firefox"]) {
      const directory = join(out, target);
      const html = readFileSync(join(directory, "popup.html"), "utf8");
      const css = readFileSync(join(directory, "popup.css"), "utf8");
      expect(html).toContain('<body class="toolbar-popup">');
      const rule = css.match(/body\.toolbar-popup\s*\{([^}]+)\}/u)?.[1];
      expect(rule).toMatch(/(?:^|;)\s*width:\s*380px;/u);
      expect(rule).toMatch(/min-width:\s*380px;/u);
      expect(css).not.toMatch(/max-width:\s*100vw/u);
      expect(readFileSync(join(directory, "monitor.html"), "utf8")).not.toContain(
        'class="toolbar-popup"',
      );
    }
  });

  test("produces byte-identical Chromium and Firefox store ZIPs with minimal permissions", () => {
    const out1 = makeTempDir("ssh-mcp-ext-1-");
    const out2 = makeTempDir("ssh-mcp-ext-2-");
    const r1 = buildProductionBrowserExtensions(out1);
    const r2 = buildProductionBrowserExtensions(out2);

    expect(r1.packages.chromium.sha256).toBe(r2.packages.chromium.sha256);
    expect(r1.packages.firefox.sha256).toBe(r2.packages.firefox.sha256);
    expect(r1.packages.chromium.permissions).toEqual(["activeTab", "scripting", "sidePanel"]);
    expect(r1.packages.firefox.permissions).toEqual(["activeTab", "scripting"]);
    for (const target of ["chromium", "firefox"]) {
      const targetDir = join(out1, target);
      const manifest = JSON.parse(readFileSync(join(targetDir, "manifest.json"), "utf8"));
      expect(manifest.permissions).toEqual(
        target === "chromium"
          ? ["activeTab", "scripting", "sidePanel"]
          : ["activeTab", "scripting"],
      );
      expect(manifest.optional_permissions).toEqual(["nativeMessaging", "tabs"]);
      expect(manifest.host_permissions).toBeUndefined();
      expect(manifest.optional_host_permissions).toBeUndefined();
      expect(manifest.content_scripts).toBeUndefined();
      expect(manifest.options_ui).toEqual({ page: "monitor.html", open_in_tab: true });
      if (target === "chromium") {
        expect(manifest.side_panel).toEqual({ default_path: "monitor.html" });
        expect(manifest.sidebar_action).toBeUndefined();
      } else {
        expect(manifest.sidebar_action).toMatchObject({
          default_panel: "monitor.html",
          open_at_install: false,
        });
        expect(manifest.side_panel).toBeUndefined();
      }
      for (const name of [
        "monitor.html",
        "monitor.js",
        "monitor.css",
        "monitor-command.js",
        "activity.js",
      ]) {
        expect(readFileSync(join(targetDir, name), "utf8").length).toBeGreaterThan(0);
      }
      expect(manifest.icons).toEqual({
        16: "icons/icon-16.png",
        32: "icons/icon-32.png",
        48: "icons/icon-48.png",
        96: "icons/icon-96.png",
        128: "icons/icon-128.png",
      });
      expect(manifest.action.default_icon).toEqual({
        16: "icons/icon-16.png",
        32: "icons/icon-32.png",
      });
      for (const size of [16, 32, 48, 96, 128]) {
        const icon = readFileSync(join(targetDir, "icons", `icon-${size}.png`));
        expect(icon.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        expect(icon.readUInt32BE(16)).toBe(size);
        expect(icon.readUInt32BE(20)).toBe(size);
      }
    }
    const ffManifest = JSON.parse(readFileSync(join(out1, "firefox", "manifest.json"), "utf8"));
    expect(ffManifest.browser_specific_settings.gecko.strict_min_version).toBe("140.0");
    expect(ffManifest.browser_specific_settings.gecko.data_collection_permissions.required).toEqual(
      ["browsingActivity", "websiteContent", "websiteActivity"],
    );
    expect(ffManifest.incognito).toBe("not_allowed");
    expect(
      JSON.parse(readFileSync(join(out1, "chromium", "manifest.json"), "utf8")).incognito,
    ).toBe("not_allowed");
  });
});
