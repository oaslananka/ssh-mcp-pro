#!/usr/bin/env node
/**
 * One command for a marketplace submission: validates the documented field
 * limits, builds the verified plugin ZIPs and writes a one-page checklist.
 *
 *   pnpm run submit:kit                 build into artifacts/submission-kit
 *   pnpm run submit:kit -- --live       also check the deployed server
 *   pnpm run submit:kit -- --check      limits only, write nothing
 *   pnpm run submit:kit -- --out DIR    choose the output folder
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildKit, checkLimits, checkLive, collectKit } from "./lib/submission-kit.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
const outDir =
  outIndex >= 0 ? resolve(args[outIndex + 1] ?? "") : join(root, "artifacts", "submission-kit");

function printLive(results) {
  for (const check of results) {
    console.log(`${check.level.toUpperCase().padEnd(5)} ${check.name}: ${check.detail}`);
  }
}

async function main() {
  const kit = collectKit(root);
  const live = args.includes("--live") ? await checkLive(kit) : undefined;
  if (args.includes("--check")) {
    const problems = checkLimits(kit);
    problems.forEach((problem) => console.error(`LIMIT ${problem}`));
    if (live) printLive(live);
    return problems.length > 0 || live?.some((check) => check.level === "error") ? 1 : 0;
  }
  const { bundles, problems } = buildKit({ root, outDir, live });
  console.log(`Submission kit ${kit.version} written to ${outDir}`);
  bundles.forEach((bundle) => console.log(`  ${bundle.name}`));
  console.log(`  SUBMISSION.md`);
  problems.forEach((problem) => console.error(`LIMIT ${problem}`));
  if (live) printLive(live);
  return problems.length > 0 || live?.some((check) => check.level === "error") ? 1 : 0;
}

process.exitCode = await main();
