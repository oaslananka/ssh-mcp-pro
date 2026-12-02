#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { selectRelease, finalizeDraft } from "./lib/release-draft.mjs";
import { createReleaseApi, loadReleaseAssets } from "./lib/release-api.mjs";

const {
  GITHUB_REPOSITORY: repo,
  GITHUB_SHA: source,
  GH_TOKEN: token,
  GITHUB_OUTPUT: output,
} = process.env;
const version = JSON.parse(readFileSync("package.json", "utf8")).version;
const manifest = JSON.parse(readFileSync(".release-please-manifest.json", "utf8"))["."];
if (
  repo !== "oaslananka/ssh-mcp-pro" ||
  !/^[a-f0-9]{40}$/.test(source ?? "") ||
  !token ||
  !/^\d+\.\d+\.\d+$/.test(version) ||
  manifest !== version
) {
  throw new Error("Invalid release repository, source or version");
}
const tag = "ssh-mcp-pro-v" + version;
const api = createReleaseApi({ repo, token });
if (process.argv[2] === "detect") {
  if (!output) throw new Error("Missing GITHUB_OUTPUT");
  const state = selectRelease(await api.listReleases(), tag, source);
  appendFileSync(
    output,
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
