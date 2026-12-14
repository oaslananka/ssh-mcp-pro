import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { makeStatusManifest, statusExtensionId } from "../../scripts/build-browser-status.mjs";
import { BROWSER_CHROMIUM_DEV_EXTENSION_ID } from "../../src/remote/browser-protocol.js";

const publicKey = readFileSync("apps/browser-extension/status-public-key.txt", "utf8").trim();

describe("status-only browser extension package", () => {
  test("a public, fixed Chromium development key matches the host caller allowlist", () => {
    expect(statusExtensionId(publicKey)).toBe(BROWSER_CHROMIUM_DEV_EXTENSION_ID);
    expect(makeStatusManifest("chromium", "1.24.0", publicKey).key).toBe(publicKey);
    expect(makeStatusManifest("firefox", "1.24.0", publicKey)).not.toHaveProperty("key");
  });
  test.each(["chromium", "firefox"])(
    "does not request page, host or debugger capabilities: %s",
    (engine) => {
      const manifest = makeStatusManifest(engine, "1.24.0", publicKey);
      expect(manifest.manifest_version).toBe(3);
      expect(manifest.incognito).toBe("not_allowed");
      expect(manifest.permissions).toEqual(["nativeMessaging"]);
      expect(manifest.action.default_popup).toBe("status.html");
      expect(manifest.content_security_policy.extension_pages).toContain("connect-src 'none'");
      for (const field of [
        "host_permissions",
        "optional_permissions",
        "content_scripts",
        "web_accessible_resources",
        "externally_connectable",
        "commands",
      ])
        expect(manifest).not.toHaveProperty(field);
    },
  );
  test("provides the correct isolated background adapter for each engine", () => {
    expect(makeStatusManifest("chromium", "1.24.0", publicKey).background).toEqual({
      service_worker: "status-background.js",
    });
    const gecko = makeStatusManifest("firefox", "1.24.0", publicKey);
    expect(gecko.background).toEqual({ scripts: ["status-background.js"] });
    expect(gecko.browser_specific_settings.gecko.id).toBe("browser-control@ssh-mcp-pro");
    expect(gecko.browser_specific_settings.gecko.data_collection_permissions.required).toEqual([
      "none",
    ]);
  });
  test("rejects unsupported engines, versions and substituted development keys", () => {
    expect(() => makeStatusManifest("edge-production", "1.24.0", publicKey)).toThrow();
    expect(() => makeStatusManifest("chromium", "0.0.0", publicKey)).toThrow();
    expect(() => makeStatusManifest("firefox", "1.24.0-beta", publicKey)).toThrow();
    expect(() => makeStatusManifest("chromium", "1.24.0", "")).toThrow();
    expect(() => makeStatusManifest("chromium", "1.24.0", publicKey + "AA")).toThrow();
  });
});
