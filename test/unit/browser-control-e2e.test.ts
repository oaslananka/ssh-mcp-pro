import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  BrowserBridgeDispatcher,
  executeBrowserAction,
} from "../../src/remote/agent-browser-bridge-dispatch.js";
import {
  inspectBrowserHostStatus,
  installBrowserHost,
  runAgentBrowserCommand,
  uninstallBrowserHost,
  type BrowserRegistryAdapter,
} from "../../src/remote/agent-browser-installer.js";
import { AgentBrowserRuntime } from "../../src/remote/agent-browser-runtime.js";
import { BrowserControlSession } from "../../src/remote/browser-control-session.js";
import {
  agentSupportsBrowser,
  describeBrowserAccess,
} from "../../src/remote/browser-device-policy.js";
import {
  makeManagedBrowserHostManifest,
  planManagedBrowserHostRegistration,
} from "../../src/remote/browser-native-manifest.js";
import { dashboardPolicyInput } from "../../src/remote/desktop-support.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { RemoteStore } from "../../src/remote/store.js";
import { callAuthorizedBrowserTool } from "../../src/remote/control-plane-browser.js";
import type {
  ActionRequestEnvelope,
  RemoteAgentRecord,
  RemotePrincipal,
} from "../../src/remote/types.js";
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

