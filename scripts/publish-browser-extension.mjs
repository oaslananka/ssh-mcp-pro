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
  amoAddonId,
  amoJwt,
  chromeAccessToken,
  chromeItemPath,
  readPackageDirectory,
  requireOk,
  storePackage,
} from "./lib/browser-store.mjs";

const DEFAULT_PACKAGES = {
  chrome: "artifacts/browser-extension-status/chromium",
  firefox: "artifacts/browser-extension-status/firefox",
};
const PUBLISH_TYPES = new Set(["DEFAULT_PUBLISH", "STAGED_PUBLISH"]);
const POLL_ATTEMPTS = 60;

export function parseArguments(argv) {
  const [store, mode, directory, ...rest] = argv;
  if (
    rest.length > 0 ||
    !Object.hasOwn(DEFAULT_PACKAGES, store ?? "") ||
    (mode !== "check" && mode !== "submit")
  ) {
    throw new Error(
      "Usage: node scripts/publish-browser-extension.mjs chrome|firefox check|submit [package-dir]",
    );
  }
  return { store, mode, directory: resolve(directory ?? DEFAULT_PACKAGES[store]) };
}

function requireSubmitEnabled(env) {
  if (env.BROWSER_STORE_SUBMIT !== "enabled") {
    throw new Error("Submission is disabled; set BROWSER_STORE_SUBMIT=enabled to submit");
  }
}

function summarizeChromeStatus(status) {
  const keys = ["itemId", "publishedItemRevisionStatus", "submittedItemRevisionStatus"];
  const summary = Object.fromEntries(
    keys.filter((key) => key in status).map((k) => [k, status[k]]),
  );
  if ("lastAsyncUploadState" in status) summary.lastAsyncUploadState = status.lastAsyncUploadState;
  return JSON.stringify(summary);
}

export async function runChrome(mode, archive, env, io) {
  const item = chromeItemPath(env);
  const token = await chromeAccessToken(env, io.fetch);
  const headers = { authorization: `Bearer ${token}` };
  const fetchStatus = async () =>
    (
      await requireOk(
        await io.fetch(`${CHROME_API}/v2/${item}:fetchStatus`, {
          headers,
          signal: AbortSignal.timeout(30_000),
        }),
        "Chrome Web Store status",
      )
    ).json();
  const status = await fetchStatus();
  io.log(`Chrome Web Store item reachable: ${summarizeChromeStatus(status)}`);
  if (mode === "check") return;

  requireSubmitEnabled(env);
  const publishType = env.CWS_PUBLISH_TYPE || "STAGED_PUBLISH";
  if (!PUBLISH_TYPES.has(publishType)) throw new Error("CWS_PUBLISH_TYPE is invalid");
  const upload = await (
    await requireOk(
      await io.fetch(`${CHROME_API}/upload/v2/${item}:upload`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/zip" },
        body: archive,
        signal: AbortSignal.timeout(120_000),
      }),
      "Chrome Web Store upload",
    )
  ).json();
  let state = upload.uploadState;
  for (let attempt = 0; state === "IN_PROGRESS" && attempt < POLL_ATTEMPTS; attempt++) {
    await io.wait(5_000);
    state = (await fetchStatus()).lastAsyncUploadState;
  }
  if (state !== "SUCCEEDED") throw new Error(`Chrome Web Store upload ended in state ${state}`);
  const published = await (
    await requireOk(
      await io.fetch(`${CHROME_API}/v2/${item}:publish`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ publishType }),
        signal: AbortSignal.timeout(60_000),
      }),
      "Chrome Web Store publish",
    )
  ).json();
  io.log(`Chrome Web Store submission state: ${published.state ?? "unknown"} (${publishType})`);
}

async function amoUpload(archive, channel, env, io) {
  const form = new FormData();
  form.append("upload", new Blob([archive], { type: "application/zip" }), "extension.zip");
  form.append("channel", channel);
  const base = env.AMO_BASE_URL || AMO_API;
  const auth = () => ({ authorization: `JWT ${amoJwt(env.AMO_JWT_ISSUER, env.AMO_JWT_SECRET)}` });
  let upload = await (
    await requireOk(
      await io.fetch(`${base}/addons/upload/`, {
        method: "POST",
        headers: auth(),
        body: form,
        signal: AbortSignal.timeout(120_000),
      }),
      "AMO upload",
    )
  ).json();
  for (let attempt = 0; !upload.processed && attempt < POLL_ATTEMPTS; attempt++) {
    await io.wait(5_000);
    upload = await (
      await requireOk(
        await io.fetch(`${base}/addons/upload/${encodeURIComponent(upload.uuid)}/`, {
          headers: auth(),
          signal: AbortSignal.timeout(30_000),
        }),
        "AMO validation status",
      )
    ).json();
  }
  if (!upload.processed) throw new Error("AMO validation did not finish in time");
  const validation = upload.validation ?? {};
  io.log(
    `AMO validation: ${upload.valid ? "valid" : "invalid"}, ` +
      `${validation.errors ?? 0} error(s), ${validation.warnings ?? 0} warning(s)`,
  );
  for (const message of (validation.messages ?? []).slice(0, 20)) {
    io.log(`  ${message.type ?? "notice"}: ${String(message.message ?? "").slice(0, 200)}`);
  }
  if (!upload.valid) throw new Error("AMO rejected the package");
  return upload;
}

export async function runFirefox(mode, archive, manifest, env, io) {
  const addon = amoAddonId(env, manifest);
  const base = env.AMO_BASE_URL || AMO_API;
  const auth = { authorization: `JWT ${amoJwt(env.AMO_JWT_ISSUER, env.AMO_JWT_SECRET)}` };
  await requireOk(
    await io.fetch(`${base}/accounts/profile/`, {
      headers: auth,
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
  const upload = await amoUpload(archive, "listed", env, io);
  const body = { upload: upload.uuid };
  if (env.AMO_LICENSE) body.license = env.AMO_LICENSE;
  const version = await (
    await requireOk(
      await io.fetch(`${base}/addons/addon/${encodeURIComponent(addon)}/versions/`, {
        method: "POST",
        headers: {
          authorization: `JWT ${amoJwt(env.AMO_JWT_ISSUER, env.AMO_JWT_SECRET)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      }),
      "AMO version submission",
    )
  ).json();
  io.log(`AMO version ${version.version ?? manifest.version} submitted for review`);
}

export async function main(
  argv = process.argv.slice(2),
  env = process.env,
  io = { fetch, log: console.log, wait: delay },
) {
  const { store, mode, directory } = parseArguments(argv);
  const { manifest, archive } = storePackage(readPackageDirectory(directory), store);
  io.log(`${manifest.name} ${manifest.version}: ${archive.length} bytes for ${store}`);
  if (store === "chrome") await runChrome(mode, archive, env, io);
  else await runFirefox(mode, archive, manifest, env, io);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Store request failed");
    process.exitCode = 1;
  });
}
