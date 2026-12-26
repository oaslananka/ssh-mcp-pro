import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { buildProductionBrowserExtensions } from "../../scripts/build-browser-extension-prod.mjs";
import {
  firefoxPreviewFingerprint,
  verifyAmoPreview,
} from "../../scripts/lib/browser-store-amo-preview.mjs";
import { readPackageDirectory } from "../../scripts/lib/browser-store.mjs";

// A stale preview stops the Firefox submission after a release. Catch it in the pull request.
// Fix: node scripts/capture-firefox-preview.mjs
test("the stored Firefox preview shows the extension this source builds", () => {
  const output = mkdtempSync(join(tmpdir(), "ssh-mcp-preview-"));
  try {
    buildProductionBrowserExtensions(output, true);
    const fingerprint = firefoxPreviewFingerprint(readPackageDirectory(join(output, "firefox")));
    expect(() => verifyAmoPreview(fingerprint, {})).not.toThrow();
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});