function makeAgentRecord(overrides: Partial<RemoteAgentRecord> = {}): RemoteAgentRecord {
  const policy = createAgentPolicy("full-admin");
  return {
    id: "agt_1",
    userId: "usr_1",
    alias: "workstation",
    publicKey: "pk",
    status: "online",
    profile: "full-admin",
    policy,
    policyVersion: 2,
    hostMetadata: { agentVersion: "1.25.0", platform: "win32" },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("device browser policy independence", () => {
  test("stays off by default even on full-admin and stays independent of desktop and profile", () => {
    const agent = makeAgentRecord();
    expect(describeBrowserAccess(agent)).toEqual({
      supported: true,
      read: false,
      control: false,
      allowed_origins: [],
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

    // Wildcard sites are rejected.
    expect(() =>
      dashboardPolicyInput(agent, { allowBrowserOrigins: ["https://*.example.com"] }),
    ).toThrow("not an explicit allowed site");
  });
});

describe("extension session controller security invariants", () => {
  test("enforces local share, exact origin, document navigation invalidation, expiry, pause, and consequential approvals", async () => {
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
      durationMs: 300_000,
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
      durationMs: 120_000,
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

    // TTL expiry automatically terminates sharing.
    ctrl.startShare({
      tabId: 7,
      url: "https://docs.example.com/a",
      title: "Docs",
      mode: "read",
      durationMs: 60_000,
    });
    now += 61_000;
    expect(ctrl.authorize("page.read", authority, 7, "https://docs.example.com/a").ok).toBe(false);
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
  test("installs idempotently, upgrades, detects conflicts, and uninstalls cleanly", () => {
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

    const first = installBrowserHost(env, { browser: "chrome,edge,firefox" });
    expect(first.targets.every((t) => t.action === "installed")).toBe(true);

    const repeat = installBrowserHost(env, { browser: "chrome,edge,firefox" });
    expect(repeat.targets.every((t) => t.action === "unchanged")).toBe(true);

    const statusOk = inspectBrowserHostStatus(env, "chrome,edge,firefox");
    expect(statusOk.every((s) => s.healthy && s.installedVersion === "1.25.0")).toBe(true);

    // Upgrade to 1.26.0 detects mismatch in status and upgrades cleanly.
    const envUpgrade = { ...env, packageVersion: "1.26.0" };
    expect(inspectBrowserHostStatus(envUpgrade, "chrome")[0]?.issues).toContain(
      "version_mismatch:1.25.0->1.26.0",
    );
    const upgraded = installBrowserHost(envUpgrade, { browser: "chrome,edge,firefox" });
    expect(upgraded.targets.every((t) => t.action === "upgraded")).toBe(true);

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
    const uninstalled = uninstallBrowserHost(envUpgrade, "chrome,edge,firefox");
    expect(uninstalled.removed).toEqual(["edge", "firefox"]);
    expect(uninstalled.skippedConflicts).toEqual(["chrome"]);
  }, 15_000);
});

describe("production extension deterministic packaging", () => {
  test("produces byte-identical Chromium and Firefox store ZIPs with minimal permissions", () => {
    const out1 = makeTempDir("ssh-mcp-ext-1-");
    const out2 = makeTempDir("ssh-mcp-ext-2-");
    const r1 = buildProductionBrowserExtensions(out1);
    const r2 = buildProductionBrowserExtensions(out2);

    expect(r1.packages.chromium.sha256).toBe(r2.packages.chromium.sha256);
    expect(r1.packages.firefox.sha256).toBe(r2.packages.firefox.sha256);
    expect(r1.packages.chromium.permissions).toEqual([
      "activeTab",
      "scripting",
      "tabs",
      "nativeMessaging",
    ]);
    const ffManifest = JSON.parse(readFileSync(join(out1, "firefox", "manifest.json"), "utf8"));
    expect(ffManifest.browser_specific_settings.gecko.data_collection_permissions.required).toEqual(
      ["none"],
    );
  });
});

function makeFakeSocket(failWrite = false): {
  socket: Socket;
  written: Buffer[];
} {
  const emitter = new EventEmitter();
  const written: Buffer[] = [];
  const socket = Object.assign(emitter, {
    write(chunk: Buffer) {
      if (failWrite) throw new Error("write failed");
      written.push(Buffer.from(chunk));
      return true;
    },
  }) as unknown as Socket;
  return { socket, written };
}

function makeAction(overrides: Partial<ActionRequestEnvelope> = {}): ActionRequestEnvelope {
  return {
    type: "action.request",
    action_id: "act_1",
    agent_id: "agt_1",
    user_id: "usr_1",
    connection_id: "conn_1",
    grant_revision: 1,
    tool: "browser_read_page",
    capability: "browser.read",
    args: { tab_id: 1, allow_submit: true, approved: true, auto_approve: true },
    policy_version: 1,
    issued_at: new Date().toISOString(),
    deadline: new Date(Date.now() + 30_000).toISOString(),
    nonce: "nonce_1",
    signature: "sig",
    ...overrides,
  };
}

describe("BrowserControlSession full branch coverage", () => {
  test("covers share validation, pause/resume, permits, consequential approvals, and snapshot", async () => {
    let now = 1000;
    const session = new BrowserControlSession(() => now);
    const doc = {
      tabId: 1,
      documentId: "doc_1",
      url: "https://docs.example.com/a",
      incognito: false,
    };
    const policy = {
      connectionId: "conn_1",
      grantRevision: 1,
      policyVersion: 2,
      transportId: "tr_1",
      allowedOrigins: ["https://docs.example.com"],
      canRead: true,
      canControl: true,
    };
    // Empty snapshot and invalid grants fail closed.
    expect(session.snapshot().active).toBe(false);
    expect(session.pause()).toBe(false);
    expect(session.resume()).toBe(false);
    expect(
      session.share({
        connectionId: "conn_1",
        grantRevision: 1,
        policyVersion: 2,
        transportId: "tr_1",
        document: doc,
        mode: "control",
        ttlMs: 0,
      }),
    ).toBe(false);

    // Valid share, snapshot, permits, pause/resume.
    expect(
      session.share({
        connectionId: "conn_1",
        grantRevision: 1,
        policyVersion: 2,
        transportId: "tr_1",
        document: doc,
        mode: "control",
        ttlMs: 60_000,
      }),
    ).toBe(true);
    expect(session.snapshot()).toMatchObject({ active: true, paused: false, mode: "control" });
    expect(session.permits("page.read", doc, policy)).toBe(true);
    expect(session.permits("page.click", doc, policy)).toBe(true);
    expect(session.permits("page.click", doc, { ...policy, canControl: false })).toBe(false);
    expect(session.permits("page.read", doc, { ...policy, connectionId: "other" })).toBe(false);
    expect(session.permits("page.read", { ...doc, tabId: 99 }, policy)).toBe(false);

    // Pause blocks permits and approvals; resume restores.
    expect(session.pause()).toBe(true);
    expect(session.permits("page.read", doc, policy)).toBe(false);
    expect(await session.requestActionApproval("req_0", "page.click", "Save", doc)).toBe(false);
    expect(session.resume()).toBe(true);

    // Consequential approval: superseding resolves prior false; approve resolves true.
    const approvalPromise = session.requestActionApproval("req_1", "page.click", "Save", doc);
    expect(session.snapshot().pendingApproval?.requestId).toBe("req_1");
    const supersededPromise = session.requestActionApproval("req_dup", "page.click", "Save", doc);
    expect(await approvalPromise).toBe(false);
    expect(session.resolveActionApproval("wrong", true)).toBe(false);
    expect(session.resolveActionApproval("req_dup", true)).toBe(true);
    expect(await supersededPromise).toBe(true);

    // Consequential approval: deny path.
    const denyPromise = session.requestActionApproval("req_2", "page.click", "Delete", doc);
    expect(session.resolveActionApproval("req_2", false)).toBe(false);
    expect(await denyPromise).toBe(false);

    // Origin mismatch stops sharing.
    expect(
      session.permits("page.read", doc, { ...policy, allowedOrigins: ["https://other.example"] }),
    ).toBe(false);
    expect(session.snapshot().active).toBe(false);

    // Expiry terminates sharing and resume fails.
    session.share({
      connectionId: "conn_1",
      grantRevision: 1,
      policyVersion: 2,
      transportId: "tr_1",
      document: doc,
      mode: "read",
      ttlMs: 10_000,
    });
    now += 20_000;
    expect(session.permits("page.read", doc, policy)).toBe(false);
    expect(session.resume()).toBe(false);

    // Non-monotonic clock fail-closed.
    now -= 5_000;
    expect(session.snapshot().active).toBe(false);
  });
});

describe("BrowserBridgeDispatcher and executeBrowserAction coverage", () => {
  test("handles lifecycle, responses, errors, size limits, pause, disconnect, and revoke", async () => {
    const dispatcher = new BrowserBridgeDispatcher();
    const policy = createAgentPolicy("operations");
    policy.capabilities["browser.read"] = true;
    policy.allowBrowserOrigins = ["https://docs.example.com"];

    // No connected extension -> denied; invalid action -> denied.
    expect((await dispatcher.dispatch(makeAction(), policy, 1000)).ok).toBe(false);
    expect(
      (await dispatcher.dispatch(makeAction({ connection_id: undefined }), policy, 1000)).ok,
    ).toBe(false);

    // Register socket, hello unpaused, dispatch list_tabs and receive ok response.
    const { socket, written } = makeFakeSocket();
    dispatcher.registerSocket(socket, "ext-1");
    expect(dispatcher.handleClientMessage(socket, { type: "unknown" })).toBe(false);
    expect(
      dispatcher.handleClientMessage(socket, {
        type: "hello",
        browser: { name: "Chrome" },
        paused: false,
      }),
    ).toBe(true);

    const p1 = dispatcher.dispatch(
      makeAction({ tool: "browser_list_tabs", args: { browser: "chrome" } }),
      policy,
      5000,
    );
    const frame1 = JSON.parse(written.at(-1)!.subarray(4).toString("utf8")) as { id: string };
    expect(
      dispatcher.handleClientMessage(socket, {
        type: "response",
        id: frame1.id,
        ok: true,
        result: { tabs: [] },
      }),
    ).toBe(true);
    expect(await p1).toEqual({ ok: true, result: { tabs: [] } });

    // Error response and oversized response fail closed.
    const p2 = dispatcher.dispatch(makeAction(), policy, 5000);
    const frame2 = JSON.parse(written.at(-1)!.subarray(4).toString("utf8")) as { id: string };
    dispatcher.handleClientMessage(socket, {
      type: "response",
      id: frame2.id,
      ok: false,
      error: { code: "CAPABILITY_DENIED", message: "No control" },
    });
    expect(await p2).toEqual({
      ok: false,
      error: { code: "CAPABILITY_DENIED", message: "No control" },
    });

    const p3 = dispatcher.dispatch(makeAction(), policy, 5000);
    const frame3 = JSON.parse(written.at(-1)!.subarray(4).toString("utf8")) as { id: string };
    dispatcher.handleClientMessage(socket, {
      type: "response",
      id: frame3.id,
      ok: true,
      result: { huge: "x".repeat(950_000) },
    });
    expect((await p3).ok).toBe(false);

    // Pause aborts in-flight work; revokeAll broadcasts and aborts.
    const p4 = dispatcher.dispatch(makeAction(), policy, 5000);
    dispatcher.handleClientMessage(socket, { type: "status", paused: true });
    expect((await p4).ok).toBe(false);

    dispatcher.handleClientMessage(socket, { type: "status", paused: false });
    const p5 = dispatcher.dispatch(makeAction(), policy, 5000);
    dispatcher.revokeAll("owner revoked");
    expect((await p5).ok).toBe(false);

    // Disconnect aborts in-flight work.
    const p6 = dispatcher.dispatch(makeAction(), policy, 5000);
    socket.emit("close");
    expect((await p6).ok).toBe(false);

    // Write failure returns POLICY_DENIED.
    const broken = makeFakeSocket(true);
    dispatcher.registerSocket(broken.socket, "ext-broken");
    dispatcher.handleClientMessage(broken.socket, { type: "hello", paused: false });
    expect((await dispatcher.dispatch(makeAction(), policy, 5000)).ok).toBe(false);

    // executeBrowserAction branches.
    await expect(executeBrowserAction(makeAction(), 10, undefined)).rejects.toMatchObject({
      code: "UNSUPPORTED_PLATFORM",
    });
    await expect(
      executeBrowserAction(makeAction(), 10, async () => ({
        ok: false,
        error: { code: "POLICY_DENIED", message: "denied" },
      })),
    ).rejects.toMatchObject({ code: "POLICY_DENIED" });
    await expect(
      executeBrowserAction(makeAction(), 10, async () => ({
        ok: true,
        result: { blob: "a".repeat(950_000) },
      })),
    ).rejects.toMatchObject({ code: "OUTPUT_TRUNCATED" });
    const okExec = await executeBrowserAction(makeAction(), 10, async () => ({
      ok: true,
      result: { title: "Hello" },
    }));
    expect(okExec.stdout).toBe('{"title":"Hello"}');
  });
});

describe("browser policy, control-plane, manifest, and runtime edge coverage", () => {
  test("validates browser version gates, invalid policy inputs, and Linux/Windows manifest plans", () => {
    expect(agentSupportsBrowser("1.24.0", "1.25.0")).toBe(false);
    expect(agentSupportsBrowser("1.25.0", "1.25.0")).toBe(true);
    const oldAgent = makeAgentRecord({ hostMetadata: { agentVersion: "1.23.0" } });
    expect(() => dashboardPolicyInput(oldAgent, { browser: "invalid" })).toThrow(
      "off, read or control",
    );
    expect(() => dashboardPolicyInput(oldAgent, { browser: "read" })).toThrow("Update the agent");
    expect(() =>
      dashboardPolicyInput(makeAgentRecord(), { allowBrowserOrigins: "not-array" }),
    ).toThrow();

    expect(() => makeManagedBrowserHostManifest("chromium", "/abs/host", ["bad-id"])).toThrow(
      "Invalid Chromium extension ID",
    );
    expect(() => makeManagedBrowserHostManifest("gecko", "/abs/host", ["bad"])).toThrow(
      "Invalid Firefox extension ID",
    );
    for (const browser of [
      "chrome",
      "edge",
      "chromium",
      "chrome-for-testing",
      "firefox",
    ] as const) {
      const linuxPlan = planManagedBrowserHostRegistration({
        platform: "linux",
        browser,
        baseDir: "/home/u/.local/share/ssh-mcp-pro/browser-host",
        homeDir: "/home/u",
        nodeExecutable: "/usr/bin/node",
        hostScript: "/opt/host.js",
      });
      expect(linuxPlan.manifestFile).toContain("io.github.oaslananka.ssh_mcp_pro.json");
      const winPlan = planManagedBrowserHostRegistration({
        platform: "win32",
        browser,
        baseDir: String.raw`C:\Users\u\AppData\Local\ssh-mcp-pro\browser-host`,
        homeDir: String.raw`C:\Users\u`,
        nodeExecutable: String.raw`C:\Program Files\nodejs\node.exe`,
        hostScript: String.raw`C:\app\host.js`,
      });
      expect(winPlan.registryKey).toContain("NativeMessagingHosts");
    }

    expect(() => runAgentBrowserCommand(["browser", "bogus"], "1.25.0")).toThrow("Usage:");
    const check = runAgentBrowserCommand(["browser", "status", "--browser", "chrome"], "1.25.0");
    expect(check.version).toBe("1.25.0");
  });

  test("covers control-plane browser error responses and runtime policyUpdated()", async () => {
    const dir = makeTempDir("ssh-mcp-browser-cp2-");
    const store = new RemoteStore(join(dir, "store.sqlite"));
    try {
      const now = new Date().toISOString();
      store.upsertUser({
        internalId: "usr_2",
        id: "gh-2",
        login: "owner2",
        name: "Owner2",
        email: "o2@example.com",
        now,
      });
      const policy = createAgentPolicy("operations");
      policy.capabilities["browser.read"] = true;
      policy.allowBrowserOrigins = ["https://docs.example.com"];
      const agent = makeAgentRecord({ id: "agt_2", userId: "usr_2", policy, policyVersion: 1 });
      store.insertAgent(agent);
      store.insertClient({
        id: "ocl_2",
        clientId: "cli_2",
        clientName: "Claude",
        redirectUris: ["https://claude.ai/callback"],
        grantTypes: ["authorization_code"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: now,
      });
      const connectionId = store.createOAuthConnection("usr_2", "cli_2", now, false);
      store.setOAuthConnectionDevices("usr_2", connectionId, [agent.id], now);
      const principal: RemotePrincipal = {
        userId: "usr_2",
        provider: "github",
        clientId: "cli_2",
        connectionId,
        scopes: ["browser:read"],
        capabilities: ["browser.read"],
      };
      const baseRes = {
        type: "action.result" as const,
        action_id: "a2",
        agent_id: agent.id,
        nonce: "n2",
        started_at: now,
        finished_at: now,
        truncated: false,
        signature: "s",
      };
      // Preflight denied when principal lacks browser.control for control tool.
      await expect(
        callAuthorizedBrowserTool(
          {
            store,
            audit: () => {},
            dispatchAction: async () => ({ ...baseRes, status: "ok", stdout: "{}" }),
          },
          principal,
          agent,
          "browser_click",
          "browser.control",
          {},
        ),
      ).rejects.toMatchObject({ code: "POLICY_DENIED" });
      // Device returned error status.
      await expect(
        callAuthorizedBrowserTool(
          {
            store,
            audit: () => {},
            dispatchAction: async () => ({
              ...baseRes,
              status: "error",
              error_code: "UNSUPPORTED_PLATFORM",
              message: "offline bridge",
            }),
          },
          principal,
          agent,
          "browser_read_page",
          "browser.read",
          {},
        ),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_PLATFORM" });
      // Unreadable JSON / non-object stdout.
      await expect(
        callAuthorizedBrowserTool(
          {
            store,
            audit: () => {},
            dispatchAction: async () => ({ ...baseRes, status: "ok", stdout: "{bad" }),
          },
          principal,
          agent,
          "browser_read_page",
          "browser.read",
          {},
        ),
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
      await expect(
        callAuthorizedBrowserTool(
          {
            store,
            audit: () => {},
            dispatchAction: async () => ({ ...baseRes, status: "ok", stdout: "[]" }),
          },
          principal,
          agent,
          "browser_read_page",
          "browser.read",
          {},
        ),
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
      // Success returns device + parsed payload.
      const ok = await callAuthorizedBrowserTool(
        {
          store,
          audit: () => {},
          dispatchAction: async () => ({ ...baseRes, status: "ok", stdout: '{"title":"Docs"}' }),
        },
        principal,
        agent,
        "browser_read_page",
        "browser.read",
        {},
      );
      expect(ok).toEqual({ device: agent.alias, title: "Docs" });
    } finally {
      store.close();
    }

    const runtime = new AgentBrowserRuntime(
      join(dir, "agent.json"),
      () => createAgentPolicy("read-only"),
      { event: () => {} },
    );
    runtime.verifiedReady();
    runtime.policyUpdated();
    expect((await runtime.dispatch(makeAction(), 1000)).ok).toBe(false);
    await runtime.close();

    // Exercise active AgentBrowserRuntime start, policyUpdated restart, dispatch, and close.
    const prevEnv = process.env.SSH_MCP_AGENT_BROWSER;
    process.env.SSH_MCP_AGENT_BROWSER = "on";
    const rtDir = makeTempDir("ssh-mcp-rt-active-");
    const rtConfig = join(rtDir, "agent.json");
    writeFileSync(rtConfig, "{}\n", { mode: 0o600 });
    const browserPol = createAgentPolicy("operations");
    browserPol.capabilities["browser.read"] = true;
    browserPol.allowBrowserOrigins = ["https://docs.example.com"];
    const events: string[] = [];
    const activeRuntime = new AgentBrowserRuntime(rtConfig, () => browserPol, {
      event: (_level, name) => {
        events.push(name);
      },
    });
    try {
      activeRuntime.verifiedReady();
      await new Promise((r) => setTimeout(r, 350));
      const noExt = await activeRuntime.dispatch(makeAction(), 1000);
      expect(noExt.ok).toBe(false);
      activeRuntime.policyUpdated();
      await new Promise((r) => setTimeout(r, 250));
      expect(events.length).toBeGreaterThan(0);
    } finally {
      await activeRuntime.close();
      if (prevEnv === undefined) delete process.env.SSH_MCP_AGENT_BROWSER;
      else process.env.SSH_MCP_AGENT_BROWSER = prevEnv;
    }
  });
});
