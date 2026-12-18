#!/usr/bin/env node
/**
 * Builds every ready-to-upload release ZIP (browser extensions, ChatGPT, Claude
 * and Antigravity plugins) plus one SHA-256 checksum file into the output folder.
 *
 *   node scripts/build-release-bundles.mjs [--out artifacts]
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildReleaseBundles } from "./lib/release-bundles.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = process.argv.includes("--out")
  ? resolve(process.argv[process.argv.indexOf("--out") + 1] ?? "")
  : join(root, "artifacts");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const names = buildReleaseBundles({ root, outDir: out, version });
console.log(`Release bundles for ${version} written to ${out}:\n  ${names.join("\n  ")}`);
