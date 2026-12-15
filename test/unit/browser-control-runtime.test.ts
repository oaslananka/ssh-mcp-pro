import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  BrowserBridgeDispatcher,
  executeBrowserAction,
} from "../../src/remote/agent-browser-bridge-dispatch.js";
import {
  cleanupManagedBaseFiles,
  ensureLinuxManifestDir,
  ensureManagedBaseDirs,
  readManagedText,
  writeManagedText,
} from "../../src/remote/agent-browser-host-fs.js";
import {
  installBrowserHost,
  runAgentBrowserCommand,
  uninstallBrowserHost,
} from "../../src/remote/agent-browser-installer.js";
import { AgentBrowserRuntime } from "../../src/remote/agent-browser-runtime.js";
import { BrowserControlSession } from "../../src/remote/browser-control-session.js";
import { agentSupportsBrowser } from "../../src/remote/browser-device-policy.js";
import {
  makeManagedBrowserHostManifest,
  planManagedBrowserHostRegistration,
} from "../../src/remote/browser-native-manifest.js";
import { callAuthorizedBrowserTool } from "../../src/remote/control-plane-browser.js";
import { dashboardPolicyInput } from "../../src/remote/desktop-support.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { RemoteStore } from "../../src/remote/store.js";
import type {
  ActionRequestEnvelope,
  RemoteAgentRecord,
  RemotePrincipal,
} from "../../src/remote/types.js";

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

function makeFakeSocket(failWrite = false): { socket: Socket; written: Buffer[] } {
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
    expect(session.permits("bogus" as "page.read", doc, policy)).toBe(false);
    expect(
      session.registerDocumentRefs(doc, [
        { ref: "bad", tag: "a", label: "x", sensitive: false, consequential: false },
        { ref: "e1", tag: "button", label: "Go", sensitive: false, consequential: false },
      ]),
    ).toBe(true);
    expect(session.resolveElementRef(doc, "bad")).toBeUndefined();

    expect(session.pause()).toBe(true);
    expect(session.registerDocumentRefs(doc, [])).toBe(false);
    expect(session.resolveElementRef(doc, "e1")).toBeUndefined();
    expect(session.permits("page.read", doc, policy)).toBe(false);
    expect(await session.requestActionApproval("req_0", "page.click", "Save", doc)).toBe(false);
    expect(session.resume()).toBe(true);

    const approvalPromise = session.requestActionApproval("req_1", "page.click", "Save", doc);
    expect(session.snapshot().pendingApproval?.requestId).toBe("req_1");
    const supersededPromise = session.requestActionApproval("req_dup", "page.click", "Save", doc);
    expect(await approvalPromise).toBe(false);
    expect(session.resolveActionApproval("wrong", true)).toBe(false);
    expect(session.resolveActionApproval("req_dup", true)).toBe(true);
    expect(await supersededPromise).toBe(true);

    const denyPromise = session.requestActionApproval("req_2", "page.click", "Delete", doc);
    expect(session.resolveActionApproval("req_2", false)).toBe(false);
    expect(await denyPromise).toBe(false);

    expect(
      session.permits("page.read", doc, { ...policy, allowedOrigins: ["https://other.example"] }),
    ).toBe(false);
    expect(session.snapshot().active).toBe(false);

    session.share({
      connectionId: "conn_1",
      grantRevision: 1,
      policyVersion: 2,
      transportId: "tr_1",
      document: doc,
      mode: "read",
      ttlMs: 10_000,
    });
    expect(session.permits("page.click", doc, policy)).toBe(false);
    now += 20_000;
    expect(session.permits("page.read", doc, policy)).toBe(false);
    expect(session.resume()).toBe(false);

    now -= 5_000;
    expect(session.snapshot().active).toBe(false);
  });
});

