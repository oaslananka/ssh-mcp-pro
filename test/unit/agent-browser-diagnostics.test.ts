import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, test } from "vitest";
import {
  diagnoseUnavailableBridge,
  isBrowserBridgeMetadataPresent,
} from "../../src/remote/agent-browser-diagnostics.js";
import {
  inspectBrowserHostStatus,
  installBrowserHost,
} from "../../src/remote/agent-browser-installer.js";
import { browserBridgePermitted } from "../../src/remote/agent-browser-local-bridge.js";
import { runBrowserNativeHostWithDiagnostics } from "../../src/remote/agent-browser-native-host.js";
import {
  BROWSER_BRIDGE_OPT_IN_FILE,
  browserBridgeOptInEnabled,
  readBrowserBridgeOptInState,
  safeBrowserBridgeOptInEnabled,
  setBrowserBridgeOptIn,
  trySetBrowserBridgeOptIn,
} from "../../src/remote/agent-browser-preference.js";
import { prepareAgentEnrollmentKey } from "../../src/remote/agent-enrollment-storage.js";
import { decodeNativeMessages } from "../../src/remote/browser-native-framing.js";
import { BROWSER_CHROMIUM_DEV_EXTENSION_ID } from "../../src/remote/browser-protocol.js";
import { generateEd25519PemKeyPair, nowIso } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import type { AgentPolicy } from "../../src/remote/types.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createPrivateConfigDir(): string {
  const dir =
    process.platform === "win32"
      ? join(
          realpathSync.native(homedir()),
          ".ssh-browser-diag-test-" + randomBytes(8).toString("hex"),
        )
      : mkdtempSync(join(tmpdir(), "ssh-browser-diag-"));
  tempDirs.push(dir);
  if (process.platform === "win32") {
    prepareAgentEnrollmentKey(join(dir, "agent.json"), join(dir, "agent-ed25519.json"));
  }
  return dir;
}

function writeEnrolledConfig(dir: string, policyOverrides?: Partial<AgentPolicy>): string {
  const file = join(dir, "agent.json");
  const basePolicy = createAgentPolicy("full-admin");
  const policy: AgentPolicy = {
    ...basePolicy,
    ...policyOverrides,
    capabilities: {
      ...basePolicy.capabilities,
      ...policyOverrides?.capabilities,
    },
  };
  const payload = {
    agentId: "agt_diag_fixture",
    alias: "diag-host",
    server: "https://example.invalid",
    websocketUrl: "wss://example.invalid/api/agents/connect",
    ...generateEd25519PemKeyPair(),
    controlPlanePublicKeyPem: generateEd25519PemKeyPair().publicKeyPem,
    policy,
    enrolledAt: nowIso(),
  };
  writeFileSync(file, JSON.stringify(payload), { mode: 0o600 });
  return file;
}

const TIMEOUT = { timeout: process.platform === "win32" ? 60_000 : 20_000 };

