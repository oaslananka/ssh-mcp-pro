/**
 * Helpers for submitting the browser extension to the Chrome Web Store (API v2)
 * and addons.mozilla.org (API v5). Node built-ins only: no store SDK or CLI
 * is installed in the release toolchain. Credentials are read from the
 * environment by the caller and are never logged or written to disk.
 */
import { createHmac, createSign, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";

export const CHROME_SCOPE = "https://www.googleapis.com/auth/chromewebstore";
export const CHROME_API = "https://chromewebstore.googleapis.com";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const AMO_API = "https://addons.mozilla.org/api/v5";
const MAX_PACKAGE_FILES = 200;
const MAX_PACKAGE_BYTES = 20 * 1024 * 1024;

/** 1980-01-01 00:00:00 in MS-DOS format, so the same files give the same bytes. */
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const DOS_TIME = 0;

function safeEntryName(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 200 &&
    !name.startsWith("/") &&
    !name.includes("\\") &&
    !name.split("/").some((part) => part === "" || part === "." || part === "..") &&
    [...name].every((character) => character >= " " && character <= "~")
  );
}

/** Create a deterministic ZIP archive from in-memory files. */
export function createZip(files) {
  const entries = [...files].sort((left, right) => (left.name < right.name ? -1 : 1));
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    if (!safeEntryName(name)) throw new StoreOperationError("Unsafe package entry name");
    const nameBytes = Buffer.from(name, "utf8");
    const compressed = deflateRawSync(data, { level: 9 });
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, compressed);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** Read a built extension directory; refuse links and unexpected file types. */
export function readPackageDirectory(directory) {
  const root = lstatSync(directory);
  if (!root.isDirectory() || root.isSymbolicLink())
    throw new StoreOperationError("Package is not a directory");
  const files = [];
  let total = 0;
  const visit = (current) => {
    for (const item of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, item.name);
      if (item.isSymbolicLink()) throw new StoreOperationError("Package contains a link");
      if (item.isDirectory()) {
        visit(path);
        continue;
      }
      if (!item.isFile()) throw new StoreOperationError("Package contains an unsupported entry");
      const data = readFileSync(path);
      total += data.length;
      if (files.length >= MAX_PACKAGE_FILES || total > MAX_PACKAGE_BYTES) {
        throw new StoreOperationError("Package is too large");
      }
      files.push({ name: relative(directory, path).split(sep).join("/"), data });
    }
  };
  visit(directory);
  return files;
}

/**
 * Prepare the store archive. A Chrome Web Store item has its own ID, so the
 * development `key` that pins the unpacked ID is removed from the manifest.
 */
