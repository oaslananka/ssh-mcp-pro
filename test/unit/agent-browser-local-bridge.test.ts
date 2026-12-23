import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
  rmSync,
  existsSync,
  symlinkSync,
  linkSync,
  realpathSync,
  readFileSync,
} from "node:fs";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { createConnection } from "node:net";
import { randomBytes } from "node:crypto";
import { prepareAgentEnrollmentKey } from "../../src/remote/agent-enrollment-storage.js";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  installBrowserHost,
  uninstallBrowserHost,
  inspectBrowserHostStatus,
} from "../../src/remote/agent-browser-installer.js";
import {
  installedChromiumExtensionIds,
  managedHostDirectory,
} from "../../src/remote/agent-browser-host-identity.js";
import {
  BROWSER_CHROMIUM_DEV_EXTENSION_ID,
  BROWSER_FIREFOX_EXTENSION_ID,
  BROWSER_NATIVE_HOST_NAME,
} from "../../src/remote/browser-protocol.js";
import {
  BROWSER_BRIDGE_METADATA,
  browserBridgePermitted,
  readBrowserBridgeMetadata,
  startBrowserLocalBridge,
  type BrowserLocalBridge,
} from "../../src/remote/agent-browser-local-bridge.js";
import {
  validatedNativeCaller,
  runBrowserNativeHost,
} from "../../src/remote/agent-browser-native-host.js";
import {
  encodeNativeMessage,
  decodeNativeMessages,
} from "../../src/remote/browser-native-framing.js";
import { assertPrivateSupervisorPaths } from "../../src/remote/agent-supervisor-permissions.js";
import type { AgentPolicy } from "../../src/remote/types.js";

const directories: string[] = [];
const bridges: BrowserLocalBridge[] = [];
const caller = "chrome-extension://" + BROWSER_CHROMIUM_DEV_EXTENSION_ID + "/";

function config(): string {
  const dir =
    process.platform === "win32"
      ? join(
          realpathSync.native(homedir()),
          ".ssh-browser-bridge-test-" + randomBytes(10).toString("hex"),
        )
      : mkdtempSync(join(tmpdir(), "ssh-browser-bridge-"));
  directories.push(dir);
  const file = join(dir, "agent.json");
  if (process.platform === "win32") {
    // Use the same user-only ACL creation as real agent enrollment.
    prepareAgentEnrollmentKey(file, join(dir, "agent-ed25519.json"));
  }
  writeFileSync(file, "{}", { mode: 0o600 });
  return file;
}

function installerFixture(file: string, home: string) {
  const platform = process.platform === "win32" ? "win32" : "linux";
  const registrations = new Map<string, string>();
  return {
    platform,
    registrations,
    env: {
      platform: platform as "win32" | "linux",
      homeDir: home,
      localAppData: home,
      nodeExecutable: process.execPath,
      hostScript: file,
      packageVersion: "1.25.0",
      registry: {
        readDefault: (key: string) => registrations.get(key),
        writeDefault: (key: string, value: string) => {
          registrations.set(key, value);
        },
        deleteKey: (key: string) => {
          registrations.delete(key);
        },
      },
    },
  };
}

function grantUnsafeAncestorAccess(parent: string): void {
  if (process.platform !== "win32") {
    chmodSync(parent, 0o777);
    return;
  }
  const script = [
    "$ErrorActionPreference='Stop'",
    "$p=$env:SSH_MCP_TEST_PARENT",
    "$acl=[IO.Directory]::GetAccessControl($p)",
    "$sid=[Security.Principal.SecurityIdentifier]::new('S-1-1-0')",
    "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'DeleteSubdirectoriesAndFiles','None','None','Allow'))",
    "[IO.Directory]::SetAccessControl($p,$acl)",
  ].join("\n");
  execFileSync(
    join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, SSH_MCP_TEST_PARENT: parent },
      timeout: 20_000,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.close()));
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Windows checks private ACLs through PowerShell on each bridge start and host
// handshake. Use a bounded but realistic deadline on the cold Windows runner.
const TIMEOUT = { timeout: process.platform === "win32" ? 120_000 : 20_000 };

