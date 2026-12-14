import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  assertTrustedNativeFile,
  privateDirectory,
  unchangedOrCreate,
} from "../../scripts/install-browser-status-host.mjs";
import { describe, expect, test } from "vitest";
import {
  makeBrowserNativeHostManifest,
  planLinuxBrowserStatusRegistration,
} from "../../src/remote/browser-native-manifest.js";
import {
  BROWSER_CHROMIUM_DEV_EXTENSION_ID,
  BROWSER_FIREFOX_EXTENSION_ID,
  BROWSER_NATIVE_HOST_NAME,
} from "../../src/remote/browser-protocol.js";
import { isAbsolute, join, resolve } from "node:path";

describe("native messaging manifest scope", () => {
  test.each(["chromium", "gecko"])("pins only the development identity: %s", (engine) => {
    const executable = resolve("dist/browser-native-bin.js");
    const result = makeBrowserNativeHostManifest(engine, executable);
    expect(result.name).toBe(BROWSER_NATIVE_HOST_NAME);
    expect(result.type).toBe("stdio");
    expect(result.path).toBe(executable);
    expect(isAbsolute(result.path)).toBe(true);
    expect(result).not.toHaveProperty("host_permissions");
    if (engine === "chromium") {
      expect(result).toHaveProperty("allowed_origins", [
        "chrome-extension://" + BROWSER_CHROMIUM_DEV_EXTENSION_ID + "/",
      ]);
      expect(result).not.toHaveProperty("allowed_extensions");
    } else {
      expect(result).toHaveProperty("allowed_extensions", [BROWSER_FIREFOX_EXTENSION_ID]);
      expect(result).not.toHaveProperty("allowed_origins");
    }
  });
  test("rejects unsupported engines, relative executable paths and escape characters", () => {
    const absolute = resolve("dist/browser-native-bin.js");
    for (const [engine, path] of [
      ["edge-production", absolute],
      ["chromium", "relative/host.sh"],
      ["gecko", absolute + "\0evil"],
      ["chromium", absolute + "\n"],
    ])
      expect(() => makeBrowserNativeHostManifest(engine, path)).toThrow();
  });
  test("plans user-only Linux registration with no broad extension allowlist", () => {
    const home = "/tmp/status-home";
    const node = "/usr/local/bin/node";
    const host = "/opt/ssh-mcp-pro/dist/browser-native-bin.js";
    const chromium = planLinuxBrowserStatusRegistration("chromium", home, node, host);
    const chrome = planLinuxBrowserStatusRegistration("chrome", home, node, host);
    const testing = planLinuxBrowserStatusRegistration("chrome-for-testing", home, node, host);
    const firefox = planLinuxBrowserStatusRegistration("firefox", home, node, host);
    expect(chrome.launcher).toBe(firefox.launcher);
    expect(chromium.launcher).toBe(chrome.launcher);
    expect(testing.launcher).toBe(chrome.launcher);
    expect(chrome.launcher).toContain("/.local/share/ssh-mcp-pro/status-host/host.sh");
    expect(chromium.manifestFile).toContain("/.config/chromium/NativeMessagingHosts/");
    expect(chrome.manifestFile).toContain("/.config/google-chrome/NativeMessagingHosts/");
    expect(testing.manifestFile).toContain(
      "/.config/google-chrome-for-testing/NativeMessagingHosts/",
    );
    expect(firefox.manifestFile).toContain("/.mozilla/native-messaging-hosts/");
    expect(chrome.wrapper).toContain(
      "exec '/usr/local/bin/node' '/opt/ssh-mcp-pro/dist/browser-native-bin.js'",
    );
    expect(chrome.wrapper).toContain('"$@"');
    expect(chrome.wrapper.endsWith("\n")).toBe(true);
    for (const plan of [chromium, chrome, testing]) {
      expect(JSON.parse(plan.manifest).allowed_origins).toEqual([
        "chrome-extension://" + BROWSER_CHROMIUM_DEV_EXTENSION_ID + "/",
      ]);
      expect(JSON.parse(plan.manifest).allowed_extensions).toBeUndefined();
    }
    expect(JSON.parse(firefox.manifest).allowed_extensions).toEqual([BROWSER_FIREFOX_EXTENSION_ID]);
  });

  test("refuses nonabsolute Linux registration paths and unknown browser names", () => {
    for (const args of [
      ["chromium", "relative", "/usr/bin/node", "/srv/host.js"],
      ["firefox", "/tmp/home", "node", "/srv/host.js"],
      ["other", "/tmp/home", "/usr/bin/node", "/srv/host.js"],
      ["firefox", "/tmp/home", "/usr/bin/node", "/srv/host.js\nwrong"],
    ]) {
      expect(() => planLinuxBrowserStatusRegistration(...args)).toThrow();
    }
  });
});

describe.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "Linux native host registration permissions",
  () => {
    test("rejects other-writable directories without changing them", () => {
      const root = mkdtempSync(join(tmpdir(), "native-host-permissions-"));
      try {
        const target = join(root, "config");
        mkdirSync(target, { mode: 0o700 });
        chmodSync(target, 0o775);
        expect(() => privateDirectory(root, "config")).toThrow("private user-owned location");
        chmodSync(target, 0o755);
        expect(privateDirectory(root, "config")).toBe(target);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("rejects a directory segment that would escape its parent", () => {
      const root = mkdtempSync(join(tmpdir(), "native-host-segment-"));
      try {
        const parent = join(root, "parent");
        mkdirSync(parent, { mode: 0o700 });
        expect(() => privateDirectory(parent, "../escaped")).toThrow(
          "Invalid native host directory segment",
        );
        expect(existsSync(join(root, "escaped"))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("rejects a private registration directory beneath a writable ancestor before creating files", () => {
      const root = mkdtempSync(join(tmpdir(), "native-host-ancestry-"));
      try {
        const shared = join(root, "shared");
        const parent = join(shared, "private");
        mkdirSync(shared, { mode: 0o700 });
        mkdirSync(parent, { mode: 0o700 });
        chmodSync(shared, 0o777);
        expect(() => privateDirectory(parent, "config")).toThrow(
          "Untrusted native host directory ancestry",
        );
        expect(existsSync(join(parent, "config"))).toBe(false);
        expect(() => unchangedOrCreate(join(parent, "host.sh"), "fixture", 0o700)).toThrow(
          "Untrusted native host directory ancestry",
        );
        expect(existsSync(join(parent, "host.sh"))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("only accepts native source files owned by the user or root and not writable by others", () => {
      const root = mkdtempSync(join(tmpdir(), "native-host-source-"));
      try {
        const source = join(root, "source.js");
        const redirected = join(root, "redirected.js");
        writeFileSync(source, "fixture", { mode: 0o600 });
        expect(() => assertTrustedNativeFile(source)).not.toThrow();
        chmodSync(source, 0o666);
        expect(() => assertTrustedNativeFile(source)).toThrow("not a trusted regular file");
        chmodSync(source, 0o600);
        symlinkSync(source, redirected);
        expect(() => assertTrustedNativeFile(redirected)).toThrow("not a trusted regular file");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("refuses identical but unsafe existing host files", () => {
      const root = mkdtempSync(join(tmpdir(), "native-host-permissions-"));
      try {
        const target = join(root, "host.sh");
        writeFileSync(target, "fixture", { mode: 0o700 });
        chmodSync(target, 0o777);
        expect(() => unchangedOrCreate(target, "fixture", 0o700)).toThrow(
          "Conflicting native host registration",
        );
        chmodSync(target, 0o700);
        expect(unchangedOrCreate(target, "fixture", 0o700)).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  },
);