describe("owner-local browser bridge opt-in and diagnostics", TIMEOUT, () => {
  test("binds local opt-in to enrollment, rejects tamper, and honors SSH_MCP_AGENT_BROWSER=off", () => {
    const dir = createPrivateConfigDir();
    const missingConfig = join(dir, "missing-agent.json");
    expect(trySetBrowserBridgeOptIn(missingConfig, true)).toBe("not_enrolled");
    expect(readBrowserBridgeOptInState(missingConfig)).toBe("not_enrolled");

    const browserPolicy = {
      ...createAgentPolicy("full-admin"),
      capabilities: {
        ...createAgentPolicy("full-admin").capabilities,
        "browser.read": true,
      },
      allowBrowserOrigins: ["shared-tabs"],
    };
    const config = writeEnrolledConfig(dir, browserPolicy);

    expect(browserBridgeOptInEnabled(config)).toBe(false);
    expect(browserBridgePermitted(browserPolicy, undefined, config)).toBe(false);
    expect(browserBridgePermitted(browserPolicy, undefined)).toBe(false);

    expect(setBrowserBridgeOptIn(config, true)).toEqual({
      browserBridge: true,
      activation: "restart_required",
    });
    expect(browserBridgeOptInEnabled(config)).toBe(true);
    expect(readBrowserBridgeOptInState(config)).toBe("enabled");
    expect(browserBridgePermitted(browserPolicy, undefined, config)).toBe(true);
    // Explicit off switch always wins over local opt-in.
    expect(browserBridgePermitted(browserPolicy, "off", config)).toBe(false);

    // Tampered opt-in fails closed.
    writeFileSync(join(dir, BROWSER_BRIDGE_OPT_IN_FILE), '{"tampered":true}', { mode: 0o600 });
    expect(() => browserBridgeOptInEnabled(config)).toThrow(/match enrolled device/i);
    expect(safeBrowserBridgeOptInEnabled(config)).toBe(false);
    expect(readBrowserBridgeOptInState(config)).toBe("unsafe");
    expect(browserBridgePermitted(browserPolicy, undefined, config)).toBe(false);

    rmSync(join(dir, BROWSER_BRIDGE_OPT_IN_FILE));
    expect(trySetBrowserBridgeOptIn(config, true)).toBe("enabled");
    expect(trySetBrowserBridgeOptIn(config, false)).toBe("disabled");
    expect(readBrowserBridgeOptInState(config)).toBe("disabled");
  });

  test("classifies every unavailable bridge state accurately without leaking local details", () => {
    const dir = createPrivateConfigDir();
    const missingConfig = join(dir, "not-enrolled.json");
    expect(diagnoseUnavailableBridge(missingConfig, { env: undefined })).toBe("agent_not_enrolled");
    expect(isBrowserBridgeMetadataPresent(missingConfig)).toBe(false);

    // Enrolled, but browser.read is off by default.
    const config = writeEnrolledConfig(dir);
    expect(diagnoseUnavailableBridge(config, { env: undefined })).toBe("browser_policy_disabled");

    // Browser policy enabled, but local opt-in is still disabled.
    const enabledPolicy: Partial<AgentPolicy> = {
      capabilities: {
        ...createAgentPolicy("full-admin").capabilities,
        "browser.read": true,
      },
      allowBrowserOrigins: ["shared-tabs"],
    };
    writeEnrolledConfig(dir, enabledPolicy);
    expect(diagnoseUnavailableBridge(config, { env: undefined })).toBe("bridge_disabled");
    expect(diagnoseUnavailableBridge(config, { env: "off" })).toBe("bridge_disabled");

    // Local opt-in enabled, but agent is not running (no live bridge).
    setBrowserBridgeOptIn(config, true);
    expect(diagnoseUnavailableBridge(config, { env: undefined })).toBe("agent_offline");
    expect(diagnoseUnavailableBridge(config, { env: "off" })).toBe("bridge_disabled");

    // Host metadata version mismatch takes precedence.
    const hostRoot = createPrivateConfigDir();
    const platform = process.platform === "win32" ? "win32" : "linux";
    const regs = new Map<string, string>();
    installBrowserHost(
      {
        platform,
        homeDir: hostRoot,
        localAppData: hostRoot,
        nodeExecutable: process.execPath,
        hostScript: config,
        packageVersion: "1.28.0",
        registry: {
          readDefault: (k) => regs.get(k),
          writeDefault: (k, v) => {
            regs.set(k, v);
          },
          deleteKey: (k) => {
            regs.delete(k);
          },
        },
      },
      { browser: "chrome" },
    );
    const hostDir =
      platform === "win32"
        ? join(hostRoot, "ssh-mcp-pro", "browser-host")
        : join(hostRoot, ".local", "share", "ssh-mcp-pro", "browser-host");
    expect(
      diagnoseUnavailableBridge(config, {
        env: undefined,
        packageVersion: "1.28.6",
        hostBaseDir: hostDir,
      }),
    ).toBe("host_version_mismatch");
  });

  test("native host CLI wrapper emits bounded bridge.diagnostic to verified caller and stays silent to unknown callers", async () => {
    const dir = createPrivateConfigDir();
    const missingConfig = join(dir, "agent.json");
    const caller = `chrome-extension://${BROWSER_CHROMIUM_DEV_EXTENSION_ID}/`;

    const verifiedFrames: Buffer[] = [];
    const verifiedOk = await runBrowserNativeHostWithDiagnostics(
      [caller],
      missingConfig,
      Readable.from([]),
      (frame) => {
        verifiedFrames.push(frame);
      },
      join(dir, "browser-host"),
    );
    expect(verifiedOk).toBe(false);
    const messages: Record<string, unknown>[] = [];
    for await (const msg of decodeNativeMessages(Readable.from(verifiedFrames))) {
      messages.push(msg);
    }
    expect(messages).toEqual([
      {
        type: "bridge.diagnostic",
        protocol: 1,
        available: false,
        reason: "agent_not_enrolled",
      },
    ]);

    const unknownFrames: Buffer[] = [];
    const unknownOk = await runBrowserNativeHostWithDiagnostics(
      ["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"],
      missingConfig,
      Readable.from([]),
      (frame) => {
        unknownFrames.push(frame);
      },
      join(dir, "browser-host"),
    );
    expect(unknownOk).toBe(false);
    expect(unknownFrames).toHaveLength(0);
  });

  test("detects unsafe host directory ACL in browser status", () => {
    if (process.platform !== "win32") {
      const dir = mkdtempSync(join(tmpdir(), "ssh-browser-acl-"));
      tempDirs.push(dir);
      const config = writeEnrolledConfig(dir);
      chmodSync(config, 0o644);
      expect(diagnoseUnavailableBridge(config, { env: undefined })).toBe("host_acl_unsafe");
      return;
    }
    const root = createPrivateConfigDir();
    const unsafeProduct = join(root, "ssh-mcp-pro");
    mkdirSync(join(unsafeProduct, "browser-host"), { recursive: true });
    execFileSync(
      join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$acl=[IO.Directory]::GetAccessControl($env:P);$sid=[Security.Principal.SecurityIdentifier]::new('S-1-1-0');$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'));[IO.Directory]::SetAccessControl($env:P,$acl)",
      ],
      {
        env: { ...process.env, P: unsafeProduct },
        timeout: 20_000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const statuses = inspectBrowserHostStatus(
      {
        platform: "win32",
        homeDir: root,
        localAppData: root,
        nodeExecutable: process.execPath,
        hostScript: join(root, "host.js"),
        packageVersion: "1.28.6",
        registry: {
          readDefault: () => undefined,
          writeDefault: () => {},
          deleteKey: () => {},
        },
      },
      "chrome",
    );
    expect(statuses[0]?.healthy).toBe(false);
    expect(statuses[0]?.issues).toContain("directory_acl_unsafe");
  });
});
