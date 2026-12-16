import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  cleanupManagedBaseFiles,
  ensureLinuxManifestDir,
  ensureManagedBaseDirs,
  managedFileExists,
  readManagedText,
  writeManagedText,
} from "../../src/remote/agent-browser-host-fs.js";
import {
  installBrowserHost,
  runAgentBrowserCommand,
  uninstallBrowserHost,
} from "../../src/remote/agent-browser-installer.js";
import {
  assertExistingTrustedHostDirectory,
  managedHostDirectory,
  normalizeChromiumIds,
  readHostIdentity,
} from "../../src/remote/agent-browser-host-identity.js";
import { AgentBrowserRuntime } from "../../src/remote/agent-browser-runtime.js";
import { agentSupportsBrowser } from "../../src/remote/browser-device-policy.js";
import {
  makeManagedBrowserHostManifest,
  planManagedBrowserHostRegistration,
} from "../../src/remote/browser-native-manifest.js";
import { callAuthorizedBrowserTool } from "../../src/remote/control-plane-browser.js";
import { dashboardPolicyInput } from "../../src/remote/desktop-support.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { RemoteStore } from "../../src/remote/store.js";
import {
  makeBrowserTestAction as makeAction,
  makeBrowserTestAgent as makeAgentRecord,
} from "../helpers/browser-control-fixtures.js";
import type { RemotePrincipal } from "../../src/remote/types.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe(
  "browser host fs, policy, control-plane, manifest, and runtime edge coverage",
  { timeout: process.platform === "win32" ? 30_000 : 10_000 },
  () => {
    test("does not read or truncate a managed file hardlinked to another file", () => {
      const dir = makeTempDir("ssh-mcp-host-link-");
      const original = join(dir, "unrelated.txt");
      const managed = join(dir, "host.cmd");
      writeFileSync(original, "preserve this fixture", { mode: 0o600 });
      linkSync(original, managed);
      expect(() => writeManagedText(managed, "replacement", 0o600)).toThrow();
      expect(readFileSync(original, "utf8")).toBe("preserve this fixture");
      expect(managedFileExists(managed)).toBe(true);
      expect(readManagedText(managed)).toBeUndefined();
    });

    test.skipIf(process.platform === "win32")(
      "rejects malformed or excessive local identity metadata without granting access",
      () => {
        const dir = makeTempDir("ssh-mcp-host-identity-");
        const base = join(dir, "private");
        mkdirSync(base, { mode: 0o700 });
        const marker = join(base, "host-metadata.json");
        expect(readHostIdentity(base)).toBeUndefined();
        expect(assertExistingTrustedHostDirectory(join(base, "absent"))).toBe(false);
        const a = "a".repeat(32);
        const b = "b".repeat(32);
        for (const value of [
          "",
          "null",
          "[]",
          "42",
          "{}",
          '{"version":2}',
          '{"version":"1.25.0","chromiumExtensionIds":1}',
          '{"version":"1.25.0","chromiumExtensionIds":[1]}',
          JSON.stringify({ version: "1.25.0", chromiumExtensionIds: Array(9).fill(a) }),
        ]) {
          writeFileSync(marker, value, { mode: 0o600 });
          expect(() => readHostIdentity(base)).toThrow();
        }
        writeFileSync(marker, '{"version":"1.25.0"}', { mode: 0o600 });
        expect(readHostIdentity(base)).toEqual({ version: "1.25.0", chromiumExtensionIds: [] });
        expect(normalizeChromiumIds([b, a, b])).toEqual([a, b]);
        expect(() => normalizeChromiumIds(["*"])).toThrow();
        expect(managedHostDirectory("win32", "C:/Users/test", "C:/isolated")).toContain("isolated");
        if (process.platform !== "win32") {
          chmodSync(marker, 0o644);
          expect(() => readHostIdentity(base)).toThrow();
        }
      },
    );

    test.skipIf(process.platform === "win32")(
      "distinguishes absent directories from unsafe entries and shared ancestors",
      () => {
        const root = makeTempDir("ssh-mcp-host-dir-");
        const parent = join(root, "parent");
        const base = join(parent, "private");
        mkdirSync(parent, { mode: 0o700 });
        mkdirSync(base, { mode: 0o700 });
        expect(assertExistingTrustedHostDirectory(base)).toBe(true);
        expect(assertExistingTrustedHostDirectory(join(parent, "missing"))).toBe(false);
        const file = join(parent, "file");
        writeFileSync(file, "unchanged", { mode: 0o600 });
        expect(() => assertExistingTrustedHostDirectory(file)).toThrow();
        const redirected = join(parent, "redirected");
        symlinkSync(base, redirected);
        expect(() => assertExistingTrustedHostDirectory(redirected)).toThrow();
        const dangling = join(parent, "dangling");
        symlinkSync(join(parent, "missing"), dangling);
        expect(() => assertExistingTrustedHostDirectory(dangling)).toThrow();
        chmodSync(parent, 0o777);
        expect(() => assertExistingTrustedHostDirectory(base)).toThrow(
          "Untrusted managed host ancestry",
        );
        chmodSync(parent, 0o1777);
        expect(assertExistingTrustedHostDirectory(base)).toBe(true);
        expect(readFileSync(file, "utf8")).toBe("unchanged");
      },
    );

    test("refuses oversized managed files and preserves the old content on rejected writes", () => {
      const dir = makeTempDir("ssh-mcp-host-bounds-");
      const file = join(dir, "host.sh");
      writeFileSync(file, "preserve", { mode: 0o600 });
      expect(() => writeManagedText(file, "x".repeat(65537), 0o600)).toThrow("too large");
      expect(readFileSync(file, "utf8")).toBe("preserve");
      writeFileSync(file, "x".repeat(65537), { mode: 0o600 });
      expect(readManagedText(file)).toBeUndefined();
      expect(() => writeManagedText(file, "replacement", 0o600)).toThrow();
      expect(readFileSync(file, "utf8").length).toBe(65537);
    });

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
      expect(() => readManagedText(join(base, "unmanaged.txt"))).toThrow(
        "Unsupported managed host",
      );
      expect(managedFileExists(cmdFile)).toBe(true);
      expect(managedFileExists(shFile)).toBe(true);
      expect(() => managedFileExists(join(base, "unmanaged.txt"))).toThrow(
        "Unsupported managed host",
      );
      cleanupManagedBaseFiles(base);
      expect(managedFileExists(cmdFile)).toBe(false);
      expect(managedFileExists(join(dir, "missing-dir", "host.cmd"))).toBe(false);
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
          extensionIds: ["abcdefghijklmnopabcdefghijklmnop", "browser-control@ssh-mcp-pro"],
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
  },
);
