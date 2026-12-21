import { spawnSync } from "node:child_process";
import { StoreOperationError } from "./browser-store.mjs";
import { isNewerStableVersion, stableVersionParts } from "./browser-store-amo-release.mjs";

const PACKAGE_INPUTS = [
  "apps/browser-extension/prod",
  "apps/browser-extension/icons",
  "apps/browser-extension/status-public-key.txt",
  "apps/browser-direct",
  "scripts/build-browser-extension-prod.mjs",
  "scripts/build-browser-direct.mjs",
  "scripts/lib/browser-store.mjs",
  "src/remote/browser-origins.ts",
];
const FIREFOX_LISTING_INPUTS = [
  "apps/browser-extension/store-metadata.json",
  "apps/browser-extension/store-previews",
  "docs/security/privacy-policy.md",
];

export function releaseInputsChanged(version, store, git = spawnSync) {
  if (!stableVersionParts(version) || !["chrome", "firefox"].includes(store))
    throw new StoreOperationError("Store reported an unsupported release baseline");

  // Store data only selects from tags emitted by Git; it never becomes an argument.
  const inventory = git(
    "git",
    ["for-each-ref", "--merged=HEAD", "--format=%(refname)", "refs/tags/ssh-mcp-pro-v*"],
    { encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024 },
  );
  if (inventory.status !== 0 || typeof inventory.stdout !== "string")
    throw new StoreOperationError("Store release baseline inventory is unavailable");

  const prefix = "refs/tags/ssh-mcp-pro-v";
  const baseline = inventory.stdout
    .split(/\r?\n/u)
    .find((ref) => ref.startsWith(prefix) && ref.slice(prefix.length) === version);
  if (!baseline)
    throw new StoreOperationError("Store release baseline is not a known ancestor tag");

  const paths =
    store === "firefox" ? [...PACKAGE_INPUTS, ...FIREFOX_LISTING_INPUTS] : PACKAGE_INPUTS;
  const { status } = git(
    "git",
    ["diff", "--quiet", "--no-ext-diff", "--no-textconv", baseline, "HEAD", "--", ...paths],
    { stdio: "ignore", timeout: 10_000 },
  );
  if (status !== 0 && status !== 1)
    throw new StoreOperationError("Store release input comparison failed");
  return status === 1;
}

function latestChromeVersion(revision) {
  const channels = revision?.distributionChannels;
  if (
    !Array.isArray(channels) ||
    channels.length === 0 ||
    channels.some((channel) => !stableVersionParts(channel?.crxVersion))
  )
    throw new StoreOperationError("Chrome Web Store revision has no supported package version");
  return channels.reduce(
    (latest, { crxVersion }) => (isNewerStableVersion(crxVersion, latest) ? crxVersion : latest),
    channels[0].crxVersion,
  );
}

function submittedChromeHold(submitted, version, changed) {
  switch (submitted?.state) {
    case "PENDING_REVIEW":
      return "Chrome Web Store has a version pending review; no submission sent";
    case "STAGED":
    case "PUBLISHED_TO_TESTERS":
      return "Chrome Web Store has an active staged or tester revision; no submission sent";
    case "REJECTED": {
      const rejected = latestChromeVersion(submitted);
      if (!isNewerStableVersion(version, rejected) || !changed(rejected, "chrome"))
        return "Chrome Web Store rejected these release inputs; no duplicate submission sent";
      return null;
    }
    case "CANCELLED":
    case "PUBLISHED":
      return null;
    default:
      throw new StoreOperationError("Chrome Web Store submission state is unavailable");
  }
}

export function chromeReleaseHold(status, version, force, changed) {
  if (status.takenDown === true || status.warned === true)
    throw new StoreOperationError("Chrome Web Store item requires policy review before submission");
  const submitted = status.submittedItemRevisionStatus;
  const reviewHold = submitted ? submittedChromeHold(submitted, version, changed) : null;
  if (reviewHold) return reviewHold;
  if (status.lastAsyncUploadState === "IN_PROGRESS")
    return "Chrome Web Store has an upload in progress; no submission sent";
  if (!status.publishedItemRevisionStatus) return null;
  const published = latestChromeVersion(status.publishedItemRevisionStatus);
  if (!isNewerStableVersion(version, published))
    return "Chrome Web Store already serves this version or a newer one; no submission sent";
  if (!force && !changed(published, "chrome"))
    return "Chrome Web Store package unchanged since its published release; no submission sent";
  return null;
}

export function firefoxReleaseHold(addon, version, force, changed) {
  if (addon.latest_listed_version?.file?.status === "unreviewed")
    return "Firefox Add-ons has a version pending review; no submission sent";
  const published = addon.current_version;
  if (published?.file?.status !== "public" || !stableVersionParts(published.version))
    throw new StoreOperationError("Firefox Add-ons published release baseline is unavailable");
  if (!isNewerStableVersion(version, published.version)) return null;
  if (!force && !changed(published.version, "firefox"))
    return "Firefox Add-ons package unchanged since its published release; no submission sent";
  return null;
}
