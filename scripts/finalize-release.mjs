#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { selectRelease, finalizeDraft } from "./lib/release-draft.mjs";
import { createReleaseApi, loadReleaseAssets } from "./lib/release-api.mjs";

const repo = process.env.GITHUB_REPOSITORY;
const source = process.env.GITHUB_SHA;
const credential = process.env.GH_TOKEN;
const version = JSON.parse(readFileSync("package.json", "utf8")).version;
const manifest = JSON.parse(readFileSync(".release-please-manifest.json", "utf8"))["."];
if (
  repo !== "oaslananka/ssh-mcp-pro" ||
  !/^[a-f0-9]{40}$/.test(source ?? "") ||
  !credential ||
  !/^\d+\.\d+\.\d+$/.test(version) ||
  manifest !== version
) {
  throw new Error("Invalid release repository, source or version");
}
const tag = "ssh-mcp-pro-v" + version;
const api = createReleaseApi({ repo, token: credential });
if (process.argv[2] === "detect") {
  const state = selectRelease(await api.listReleases(), tag, source);
  process.stdout.write(
    "version=" +
      version +
      "\ncandidate=" +
      state.candidate +
      "\ndraft_exists=" +
      state.draftExists +
      "\n",
  );
} else if (process.argv[2] === "publish") {
  await finalizeDraft(api, { tag, source, assets: loadReleaseAssets("artifacts", version) });
  console.log("Verified published release " + tag + " at " + source);
} else {
  throw new Error("Expected detect or publish");
}
