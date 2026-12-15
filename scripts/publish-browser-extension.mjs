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
 * The first version of each item is created by hand in the store dashboards.
 */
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

export async function runFirefox(mode, archive, manifest, env, io) {
  if (env.AMO_BASE_URL !== undefined)
    throw new StoreOperationError("AMO_BASE_URL is not supported");
  const addon = amoAddonId(env, manifest);
  const auth = { authorization: `JWT ${amoJwt(env.AMO_JWT_ISSUER, env.AMO_JWT_SECRET)}` };
  await requireOk(
    await io.fetch(`${AMO_API}/accounts/profile/`, {
      headers: auth,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    }),
    "AMO credential check",
  );
  io.log("AMO credentials accepted");
  if (mode === "check") {
    // Validation only: an upload that is never attached to a version expires.
    await amoUpload(archive, "listed", env, io);
    return;
  }
  requireSubmitEnabled(env);
  const uploadId = await amoUpload(archive, "listed", env, io);
  const body = { upload: uploadId };
  if (env.AMO_LICENSE) body.license = env.AMO_LICENSE;
  await (
    await requireOk(
      await io.fetch(`${AMO_API}/addons/addon/${encodeURIComponent(addon)}/versions/`, {
        method: "POST",
        headers: {
          authorization: `JWT ${amoJwt(env.AMO_JWT_ISSUER, env.AMO_JWT_SECRET)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      }),
      "AMO version submission",
    )
  ).json();
  io.log("AMO version submitted for review");
}

const DEFAULT_IO = { fetch, log: console.log, wait: delay };

export async function main(argv = process.argv.slice(2), env = process.env, io = DEFAULT_IO) {
  const { store, mode, directory } = parseArguments(argv);
  const { manifest, archive } = storePackage(readPackageDirectory(directory), store);
  assertVersionMatches(manifest, env);
  io.log(`Prepared browser extension archive (${manifest.version}): ${archive.length} bytes`);
  if (store === "chrome") await runChrome(mode, archive, env, io, manifest);
  else await runFirefox(mode, archive, manifest, env, io);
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
