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
import { isAbsolute, resolve } from "node:path";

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
