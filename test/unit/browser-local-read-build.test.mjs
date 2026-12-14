import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import { makeLocalReadPreviewManifest } from "../../scripts/build-browser-local-read.mjs";

const key = readFileSync("apps/browser-extension/status-public-key.txt", "utf8").trim();

describe("local-only experimental page reader packaging", () => {
  test.each(["chromium", "firefox"])(
    "requires explicit user activation without persistent site access: %s",
    (browser) => {
      const manifest = makeLocalReadPreviewManifest(browser, "1.24.0", key);
      expect(manifest.manifest_version).toBe(3);
      expect(manifest.permissions).toEqual(["activeTab", "scripting"]);
      expect(manifest.action.default_popup).toBe("local-read.html");
      expect(manifest.incognito).toBe("not_allowed");
      for (const field of [
        "nativeMessaging",
        "host_permissions",
        "optional_host_permissions",
        "content_scripts",
        "background",
        "externally_connectable",
        "web_accessible_resources",
        "commands",
      ]) {
        if (field === "nativeMessaging") expect(manifest.permissions).not.toContain(field);
        else expect(manifest).not.toHaveProperty(field);
      }
      expect(manifest.content_security_policy.extension_pages).toContain("connect-src 'none'");
    },
  );
  test("deterministically builds both engines with byte-identical read-only resources", () => {
    execFileSync(process.execPath, ["scripts/build-browser-local-read.mjs"], {
      cwd: process.cwd(),
      stdio: "pipe",
      timeout: 20_000,
    });
    for (const engine of ["chromium", "firefox"]) {
      const folder = "artifacts/browser-local-read-preview/" + engine + "/";
      for (const file of [
        "local-read.html",
        "local-read-popup.js",
        "local-read-extract.js",
        "local-read.css",
        "status.css",
      ]) {
        expect(readFileSync(folder + file)).toEqual(readFileSync("apps/browser-extension/" + file));
      }
      const manifest = JSON.parse(readFileSync(folder + "manifest.json", "utf8"));
      expect(manifest.permissions).toEqual(["activeTab", "scripting"]);
      expect(manifest).not.toHaveProperty("host_permissions");
    }
  });

  test("fails closed for unrecognized engine and substituted key", () => {
    expect(() => makeLocalReadPreviewManifest("unknown", "1.24.0", key)).toThrow();
    expect(() => makeLocalReadPreviewManifest("chromium", "1.24.0", "")).toThrow();
  });
});
