import { describe, expect, test } from "vitest";
import { makePreviewManifest, previewFiles } from "../../scripts/build-browser-extension.mjs";

describe("local browser extension preview package", () => {
  test.each(["chromium", "firefox"])(
    "has a closed, permissionless MV3 manifest for %s",
    (engine) => {
      const manifest = makePreviewManifest(engine, "1.24.0");
      expect(manifest.manifest_version).toBe(3);
      expect(manifest.version).toBe("1.24.0");
      expect(manifest.name).toMatch(/Preview/);
      expect(manifest.action.default_popup).toBe("consent.html");
      for (const key of [
        "permissions",
        "optional_permissions",
        "host_permissions",
        "optional_host_permissions",
        "content_scripts",
        "background",
        "externally_connectable",
        "web_accessible_resources",
        "key",
      ]) {
        expect(manifest).not.toHaveProperty(key);
      }
      expect(manifest.content_security_policy.extension_pages).toBe(
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; object-src 'none'; connect-src 'none'; base-uri 'none'",
      );
      expect(manifest.incognito).toBe("not_allowed");
    },
  );
  test("Firefox preview uses a distinct fixed local ID and no data collection", () => {
    const firefox = makePreviewManifest("firefox", "1.24.0");
    expect(firefox.browser_specific_settings.gecko.id).toBe("browser-sharing-preview@ssh-mcp-pro");
    expect(firefox.browser_specific_settings.gecko.data_collection_permissions.required).toEqual([
      "none",
    ]);
    expect(makePreviewManifest("chromium", "1.24.0")).not.toHaveProperty(
      "browser_specific_settings",
    );
  });
  test("rejects unknown engines and invalid browser versions", () => {
    expect(() => makePreviewManifest("unknown", "1.24.0")).toThrow();
    for (const version of ["", "1.24.0-beta", "01.2.3", "1.65536.0", "1.2", "0.0.0"]) {
      expect(() => makePreviewManifest("chromium", version)).toThrow();
    }
  });
  test("packages only the explicit preview files, no host or credentials", () => {
    expect(previewFiles()).toEqual([
      "consent.html",
      "consent.css",
      "consent-panel.js",
      "preview-entry.js",
      "browser-origins.js",
      "browser-read-session.js",
      "browser-consent.js",
    ]);
    const files = previewFiles();
    files.push("unexpected");
    expect(previewFiles()).not.toContain("unexpected");
  });
});