describe("actual local agent and native-host transport", TIMEOUT, () => {
  test("rejects other callers and never trusts additional argv", () => {
    const firefoxManifest = join(tmpdir(), BROWSER_NATIVE_HOST_NAME + ".json");
    expect(validatedNativeCaller([caller])).toBe(caller);
    expect(validatedNativeCaller([caller.slice(0, -1)])).toBe(caller);
    expect(validatedNativeCaller([caller, "--parent-window=1234"])).toBe(caller);
    expect(validatedNativeCaller([firefoxManifest, BROWSER_FIREFOX_EXTENSION_ID])).toBe(
      BROWSER_FIREFOX_EXTENSION_ID,
    );
    if (process.platform === "win32") {
      expect(
        validatedNativeCaller([
          join(tmpdir(), BROWSER_NATIVE_HOST_NAME + ".gecko.json"),
          BROWSER_FIREFOX_EXTENSION_ID,
        ]),
      ).toBe(BROWSER_FIREFOX_EXTENSION_ID);
    }
    for (const args of [
      [],
      [caller + "extra"],
      [caller, "not-a-handle"],
      [caller, "1234"],
      [BROWSER_FIREFOX_EXTENSION_ID],
      [firefoxManifest, "not-an-addon@unknown"],
      [join(tmpdir(), "foreign.json"), BROWSER_FIREFOX_EXTENSION_ID],
      [BROWSER_FIREFOX_EXTENSION_ID, "1"],
      ["chrome-extension://unknown/"],
      [caller, "123", "unexpected"],
    ])
      expect(validatedNativeCaller(args)).toBeUndefined();
  });

  test("requires explicit local opt-in AND read policy with nonempty origins", () => {
    const policy = {
      capabilities: { "browser.read": true },
      allowBrowserOrigins: ["https://example.test"],
    } as unknown as AgentPolicy;
    expect(browserBridgePermitted(policy, "off")).toBe(false);
    expect(browserBridgePermitted(policy, undefined)).toBe(false);
    expect(browserBridgePermitted(policy, "on")).toBe(true);
    expect(browserBridgePermitted({ ...policy, allowBrowserOrigins: ["shared-tabs"] }, "on")).toBe(
      true,
    );
    expect(
      browserBridgePermitted(
        { ...policy, allowBrowserOrigins: ["shared-tabs", "https://example.test"] },
        "on",
      ),
    ).toBe(false);
    expect(browserBridgePermitted({ ...policy, allowBrowserOrigins: ["*"] }, "on")).toBe(false);
    expect(
      browserBridgePermitted({ ...policy, allowBrowserOrigins: ["HTTPS://example.test"] }, "on"),
    ).toBe(false);
    expect(browserBridgePermitted({ ...policy, allowBrowserOrigins: [] }, "on")).toBe(false);
    expect(
      browserBridgePermitted({ ...policy, capabilities: {} as AgentPolicy["capabilities"] }, "on"),
    ).toBe(false);
  });

  test("real native framing over private OS socket; no browser actions", async () => {
    const file = config();
    const bridge = await startBrowserLocalBridge(file);
    bridges.push(bridge);
    const metadata = readBrowserBridgeMetadata(file);
    expect(metadata.endpoint).toBe(bridge.endpoint);
    expect(metadata.token).toMatch(/^[a-f0-9]{64}$/u);
    const frames: Buffer[] = [];
    await runBrowserNativeHost(
      [caller],
      file,
      Readable.from([
        encodeNativeMessage({ type: "status", paused: true }),
        encodeNativeMessage({ type: "status", paused: false }),
      ]),
      (frame) => frames.push(frame),
    );
    const decoded: Record<string, unknown>[] = [];
    for await (const message of decodeNativeMessages(Readable.from(frames))) decoded.push(message);
    expect(decoded).toEqual([
      { type: "bridge.ready", protocol: 1, available: false },
      { type: "bridge.status", protocol: 1, available: false, paused: true },
      { type: "bridge.status", protocol: 1, available: false, paused: false },
    ]);
    expect(JSON.stringify(decoded)).not.toContain(metadata.token);
    await bridge.close();
    expect(existsSync(join(join(file, ".."), BROWSER_BRIDGE_METADATA))).toBe(false);
    if (process.platform !== "win32") expect(existsSync(bridge.endpoint)).toBe(false);
    await expect(runBrowserNativeHost([caller], file, Readable.from([]))).rejects.toThrow();
  });

  // Managed native-host identity is currently recorded only on Linux and Windows.
  test.skipIf(process.platform === "darwin")(
    "uses the same installed store identity for real host IPC and agent authorization",
    async () => {
      const file = config();
      const dir = join(file, "..");
      const platform = process.platform === "win32" ? "win32" : "linux";
      const storeId = "abcdefghijklmnopabcdefghijklmnop";
      const unknownId = "ponmlkjihgfedcbaponmlkjihgfedcba";
      const origin = "chrome-extension://" + storeId + "/";
      const { env } = installerFixture(file, dir);
      vi.stubEnv(platform === "win32" ? "LOCALAPPDATA" : "HOME", dir);
      vi.stubEnv("SSH_MCP_BROWSER_EXTENSION_ID", undefined);
      try {
        installBrowserHost(env, { browser: "chrome,edge,firefox", extensionIds: [storeId] });
        expect(installedChromiumExtensionIds()).toEqual([storeId]);
        expect(validatedNativeCaller([origin])).toBe(origin);
        expect(validatedNativeCaller(["chrome-extension://" + unknownId + "/"])).toBeUndefined();
        const bridge = await startBrowserLocalBridge(file);
        bridges.push(bridge);
        const frames: Buffer[] = [];
        await runBrowserNativeHost(
          [origin],
          file,
          Readable.from([encodeNativeMessage({ type: "status", paused: true })]),
          (frame) => frames.push(frame),
        );
        const messages = [];
        for await (const message of decodeNativeMessages(Readable.from(frames)))
          messages.push(message);
        expect(messages).toEqual([
          { type: "bridge.ready", protocol: 1, available: false },
          { type: "bridge.status", protocol: 1, available: false, paused: true },
        ]);
        await bridge.close();
        expect(() =>
          installBrowserHost(env, { browser: "chrome", extensionIds: [unknownId] }),
        ).toThrow("Select every installed Chromium browser");
        uninstallBrowserHost(env, "chrome");
        expect(inspectBrowserHostStatus(env, "edge")[0]?.healthy).toBe(true);
        expect(installedChromiumExtensionIds()).toEqual([storeId]);
        uninstallBrowserHost(env, "edge");
        expect(inspectBrowserHostStatus(env, "firefox")[0]?.healthy).toBe(true);
        expect(installedChromiumExtensionIds()).toEqual([]);
        expect(validatedNativeCaller([origin])).toBeUndefined();
        // Malformed identity must not expand the allowlist.
        writeFileSync(
          join(managedHostDirectory(platform, dir, dir), "host-metadata.json"),
          JSON.stringify({ version: "1.25.0", chromiumExtensionIds: [storeId, "*"] }),
          { mode: 0o600 },
        );
        expect(installedChromiumExtensionIds()).toEqual([]);
        expect(validatedNativeCaller([origin])).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  test.skipIf(process.platform !== "win32")(
    "updates the shared Chrome registration through its Chrome for Testing alias",
    () => {
      const file = config();
      const { env, registrations } = installerFixture(file, join(file, ".."));
      installBrowserHost(env, { browser: "chrome", extensionIds: ["a".repeat(32)] });
      installBrowserHost(env, { browser: "chrome-for-testing", extensionIds: ["b".repeat(32)] });
      expect(registrations.size).toBe(1);
      expect(inspectBrowserHostStatus(env, "chrome")[0]?.healthy).toBe(true);
      expect(inspectBrowserHostStatus(env, "chrome-for-testing")[0]?.healthy).toBe(true);
      expect(uninstallBrowserHost(env, "chrome-for-testing").removed).toEqual([
        "chrome-for-testing",
      ]);
      expect(registrations.size).toBe(0);
    },
  );
  test("refuses redirected installer directories before removing registrations or files", () => {
    const file = config();
    const root = join(file, "..");
    const realHome = join(root, "real-home");
    const redirectedHome = join(root, "redirected-home");
    mkdirSync(realHome, { mode: 0o700 });
    const { env, registrations, platform } = installerFixture(file, realHome);
    const installed = installBrowserHost(env, {
      browser: "chrome",
      extensionIds: ["abcdefghijklmnopabcdefghijklmnop"],
    });
    const manifest = installed.targets[0]!.manifestFile;
    const marker = join(managedHostDirectory(platform, realHome, realHome), "host-metadata.json");
    const before = [...registrations];
    symlinkSync(realHome, redirectedHome, platform === "win32" ? "junction" : "dir");
    try {
      expect(() =>
        uninstallBrowserHost(
          { ...env, homeDir: redirectedHome, localAppData: redirectedHome },
          "chrome",
        ),
      ).toThrow();
      expect(existsSync(manifest)).toBe(true);
      expect(existsSync(marker)).toBe(true);
      expect([...registrations]).toEqual(before);
    } finally {
      rmSync(redirectedHome);
    }
  });
  test("preserves registrations and metadata if an installed host ancestor becomes unsafe", () => {
    const file = config();
    const root = join(file, "..");
    const parent = join(root, "parent");
    mkdirSync(parent, { mode: 0o700 });
    const { env, registrations, platform } = installerFixture(file, parent);
    const installed = installBrowserHost(env, {
      browser: "chrome",
      extensionIds: ["abcdefghijklmnopabcdefghijklmnop"],
    });
    const manifest = installed.targets[0]!.manifestFile;
    const marker = join(managedHostDirectory(platform, parent, parent), "host-metadata.json");
    const before = [...registrations];
    grantUnsafeAncestorAccess(parent);
    expect(() => uninstallBrowserHost(env, "chrome")).toThrow();
    expect(existsSync(manifest)).toBe(true);
    expect(existsSync(marker)).toBe(true);
    expect([...registrations]).toEqual(before);
  });
  test("wrong token, repeated host, and page operation are refused", async () => {
    const file = config();
    const bridge = await startBrowserLocalBridge(file);
    bridges.push(bridge);
    await expect(startBrowserLocalBridge(file)).rejects.toThrow("already registered");
    // Send an invalid token directly over the real OS pipe; do not rewrite
    // the protected manifest in a temporary directory.
    const denied = createConnection(bridge.endpoint);
    const received: Buffer[] = [];
    denied.on("data", (data: Buffer) => received.push(data));
    denied.on("error", () => {});
    await once(denied, "connect");
    const closed = once(denied, "close", { signal: AbortSignal.timeout(5000) });
    denied.write(
      encodeNativeMessage({
        type: "host.hello",
        caller,
        token: "0".repeat(64),
      }),
    );
    await closed;
    expect(received).toHaveLength(0);
    await expect(
      runBrowserNativeHost(
        [caller],
        file,
        Readable.from([
          encodeNativeMessage({
            type: "request",
            protocol: 1,
            op: "page.read",
            id: "a",
            args: { tab_id: 7 },
          }),
        ]),
        () => {},
      ),
    ).rejects.toThrow("Unsupported native browser message");
  });

  test.skipIf(process.platform === "win32")(
    "refuses symlink and hard-linked metadata without reading their contents",
    () => {
      const file = config();
      const dir = join(file, "..");
      const manifest = join(dir, BROWSER_BRIDGE_METADATA);
      const other = join(dir, "other.json");
      writeFileSync(other, "{}", { mode: 0o600 });
      symlinkSync(other, manifest);
      expect(() => readBrowserBridgeMetadata(file)).toThrow();
      rmSync(manifest);
      linkSync(other, manifest);
      expect(() => readBrowserBridgeMetadata(file)).toThrow();
    },
  );

  test("rejects oversized metadata even when the JSON is otherwise valid", () => {
    const file = config();
    const manifest = join(file, "..", BROWSER_BRIDGE_METADATA);
    const id = "a".repeat(24);
    const endpoint =
      process.platform === "win32"
        ? String.raw`\\.\pipe\ssh-mcp-pro-browser-${id}`
        : join(file, "..", `.browser-${id}.sock`);
    writeFileSync(
      manifest,
      JSON.stringify({ protocol: 1, endpoint, token: "b".repeat(64) }) + " ".repeat(4096),
      { mode: 0o600 },
    );
    expect(() => readBrowserBridgeMetadata(file)).toThrow("Invalid browser bridge metadata");
  });

  test.skipIf(process.platform !== "win32")(
    "rejects a private configuration whose Windows ancestor grants delete-child to other accounts",
    async () => {
      const root = join(config(), "..");
      const parent = join(root, "shared");
      mkdirSync(parent);
      const dir = join(parent, "private");
      const file = join(dir, "agent.json");
      prepareAgentEnrollmentKey(file, join(dir, "agent-ed25519.json"));
      writeFileSync(file, "{}", { mode: 0o600 });
      // This ACE applies only to the synthetic parent, not the private child.
      grantUnsafeAncestorAccess(parent);
      let bridge: BrowserLocalBridge | undefined;
      try {
        await expect(
          startBrowserLocalBridge(file).then((value) => {
            bridge = value;
            return value;
          }),
        ).rejects.toThrow("private owner-controlled ACL");
        expect(existsSync(join(dir, BROWSER_BRIDGE_METADATA))).toBe(false);
      } finally {
        await bridge?.close();
      }
    },
    60_000,
  );

  test.skipIf(process.platform === "win32")(
    "rejects a private configuration under an untrusted writable ancestor",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "ssh-browser-ancestor-"));
      directories.push(root);
      const parent = join(root, "shared");
      mkdirSync(parent, { mode: 0o700 });
      const dir = join(parent, "private");
      mkdirSync(dir, { mode: 0o700 });
      const file = join(dir, "agent.json");
      writeFileSync(file, "{}", { mode: 0o600 });
      chmodSync(parent, 0o777);
      let bridge: BrowserLocalBridge | undefined;
      try {
        await expect(
          startBrowserLocalBridge(file).then((value) => {
            bridge = value;
            return value;
          }),
        ).rejects.toThrow("Untrusted browser bridge directory ancestry");
        expect(existsSync(join(dir, BROWSER_BRIDGE_METADATA))).toBe(false);
      } finally {
        await bridge?.close();
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "rejects a configuration directory readable by other users",
    async () => {
      const file = config();
      chmodSync(join(file, ".."), 0o755);
      await expect(startBrowserLocalBridge(file)).rejects.toThrow();
      expect(existsSync(join(join(file, ".."), BROWSER_BRIDGE_METADATA))).toBe(false);
    },
  );
});

test.skipIf(process.platform !== "win32")(
  "creates private Windows browser directories despite inherited foreign read access, and refuses an unsafe existing directory",
  () => {
    const root = join(config(), "..");
    const parent = join(root, "parent-with-inherited-read");
    mkdirSync(parent);
    // This is an empty disposable fixture, not an actual enrollment or host
    // directory. The foreign SID receives read/execute only, never mutation.
    execFileSync(
      join(process.env.SystemRoot!, "System32", "icacls.exe"),
      [parent, "/grant", "*S-1-1-0:(OI)(CI)(RX)"],
      { stdio: "pipe", windowsHide: true, timeout: 20_000 },
    );
    const product = join(parent, "ssh-mcp-pro");
    const host = join(product, "browser-host");
    const { env, registrations } = installerFixture(join(root, "agent.json"), parent);
    const options = { browser: "chrome" };
    expect(installBrowserHost(env, { ...options, checkOnly: true }).mode).toBe("check");
    expect(existsSync(product)).toBe(false);
    // Reproduce the old mkdir behavior. Never repair an already existing ACL.
    mkdirSync(product);
    const sentinel = join(product, "preserve.txt");
    writeFileSync(sentinel, "unchanged fixture");
    expect(() => assertPrivateSupervisorPaths([{ path: product, kind: "directory" }])).toThrow(
      /private/i,
    );
    expect(() => installBrowserHost(env, options)).toThrow(/private/i);
    expect(registrations.size).toBe(0);
    expect(existsSync(host)).toBe(false);
    expect(readFileSync(sentinel, "utf8")).toBe("unchanged fixture");
    expect(() => assertPrivateSupervisorPaths([{ path: product, kind: "directory" }])).toThrow(
      /private/i,
    );
    // Remove only the synthetic directory and test a truly fresh install.
    rmSync(product, { recursive: true });
    expect(installBrowserHost(env, options).targets[0]?.action).toBe("installed");
    assertPrivateSupervisorPaths(
      [
        { path: product, kind: "directory" },
        { path: host, kind: "directory" },
      ],
      host,
    );
    expect(inspectBrowserHostStatus(env, "chrome")[0]?.healthy).toBe(true);
    expect(installBrowserHost(env, options).targets[0]?.action).toBe("unchanged");
    expect(registrations.size).toBe(1);
    expect(uninstallBrowserHost(env, "chrome").removed).toEqual(["chrome"]);
    expect(registrations.size).toBe(0);
  },
  90_000,
);
