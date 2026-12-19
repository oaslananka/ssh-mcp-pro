/** Release-bound AMO metadata and source archive handling. */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { AMO_API, StoreOperationError, amoJwt, requireOk } from "./browser-store.mjs";

const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const ENGLISH = "en-US";

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function readSourceArchive() {
  // Inspect and read the same open descriptor. Never re-open a checked path.
  const fd = openSync(
    "artifacts/browser-extension/ssh-mcp-pro-browser-source.tar.gz",
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > MAX_SOURCE_BYTES || file.size < 10)
      throw new StoreOperationError("Firefox release source archive is invalid");
    const buffer = Buffer.alloc(file.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== file.size)
      throw new StoreOperationError("Firefox source archive changed during read");
    return buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

export function isLowerHex(value, length) {
  if (typeof value !== "string" || value.length !== length) return false;
  for (const char of value) {
    if (!"0123456789abcdef".includes(char)) return false;
  }
  return true;
}

export function stableVersionParts(value) {
  if (typeof value !== "string" || value.length > 32) return null;
  const parts = value.split(".");
  if (parts.length !== 3 || parts.some((part) => !/^[0-9]{1,10}$/u.test(part))) return null;
  return parts.map(BigInt);
}

export function isNewerStableVersion(candidate, previous) {
  const a = stableVersionParts(candidate);
  const b = stableVersionParts(previous);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export function prepareAmoReleaseEvidence(metadata, manifest, archive, env, io) {
  const sourceSha = env.EXPECTED_SOURCE_SHA;
  const version = manifest.version;
  if (!isLowerHex(sourceSha, 40) || !stableVersionParts(version))
    throw new StoreOperationError(
      "Firefox submit requires an exact verified release source SHA and version",
    );
  let source;
  try {
    source = (io.readSourceArchive ?? readSourceArchive)();
  } catch {
    throw new StoreOperationError("Firefox release source archive is missing or invalid");
  }
  if (
    !Buffer.isBuffer(source) ||
    source.length < 10 ||
    source.length > MAX_SOURCE_BYTES ||
    source[0] !== 0x1f ||
    source[1] !== 0x8b
  )
    throw new StoreOperationError("Firefox release source archive must be a bounded gzip archive");
  const notes = {
    ...metadata,
    release_notes: {
      [ENGLISH]:
        metadata.release_notes[ENGLISH] +
        " Version " +
        version +
        ": https://github.com/oaslananka/ssh-mcp-pro/releases/tag/ssh-mcp-pro-v" +
        version,
    },
    approval_notes:
      metadata.approval_notes +
      "\n\nVersion: " +
      version +
      "\nExact source: https://github.com/oaslananka/ssh-mcp-pro/tree/" +
      sourceSha +
      "\nFirefox ZIP SHA-256: " +
      sha256(archive) +
      "\nSource archive SHA-256: " +
      sha256(source) +
      "\nBuild with Node.js 26 and pnpm 11.29.0: pnpm install --frozen-lockfile --ignore-scripts; pnpm run build:browser-extension.",
  };
  return { source, metadata: notes };
}

function auth(env) {
  return { authorization: "JWT " + amoJwt(env.AMO_JWT_ISSUER, env.AMO_JWT_SECRET) };
}

function addonEndpoint(addon) {
  return AMO_API + "/addons/addon/" + encodeURIComponent(addon) + "/";
}

function assertVersion(version, expected) {
  if (
    version?.version !== expected ||
    version.channel !== "listed" ||
    version.is_disabled === true ||
    !["public", "unreviewed"].includes(version.file?.status)
  )
    throw new StoreOperationError(
      "AMO release evidence target is not the expected active listed version",
    );
}

export async function ensureAmoVersionSource(addon, version, evidence, env, io) {
  const url = addonEndpoint(addon) + "versions/" + encodeURIComponent(version) + "/";
  const get = async () =>
    (
      await requireOk(
        await io.fetch(url + "?show_source=true", {
          headers: auth(env),
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        }),
        "AMO version source lookup",
      )
    ).json();
  const current = await get();
  assertVersion(current, version);
  // Never replace a historical or unrelated reviewer archive. Notes bind the
  // exact uploaded extension and source bytes to this release before attachment.
  if (current.approval_notes?.replaceAll("\r\n", "\n") !== evidence.metadata.approval_notes)
    throw new StoreOperationError(
      "AMO version reviewer evidence differs; inspect the existing version before changing its source",
    );
  if (current.source) {
    io.log("AMO version source already attached; preserving existing archive");
    return;
  }
  if (current.is_source_editable !== true)
    throw new StoreOperationError("AMO version source is not editable");
  const body = new FormData();
  body.append(
    "source",
    new Blob([evidence.source], { type: "application/gzip" }),
    "ssh-mcp-pro-source.tar.gz",
  );
  await requireOk(
    await io.fetch(url, {
      method: "PATCH",
      headers: auth(env),
      body,
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    }),
    "AMO source archive attachment",
  );
  const verified = await get();
  assertVersion(verified, version);
  if (
    !verified.source ||
    verified.approval_notes?.replaceAll("\r\n", "\n") !== evidence.metadata.approval_notes
  )
    throw new StoreOperationError("AMO source archive was not attached to the expected release");
  io.log("AMO release source archive attached and verified");
}

function englishField(value) {
  return value?.url?.[ENGLISH] ?? value?.[ENGLISH];
}

/** Sync only version-neutral listing fields, preserving other languages,
 * categories, reviews and existing previews. Never let an older tag update a
 * listing that already has a newer version. */
export async function ensureAmoListingMetadata(addon, manifest, metadata, env, io) {
  const url = addonEndpoint(addon);
  const get = async () =>
    (
      await requireOk(
        await io.fetch(url + "?show_source=true", {
          headers: auth(env),
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        }),
        "AMO listing metadata lookup",
      )
    ).json();
  const current = await get();
  if (current.guid !== manifest.browser_specific_settings.gecko.id || current.is_disabled === true)
    throw new StoreOperationError("AMO metadata target changed");
  if (current.latest_listed_version?.version !== manifest.version)
    throw new StoreOperationError(
      "AMO listing metadata can only be synchronized by its latest listed release",
    );
  const changes = {};
  const keys = ["name", "summary", "description", "homepage", "developer_comments"];
  for (const key of keys) {
    if (englishField(current[key]) !== metadata[key][ENGLISH]) {
      const translations = current[key]?.url ?? current[key];
      changes[key] = {
        ...(translations && typeof translations === "object" ? translations : {}),
        [ENGLISH]: metadata[key][ENGLISH],
      };
    }
  }
  if (Object.keys(changes).length === 0) return current;
  await requireOk(
    await io.fetch(url, {
      method: "PATCH",
      headers: { ...auth(env), "content-type": "application/json" },
      body: JSON.stringify(changes),
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    }),
    "AMO listing metadata update",
  );
  const verified = await get();
  if (
    verified.guid !== current.guid ||
    verified.latest_listed_version?.version !== manifest.version ||
    keys.some((key) => englishField(verified[key]) !== metadata[key][ENGLISH])
  )
    throw new StoreOperationError("AMO listing metadata verification failed");
  io.log("AMO listing metadata synchronized and verified");
  return verified;
}