export function storePackage(files, store) {
  const manifestFile = files.find((file) => file.name === "manifest.json");
  if (!manifestFile) throw new StoreOperationError("Package has no manifest.json");
  const manifest = JSON.parse(manifestFile.data.toString("utf8"));
  if (manifest.manifest_version !== 3 || typeof manifest.version !== "string") {
    throw new StoreOperationError("Package is not a Manifest V3 extension");
  }
  if (store === "firefox" && typeof manifest.browser_specific_settings?.gecko?.id !== "string") {
    throw new StoreOperationError("Firefox package has no add-on ID");
  }
  if (
    store === "firefox" &&
    !Array.isArray(manifest.browser_specific_settings.gecko.data_collection_permissions?.required)
  ) {
    throw new StoreOperationError("Firefox package must declare data_collection_permissions");
  }
  if (store === "chrome") delete manifest.key;
  const prepared = files.map((file) =>
    file.name === "manifest.json"
      ? { name: file.name, data: Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8") }
      : file,
  );
  return { manifest, archive: createZip(prepared) };
}

function base64Url(value) {
  return Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString(
    "base64url",
  );
}

/** Short-lived AMO API token: HS256, at most five minutes per AMO's rules. */
export function amoJwt(issuer, secret, now = Math.floor(Date.now() / 1000)) {
  if (!issuer || !secret)
    throw new StoreOperationError("AMO_JWT_ISSUER and AMO_JWT_SECRET are required");
  const unsigned = `${base64Url({ alg: "HS256", typ: "JWT" })}.${base64Url({
    iss: issuer,
    jti: randomUUID(),
    iat: now,
    exp: now + 60,
  })}`;
  return `${unsigned}.${createHmac("sha256", secret).update(unsigned).digest("base64url")}`;
}

/** Signed assertion for the OAuth 2.0 JWT bearer grant of a Google service account. */
export function googleServiceAccountAssertion(keyJson, now = Math.floor(Date.now() / 1000)) {
  let key;
  try {
    key = JSON.parse(keyJson);
  } catch {
    throw new StoreOperationError("CWS_SERVICE_ACCOUNT_KEY is not valid JSON");
  }
  if (
    key?.type !== "service_account" ||
    typeof key.client_email !== "string" ||
    typeof key.private_key !== "string"
  ) {
    throw new StoreOperationError("CWS_SERVICE_ACCOUNT_KEY is not a service account key");
  }
  const unsigned = `${base64Url({ alg: "RS256", typ: "JWT" })}.${base64Url({
    iss: key.client_email,
    scope: CHROME_SCOPE,
    aud: GOOGLE_TOKEN_URL,
    iat: now,
    exp: now + 600,
  })}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(key.private_key, "base64url");
  return `${unsigned}.${signature}`;
}

/** API response bodies can contain echoed secrets or CI workflow commands. */
export class StoreOperationError extends Error {}
export class StoreHttpError extends StoreOperationError {}

/**
 * Google APIs describe a failure with an upper-case status (FAILED_PRECONDITION)
 * and an ErrorInfo reason. Both are fixed enums, so they are safe to log; the
 * rest of the body is never printed.
 */
async function googleErrorCodes(response) {
  try {
    const body = await response.json();
    const codes = [
      body?.error?.status,
      ...(Array.isArray(body?.error?.details) ? body.error.details.map((d) => d?.reason) : []),
    ].filter((code) => typeof code === "string" && /^[A-Z][A-Z0-9_]{2,60}$/u.test(code));
    return [...new Set(codes)].join(", ");
  } catch {
    return "";
  }
}

export async function requireOk(response, action) {
  if (response.ok) return response;
  const codes = typeof response.json === "function" ? await googleErrorCodes(response) : "";
  throw new StoreHttpError(
    `${action} failed with HTTP ${response.status}${codes ? ` (${codes})` : ""}`,
  );
}

export async function chromeAccessToken(env, fetchImpl = fetch) {
  if (env.CWS_ACCESS_TOKEN) return env.CWS_ACCESS_TOKEN;
  if (!env.CWS_SERVICE_ACCOUNT_KEY) {
    throw new StoreOperationError("Set CWS_ACCESS_TOKEN (keyless) or CWS_SERVICE_ACCOUNT_KEY");
  }
  const response = await requireOk(
    await fetchImpl(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: googleServiceAccountAssertion(env.CWS_SERVICE_ACCOUNT_KEY),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    }),
    "Google token exchange",
  );
  const body = await response.json();
  if (typeof body.access_token !== "string")
    throw new StoreOperationError("Google returned no access token");
  return body.access_token;
}

export function chromeItemPath(env) {
  const publisher = env.CWS_PUBLISHER_ID;
  const item = env.CWS_ITEM_ID;
  if (!publisher || !/^[A-Za-z0-9_-]{1,128}$/u.test(publisher)) {
    throw new StoreOperationError("CWS_PUBLISHER_ID is missing or invalid");
  }
  if (!item || !/^[a-p]{32}$/u.test(item))
    throw new StoreOperationError("CWS_ITEM_ID is missing or invalid");
  return `publishers/${publisher}/items/${item}`;
}

export function amoAddonId(env, manifest) {
  const id = env.AMO_ADDON_ID || manifest?.browser_specific_settings?.gecko?.id;
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    id.length > 255 ||
    id === "." ||
    id === ".." ||
    /[\s/?#]/u.test(id)
  ) {
    throw new StoreOperationError("AMO_ADDON_ID is missing or invalid");
  }
  return id;
}
