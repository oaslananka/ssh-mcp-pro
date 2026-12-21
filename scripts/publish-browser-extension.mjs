#!/usr/bin/env node
/**
 * Check or submit a built browser extension to its store.
 *
 *   node scripts/publish-browser-extension.mjs chrome|firefox check|submit [package-dir]
 *
 * `check` verifies the store credentials and, for Firefox, runs AMO's
 * validator on the package without creating a version. `submit` uploads and
 * submits a new version for review; it also requires
 * BROWSER_STORE_SUBMIT=enabled, so a misconfigured run cannot publish.
 * Chrome requires its first item to be created in the dashboard; Firefox can create
 * its first listing through AMO's API using the checked-in store metadata.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  AMO_API,
  CHROME_API,
  StoreOperationError,
  amoAddonId,
  amoJwt,
  chromeAccessToken,
  chromeItemPath,
  readPackageDirectory,
  requireOk,
  storePackage,
} from "./lib/browser-store.mjs";

import {
  ensureAmoListingMetadata,
  ensureAmoVersionSource,
  prepareAmoReleaseEvidence,
  isNewerStableVersion,
} from "./lib/browser-store-amo-release.mjs";

import {
  ensureAmoApprovedPreview,
  firefoxPreviewFingerprint,
  verifyAmoPreview,
} from "./lib/browser-store-amo-preview.mjs";

import {
  chromeReleaseHold,
  firefoxReleaseHold,
  releaseInputsChanged,
} from "./lib/browser-store-baseline.mjs";

const PUBLISH_TYPES = new Set(["DEFAULT_PUBLISH", "STAGED_PUBLISH"]);
const POLL_ATTEMPTS = 60;
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const MAX_FETCH_ATTEMPTS = 3;

async function fetchWithRetry(url, init, io) {
  let response;
  for (let attempt = 0; attempt < MAX_FETCH_ATTEMPTS; attempt++) {
    response = await io.fetch(url, init);
    if (!RETRYABLE_STATUS.has(response.status) || attempt === MAX_FETCH_ATTEMPTS - 1) {
      return response;
    }
    await io.wait(1_000 * (attempt + 1));
  }
  return response;
}

function assertVersionMatches(manifest, env) {
  const expected = env.EXPECTED_EXTENSION_VERSION;
  if (expected && manifest.version !== expected) {
    throw new StoreOperationError(
      `Extension manifest version ${manifest.version} does not match expected version ${expected}`,
    );
  }
}

function chromeHasVersion(status, version) {
  const buckets = [status?.publishedItemRevisionStatus, status?.submittedItemRevisionStatus];
  return buckets.some((bucket) => {
    const channels = bucket?.distributionChannels;
    return Array.isArray(channels) && channels.some((ch) => ch?.crxVersion === version);
  });
}

export function parseArguments(argv) {
  const [store, mode, directory, ...rest] = argv;
  if (
    rest.length > 0 ||
    (store !== "chrome" && store !== "firefox") ||
    (mode !== "check" && mode !== "submit")
  ) {
    throw new StoreOperationError(
      "Usage: node scripts/publish-browser-extension.mjs chrome|firefox check|submit [package-dir]",
    );
  }
  const defaultPackage =
    store === "chrome"
      ? "artifacts/browser-extension/chromium"
      : "artifacts/browser-extension/firefox";
  return { store, mode, directory: resolve(directory ?? defaultPackage) };
}

function requireSubmitEnabled(env) {
  if (env.BROWSER_STORE_SUBMIT !== "enabled") {
    throw new StoreOperationError(
      "Submission is disabled; set BROWSER_STORE_SUBMIT=enabled to submit",
    );
  }
}

export async function runChrome(mode, archive, env, io, manifest) {
  const item = chromeItemPath(env);
  const token = await chromeAccessToken(env, io.fetch);
  const headers = { authorization: `Bearer ${token}` };
  const fetchStatus = async () =>
    (
      await requireOk(
        await fetchWithRetry(
          `${CHROME_API}/v2/${item}:fetchStatus`,
          {
            headers,
            redirect: "error",
            signal: AbortSignal.timeout(30_000),
          },
          io,
        ),
        "Chrome Web Store status",
      )
    ).json();
  const initialStatus = await fetchStatus();
  io.log("Chrome Web Store item reachable");
  if (mode === "check") return;

  requireSubmitEnabled(env);
  if (env.BROWSER_STORE_COMPARE_RELEASE === "true") {
    const hold = chromeReleaseHold(
      initialStatus,
      manifest?.version,
      env.BROWSER_STORE_FORCE === "true",
      io.releaseInputsChanged ?? releaseInputsChanged,
    );
    if (hold) {
      io.log(hold);
      return;
    }
  }
  if (manifest?.version && chromeHasVersion(initialStatus, manifest.version)) {
    io.log(`Chrome Web Store already has version ${manifest.version}; skipping duplicate submit`);
    return;
  }
  const publishType = env.CWS_PUBLISH_TYPE || "STAGED_PUBLISH";
  if (!PUBLISH_TYPES.has(publishType)) throw new StoreOperationError("CWS_PUBLISH_TYPE is invalid");
  const upload = await (
    await requireOk(
      await fetchWithRetry(
        `${CHROME_API}/upload/v2/${item}:upload`,
        {
          method: "POST",
          headers: { ...headers, "content-type": "application/zip" },
          body: archive,
          redirect: "error",
          signal: AbortSignal.timeout(120_000),
        },
        io,
      ),
      "Chrome Web Store upload",
    )
  ).json();
  let state = upload.uploadState;
  for (let attempt = 0; state === "IN_PROGRESS" && attempt < POLL_ATTEMPTS; attempt++) {
    await io.wait(5_000);
    state = (await fetchStatus()).lastAsyncUploadState;
  }
  if (state === "FAILED")
    throw new StoreOperationError("Chrome Web Store upload ended in state FAILED");
  if (state !== "SUCCEEDED")
    throw new StoreOperationError("Chrome Web Store upload did not succeed");
  await (
    await requireOk(
      await fetchWithRetry(
        `${CHROME_API}/v2/${item}:publish`,
        {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ publishType }),
          redirect: "error",
          signal: AbortSignal.timeout(60_000),
        },
        io,
      ),
      "Chrome Web Store publish",
    )
  ).json();
  io.log("Chrome Web Store submission accepted");
}

function validateAmoUploadState(upload, uploadId) {
  if (upload?.uuid !== uploadId) {
    throw new StoreOperationError("AMO returned a different upload identifier");
  }
  if (typeof upload.processed !== "boolean") {
    throw new StoreOperationError("AMO returned an invalid processing state");
  }
  if (upload.submitted === true) {
    throw new StoreOperationError("AMO upload was already submitted");
  }
}

function logAmoValidationOutcome(upload, io) {
  if (upload.valid !== true) {
    io.log("AMO validation rejected the package; see the developer dashboard for details");
    throw new StoreOperationError("AMO rejected the package");
  }
  const validation = upload.validation;
  const hasWarnings =
    validation && Number.isSafeInteger(validation.warnings) && validation.warnings > 0;
  io.log(
    hasWarnings
      ? "AMO validation passed with warnings; see the developer dashboard for details"
      : "AMO validation passed; see the developer dashboard for details",
  );
}

async function amoUpload(archive, channel, env, io) {
  const form = new FormData();
  form.append("upload", new Blob([archive], { type: "application/zip" }), "extension.zip");
  form.append("channel", channel);
  const auth = () => ({ authorization: `JWT ${amoJwt(env.AMO_JWT_ISSUER, env.AMO_JWT_SECRET)}` });
  let upload = await (
    await requireOk(
      await io.fetch(`${AMO_API}/addons/upload/`, {
        method: "POST",
        headers: auth(),
        body: form,
        redirect: "error",
        signal: AbortSignal.timeout(120_000),
      }),
      "AMO upload",
    )
  ).json();
  const uploadId = upload?.uuid;
  if (typeof uploadId !== "string" || !/^[A-Za-z0-9-]{1,128}$/u.test(uploadId)) {
    throw new StoreOperationError("AMO returned an invalid upload identifier");
  }
  // Bind every status request and eventual submission to this upload. Never
  // follow a provider-supplied URL or switch to an ID from a poll response.
  const statusUrl = new URL(`${AMO_API}/addons/upload/`);
  statusUrl.pathname += encodeURIComponent(uploadId) + "/";
  for (let attempt = 0; ; attempt++) {
    validateAmoUploadState(upload, uploadId);
    if (upload.processed) break;
    if (attempt >= POLL_ATTEMPTS) {
      throw new StoreOperationError("AMO validation did not finish in time");
    }
    await io.wait(5_000);
    upload = await (
      await requireOk(
        await io.fetch(statusUrl.href, {
          headers: auth(),
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        }),
        "AMO validation status",
      )
    ).json();
  }
  logAmoValidationOutcome(upload, io);
  return uploadId;
}

function amoAuth(env) {
  return { authorization: `JWT ${amoJwt(env.AMO_JWT_ISSUER, env.AMO_JWT_SECRET)}` };
}

function loadAmoStoreMetadata() {
  let metadata;
  try {
    metadata = JSON.parse(readFileSync("apps/browser-extension/store-metadata.json", "utf8"));
  } catch {
    throw new StoreOperationError("Firefox store metadata is unavailable or invalid");
  }
  return validateAmoStoreMetadata(metadata);
}

function hasEnglishMetadata(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.hasOwn(value, "en-US") &&
    typeof value["en-US"] === "string" &&
    value["en-US"].trim().length > 0
  );
}

export function validateAmoStoreMetadata(metadata) {
  const localizedFields = [
    metadata?.name,
    metadata?.summary,
    metadata?.description,
    metadata?.homepage,
    metadata?.developer_comments,
    metadata?.release_notes,
  ];
  if (
    typeof metadata?.slug !== "string" ||
    !/^[a-z0-9][a-z0-9-]{2,49}$/u.test(metadata.slug) ||
    metadata.default_locale !== "en-US" ||
    !localizedFields.every(hasEnglishMetadata) ||
    !Array.isArray(metadata.categories?.firefox) ||
    metadata.categories.firefox.length === 0 ||
    metadata.categories.firefox.some((category) => typeof category !== "string" || !category) ||
    typeof metadata.license !== "string" ||
    !metadata.license ||
    typeof metadata.approval_notes !== "string" ||
    !metadata.approval_notes.trim() ||
    typeof metadata.requires_payment !== "boolean" ||
    typeof metadata.is_experimental !== "boolean"
  ) {
    throw new StoreOperationError("Firefox store metadata is incomplete");
  }
  return metadata;
}

function loadAmoPrivacyPolicy() {
  try {
    const policy = readFileSync("docs/security/privacy-policy.md", "utf8").trim();
    if (policy.length < 100) throw new Error("Privacy policy is too short");
    return policy;
  } catch {
    throw new StoreOperationError("Firefox store privacy policy is unavailable");
  }
}

async function getAmoAddon(addon, env, io) {
  const response = await fetchWithRetry(
    `${AMO_API}/addons/addon/${encodeURIComponent(addon)}/`,
    {
      headers: amoAuth(env),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    },
    io,
  );
  if (response.status === 404) return null;
  return (await requireOk(response, "AMO add-on lookup")).json();
}

function findAmoVersion(addon, version, env, io, page = 1) {
  // Scan all channels, with bounded locally constructed page requests.
  // Never follow a provider-supplied URL.
  if (page > 20)
    return Promise.reject(
      new StoreOperationError("AMO version lookup exceeded its safe page limit"),
    );
  const url =
    AMO_API +
    "/addons/addon/" +
    encodeURIComponent(addon) +
    "/versions/?filter=all_with_unlisted&page_size=100&page=" +
    page;
  return fetchWithRetry(
    url,
    { headers: amoAuth(env), redirect: "error", signal: AbortSignal.timeout(30_000) },
    io,
  )
    .then((response) => requireOk(response, "AMO version lookup"))
    .then((response) => response.json())
    .then((body) => {
      if (
        !Array.isArray(body?.results) ||
        !(body.next === null || (typeof body.next === "string" && body.next.length > 0))
      ) {
        throw new StoreOperationError("AMO returned an invalid version list");
      }
      const existing = body.results.find((item) => item?.version === version);
      if (existing) return existing;
      if (body.next === null) return null;
      return findAmoVersion(addon, version, env, io, page + 1);
    });
}

function assertAmoListedVersion(version, expectedVersion) {
  if (version?.version !== expectedVersion)
    throw new StoreOperationError("AMO returned a different extension version");
  if (
    version.channel !== "listed" ||
    version.is_disabled === true ||
    !["public", "unreviewed"].includes(version.file?.status)
  ) {
    throw new StoreOperationError("AMO version exists but is not an active listed submission");
  }
}

async function ensureAmoPrivacyPolicy(addon, privacyPolicy, env, io) {
  const url = `${AMO_API}/addons/addon/${encodeURIComponent(addon)}/eula_policy/`;
  const current = await (
    await requireOk(
      await fetchWithRetry(
        url + "?show_source=true",
        {
          headers: amoAuth(env),
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        },
        io,
      ),
      "AMO privacy policy lookup",
    )
  ).json();
  if (current?.privacy_policy?.["en-US"]?.replaceAll("\r\n", "\n") === privacyPolicy) return;
  await requireOk(
    await io.fetch(url, {
      method: "PATCH",
      headers: { ...amoAuth(env), "content-type": "application/json" },
      body: JSON.stringify({
        privacy_policy: { ...current?.privacy_policy, "en-US": privacyPolicy },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    }),
    "AMO privacy policy update",
  );
  io.log("AMO privacy policy synchronized");
}

async function submitAmoVersion(addon, uploadId, expectedVersion, metadata, env, io) {
  const body = {
    upload: uploadId,
    license: metadata.license,
    release_notes: metadata.release_notes,
    approval_notes: metadata.approval_notes,
  };
  const response = await requireOk(
    await io.fetch(AMO_API + "/addons/addon/" + encodeURIComponent(addon) + "/versions/", {
      method: "POST",
      headers: { ...amoAuth(env), "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    }),
    "AMO version submission",
  );
  assertAmoListedVersion(await response.json(), expectedVersion);
}

async function createAmoAddon(addon, uploadId, manifest, metadata, env, io) {
  const manifestGuid = manifest?.browser_specific_settings?.gecko?.id;
  if (addon !== manifestGuid) {
    throw new StoreOperationError("AMO first listing must use the Firefox manifest add-on ID");
  }
  const body = {
    slug: metadata.slug,
    default_locale: metadata.default_locale,
    name: metadata.name,
    summary: metadata.summary,
    description: metadata.description,
    homepage: metadata.homepage,
    categories: metadata.categories,
    requires_payment: metadata.requires_payment,
    is_experimental: metadata.is_experimental,
    developer_comments: metadata.developer_comments,
    version: {
      upload: uploadId,
      license: metadata.license,
      release_notes: metadata.release_notes,
      approval_notes: metadata.approval_notes,
    },
  };
  const created = await (
    await requireOk(
      await io.fetch(`${AMO_API}/addons/addon/`, {
        method: "POST",
        headers: { ...amoAuth(env), "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      }),
      "AMO first listing submission",
    )
  ).json();
  if (created?.guid !== manifestGuid) {
    throw new StoreOperationError("AMO created a different add-on identity");
  }
  assertAmoListedVersion(created.latest_listed_version, manifest.version);
}

async function updateExistingAmoListing(existing, context) {
  const { addon, archive, manifest, metadata, privacyPolicy, env, io, fingerprint } = context;
  const manifestGuid = manifest.browser_specific_settings.gecko.id;
  if (existing.guid !== manifestGuid) {
    throw new StoreOperationError("AMO add-on ID does not match the Firefox manifest");
  }
  if (existing.is_disabled === true)
    throw new StoreOperationError("AMO add-on is disabled; review its status in the dashboard");
  if (env.BROWSER_STORE_COMPARE_RELEASE === "true") {
    const hold = firefoxReleaseHold(
      existing,
      manifest.version,
      env.BROWSER_STORE_FORCE === "true",
      io.releaseInputsChanged ?? releaseInputsChanged,
    );
    if (hold) {
      io.log(hold);
      return;
    }
    verifyAmoPreview(fingerprint, io);
  }
  const version = await findAmoVersion(addon, manifest.version, env, io);
  if (version) assertAmoListedVersion(version, manifest.version);
  if (version && existing.latest_listed_version?.version !== manifest.version) {
    io.log("AMO historical listed version exists; preserving newer listing metadata");
    return;
  }
  if (!version) {
    const latest = existing.latest_listed_version;
    if (
      latest?.file?.status !== "public" ||
      !isNewerStableVersion(manifest.version, latest.version)
    )
      throw new StoreOperationError(
        "AMO new version requires a newer release than the latest approved listed version",
      );
  }
  const evidence = prepareAmoReleaseEvidence(metadata, manifest, archive, env, io);
  if (version) {
    await ensureAmoVersionSource(addon, manifest.version, evidence, env, io);
    await ensureAmoPrivacyPolicy(addon, privacyPolicy, env, io);
    const current = await ensureAmoListingMetadata(addon, manifest, metadata, env, io);
    await ensureAmoApprovedPreview(addon, manifest, current, fingerprint, env, io);
    io.log(`AMO already has version ${manifest.version}; skipping duplicate submit`);
    return;
  }
  await ensureAmoPrivacyPolicy(addon, privacyPolicy, env, io);
  const uploadId = await amoUpload(archive, "listed", env, io);
  await submitAmoVersion(addon, uploadId, manifest.version, evidence.metadata, env, io);
  await ensureAmoVersionSource(addon, manifest.version, evidence, env, io);
  const current = await ensureAmoListingMetadata(addon, manifest, metadata, env, io);
  await ensureAmoApprovedPreview(addon, manifest, current, fingerprint, env, io);
  io.log("AMO version submitted for review");
  return;
}

export async function runFirefox(mode, archive, manifest, env, io, fingerprint) {
  if (env.AMO_BASE_URL !== undefined)
    throw new StoreOperationError("AMO_BASE_URL is not supported");
  const addon = amoAddonId(env, manifest);
  await requireOk(
    await io.fetch(`${AMO_API}/accounts/profile/`, {
      headers: amoAuth(env),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    }),
    "AMO credential check",
  );
  io.log("AMO credentials accepted");
  if (mode === "check") {
    // Validation only: an upload that is never attached to a version expires.
    await amoUpload(archive, "listed", env, io);
    io.log("AMO package validation passed; no listing or version was created");
    return;
  }

  requireSubmitEnabled(env);
  const metadata = loadAmoStoreMetadata();
  const privacyPolicy = loadAmoPrivacyPolicy();
  const manifestGuid = manifest?.browser_specific_settings?.gecko?.id;
  if (typeof manifestGuid !== "string" || !manifestGuid) {
    throw new StoreOperationError("Firefox manifest is missing its add-on ID");
  }

  const existing = await getAmoAddon(addon, env, io);
  if (existing) {
    await updateExistingAmoListing(existing, {
      addon,
      archive,
      manifest,
      metadata,
      privacyPolicy,
      env,
      io,
      fingerprint,
    });
    return;
  }

  if (addon !== manifestGuid) {
    throw new StoreOperationError("AMO first listing must use the Firefox manifest add-on ID");
  }
  const evidence = prepareAmoReleaseEvidence(metadata, manifest, archive, env, io);
  if (env.BROWSER_STORE_COMPARE_RELEASE === "true") verifyAmoPreview(fingerprint, io);
  const uploadId = await amoUpload(archive, "listed", env, io);
  await createAmoAddon(addon, uploadId, manifest, evidence.metadata, env, io);
  await ensureAmoVersionSource(addon, manifest.version, evidence, env, io);
  await ensureAmoPrivacyPolicy(addon, privacyPolicy, env, io);
  io.log("AMO first listing created and submitted for review");
}

const DEFAULT_IO = { fetch, log: console.log, wait: delay };

export async function main(argv = process.argv.slice(2), env = process.env, io = DEFAULT_IO) {
  const { store, mode, directory } = parseArguments(argv);
  const files = readPackageDirectory(directory);
  const { manifest, archive } = storePackage(files, store);
  assertVersionMatches(manifest, env);
  io.log(`Prepared browser extension archive (${manifest.version}): ${archive.length} bytes`);
  if (store === "chrome") await runChrome(mode, archive, env, io, manifest);
  else {
    const fingerprint = firefoxPreviewFingerprint(files);
    if (
      mode === "submit" &&
      env.BROWSER_STORE_SUBMIT === "enabled" &&
      env.BROWSER_STORE_COMPARE_RELEASE !== "true"
    ) {
      verifyAmoPreview(fingerprint, io);
    }
    await runFirefox(mode, archive, manifest, env, io, fingerprint);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(
      error instanceof StoreOperationError
        ? error.message
        : "Store operation failed; check the selected package and store configuration",
    );
    process.exitCode = 1;
  }
}
