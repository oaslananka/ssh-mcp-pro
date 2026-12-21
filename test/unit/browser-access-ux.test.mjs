import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { directManifest } from "../../scripts/build-browser-direct.mjs";

test.each(["chromium", "firefox"])(
  "%s can check its own dashboard without opening network permissions",
  (target) => {
    const manifest = directManifest(target);
    expect(
      manifest.content_security_policy.extension_pages
        .match(/connect-src ([^;]+)/u)?.[1]
        .split(" ")
        .sort(),
    ).toEqual(["https://ssh-mcp-pro.oaslananka.dev", "wss://ssh-mcp-pro.oaslananka.dev"]);
    expect(manifest.host_permissions).toEqual(["https://ssh-mcp-pro.oaslananka.dev/*"]);
    expect(manifest.incognito).toBe("not_allowed");
  },
);

test("the popup action log remains visible with ordinary access", () => {
  const popup = readFileSync(
    new URL("../../apps/browser-direct/popup.js", import.meta.url),
    "utf8",
  );
  expect(popup).not.toMatch(/logCard.*hidden\s*=\s*!fullAccess/u);
});