describe("BrowserBridgeDispatcher and executeBrowserAction coverage", () => {
  test("handles lifecycle, responses, limits, errors, pause, disconnect, and revoke", async () => {
    const dispatcher = new BrowserBridgeDispatcher();
    const policy = createAgentPolicy("operations");
    policy.capabilities["browser.read"] = true;
    policy.allowBrowserOrigins = ["https://docs.example.com"];

    expect((await dispatcher.dispatch(makeAction(), policy, 1000)).ok).toBe(false);
    expect(
      (await dispatcher.dispatch(makeAction({ connection_id: undefined }), policy, 1000)).ok,
    ).toBe(false);

    const { socket, written } = makeFakeSocket();
    expect(dispatcher.handleClientMessage(socket, { type: "hello" })).toBe(false);
    dispatcher.registerSocket(socket, "ext-1");
    expect(dispatcher.handleClientMessage(socket, { type: "unknown" })).toBe(false);
    expect(
      dispatcher.handleClientMessage(socket, {
        type: "hello",
        browser: { name: "Chrome" },
        paused: false,
      }),
    ).toBe(true);

    // Mismatched browser filter denies; matching browser and empty browser succeed.
    expect(
      (
        await dispatcher.dispatch(
          makeAction({ tool: "browser_list_tabs", args: { browser: "firefox" } }),
          policy,
          5000,
        )
      ).ok,
    ).toBe(false);
    const p1 = dispatcher.dispatch(
      makeAction({ tool: "browser_list_tabs", args: {} }),
      policy,
      5000,
    );
    const frame1 = JSON.parse(written.at(-1)!.subarray(4).toString("utf8")) as { id: string };
    expect(
      dispatcher.handleClientMessage(socket, {
        type: "response",
        id: "unknown_id",
        ok: true,
        result: {},
      }),
    ).toBe(true);
    dispatcher.handleClientMessage(socket, {
      type: "response",
      id: frame1.id,
      ok: true,
      result: { tabs: [] },
    });
    expect(await p1).toEqual({ ok: true, result: { tabs: [] } });

    const p2 = dispatcher.dispatch(makeAction(), policy, 5000);
    const frame2 = JSON.parse(written.at(-1)!.subarray(4).toString("utf8")) as { id: string };
    dispatcher.handleClientMessage(socket, {
      type: "response",
      id: frame2.id,
      ok: false,
      error: { code: "UNKNOWN_CODE", message: "x".repeat(300) },
    });
    expect(await p2).toEqual({
      ok: false,
      error: { code: "POLICY_DENIED", message: "Browser request denied" },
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

    // MAX_IN_FLIGHT cap (8 concurrent, 9th rejected) then cleared by pause.
    const inflight = Array.from({ length: 8 }, () =>
      dispatcher.dispatch(makeAction(), policy, 5000),
    );
    expect((await dispatcher.dispatch(makeAction(), policy, 5000)).ok).toBe(false);
    dispatcher.handleClientMessage(socket, { type: "status", paused: true });
    expect((await Promise.all(inflight)).every((o) => !o.ok)).toBe(true);

    dispatcher.handleClientMessage(socket, { type: "status", paused: false });
    const p5 = dispatcher.dispatch(makeAction(), policy, 5000);
    dispatcher.revokeAll("owner revoked");
    expect((await p5).ok).toBe(false);

    const p6 = dispatcher.dispatch(makeAction(), policy, 5000);
    socket.emit("close");
    expect((await p6).ok).toBe(false);

    const broken = makeFakeSocket(true);
    dispatcher.registerSocket(broken.socket, "ext-broken");
    dispatcher.handleClientMessage(broken.socket, { type: "hello", paused: false });
    expect((await dispatcher.dispatch(makeAction(), policy, 5000)).ok).toBe(false);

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

describe("browser host fs, policy, control-plane, manifest, and runtime edge coverage", () => {
  test("covers host-fs literal helpers, checkOnly installer, and manifest validation", () => {
    const dir = makeTempDir("ssh-mcp-host-fs-");
    ensureManagedBaseDirs("linux", dir);
    ensureManagedBaseDirs("win32", dir, dir);
    for (const browser of [
      "chrome",
      "edge",
      "chromium",
      "chrome-for-testing",
      "firefox",
    ] as const) {
      ensureLinuxManifestDir(dir, browser);
    }
    const base = join(dir, ".local", "share", "ssh-mcp-pro", "browser-host");
    const cmdFile = join(base, "host.cmd");
    const shFile = join(base, "host.sh");
    writeManagedText(cmdFile, "echo hi\n", 0o600);
    writeManagedText(shFile, "#!/bin/sh\n", 0o700);
    expect(readManagedText(cmdFile)).toBe("echo hi\n");
    expect(readManagedText(shFile)).toBe("#!/bin/sh\n");
    expect(() => readManagedText(join(base, "unmanaged.txt"))).toThrow("Unsupported managed host");
    cleanupManagedBaseFiles(base);
    expect(readManagedText(cmdFile)).toBeUndefined();
    cleanupManagedBaseFiles(join(dir, "missing-dir"));

    const checkRes = installBrowserHost(
      {
        platform: "linux",
        homeDir: dir,
        nodeExecutable: "/usr/bin/node",
        hostScript: "/opt/host.js",
        packageVersion: "1.25.0",
      },
      {
        browser: "all",
        checkOnly: true,
        extensionIds: ["abcdefghijklmnopabcdefghijklmnop", "a@b.c"],
      },
    );
    expect(checkRes.mode).toBe("check");
    expect(checkRes.targets).toHaveLength(4);
    expect(() =>
      uninstallBrowserHost(
        {
          platform: "linux",
          homeDir: dir,
          nodeExecutable: "/usr/bin/node",
          hostScript: "/opt/host.js",
          packageVersion: "1.25.0",
        },
        "safari",
      ),
    ).toThrow("Unsupported browser");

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
      expect(
        planManagedBrowserHostRegistration({
          platform: "linux",
          browser,
          baseDir: "/home/u/.local/share/ssh-mcp-pro/browser-host",
          homeDir: "/home/u",
          nodeExecutable: "/usr/bin/node",
          hostScript: "/opt/host.js",
        }).manifestFile,
      ).toContain("io.github.oaslananka.ssh_mcp_pro.json");
      expect(
        planManagedBrowserHostRegistration({
          platform: "win32",
          browser,
          baseDir: String.raw`C:\Users\u\AppData\Local\ssh-mcp-pro\browser-host`,
          homeDir: String.raw`C:\Users\u`,
          nodeExecutable: String.raw`C:\Program Files\nodejs\node.exe`,
          hostScript: String.raw`C:\app\host.js`,
        }).registryKey,
      ).toContain("NativeMessagingHosts");
    }

    expect(() => runAgentBrowserCommand(["browser", "bogus"], "1.25.0")).toThrow("Usage:");
    const cliStatus = runAgentBrowserCommand(
      [
        "browser",
        "status",
        "--browser",
        "chrome",
        "--extension-id",
        "abcdefghijklmnopabcdefghijklmnop",
      ],
      "1.25.0",
    );
    expect(cliStatus.version).toBe("1.25.0");
    const cliCheck = runAgentBrowserCommand(
      ["browser", "install", "--browser", "chrome", "--check"],
      "1.25.0",
    );
    expect(cliCheck.mode).toBe("check");
  });

  test("covers control-plane browser error responses and active runtime lifecycle", async () => {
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
      expect((await activeRuntime.dispatch(makeAction(), 1000)).ok).toBe(false);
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
