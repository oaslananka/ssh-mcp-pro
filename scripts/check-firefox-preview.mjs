#!/usr/bin/env node
/**
 * Fails when the stored Firefox store preview no longer matches the built
 * Firefox package, which is exactly what stops a store submission later.
 * Fix it with: node scripts/capture-firefox-preview.mjs
 */
import { resolve } from "node:path";
import { firefoxPreviewFingerprint, verifyAmoPreview } from "./lib/browser-store-amo-preview.mjs";
import { readPackageDirectory } from "./lib/browser-store.mjs";

try {
  const files = readPackageDirectory(resolve("artifacts", "browser-extension", "firefox"));
  verifyAmoPreview(firefoxPreviewFingerprint(files), {});
  console.log("check-firefox-preview: the stored Firefox preview matches the built package.");
} catch (error) {
  console.error(`check-firefox-preview: ${error instanceof Error ? error.message : error}`);
  console.error("Run `node scripts/capture-firefox-preview.mjs` and commit the result.");
  process.exit(1);
}
