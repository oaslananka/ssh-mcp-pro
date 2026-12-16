/** Version-bound, non-destructive synchronization of a real Firefox preview. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { AMO_API, StoreOperationError, amoJwt, requireOk, storePackage } from "./browser-store.mjs";

import { stableVersionParts } from "./browser-store-amo-release.mjs";

function hash(data) {
  return createHash("sha256").update(data).digest("hex");
}

/** Reuse the same screenshot across release-number-only changes, never UI changes. */
export function firefoxPreviewFingerprint(files) {
  const normalized = files.map((file) => {
    if (file.name !== "manifest.json") return file;
    const manifest = JSON.parse(file.data.toString("utf8"));
    return { ...file, data: Buffer.from(JSON.stringify({ ...manifest, version: "0.0.0" })) };
  });
  return hash(storePackage(normalized, "firefox").archive);
}

function loadPreview() {
  return {
    metadata: JSON.parse(
      readFileSync("apps/browser-extension/store-previews/firefox-preview.json", "utf8"),
    ),
    png: readFileSync("apps/browser-extension/store-previews/firefox-popup.png"),
  };
}

export function verifyAmoPreview(fingerprint, io) {
  const { metadata, png } = (io.readPreview ?? loadPreview)(fingerprint);
  if (metadata.package_fingerprint !== fingerprint || !/^[a-f0-9]{64}$/u.test(fingerprint))
    throw new StoreOperationError(
      "Firefox preview does not match this package; recapture the real browser UI",
    );
  if (
    !Buffer.isBuffer(png) ||
    png.length < 24 ||
    png.length > 2 * 1024 * 1024 ||
    png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
    metadata.image_sha256 !== hash(png) ||
    typeof metadata.caption !== "string" ||
    !metadata.caption.trim() ||
    !stableVersionParts(metadata.captured_version) ||
    !/^[a-f0-9]{40}$/u.test(metadata.capture_source_sha) ||
    !/^[a-f0-9]{64}$/u.test(metadata.capture_package_sha256)
  )
    throw new StoreOperationError("Firefox preview capture evidence is invalid");
  return { metadata, png };
}

export async function ensureAmoApprovedPreview(addon, manifest, current, fingerprint, env, io) {
  // Preview changes are public listing changes; never advertise an unreviewed UI
  // as installed. A rerun of the latest approved tag is sufficient to sync.
  if (
    current.current_version?.version !== manifest.version ||
    current.current_version.file?.status !== "public"
  ) {
    io.log("AMO preview deferred until this version is approved");
    return;
  }
  const { metadata, png } = verifyAmoPreview(fingerprint, io);
  if (!Array.isArray(current.previews))
    throw new StoreOperationError("AMO preview inventory is unavailable");
  if (current.previews.some((item) => item.caption?.["en-US"] === metadata.caption)) {
    io.log("AMO matching Firefox preview already exists");
    return;
  }
  // An unlabeled image can be a previous partial upload. Do not blindly duplicate.
  if (current.previews.some((item) => !item.caption?.["en-US"]))
    throw new StoreOperationError("AMO has an unlabeled preview; inspect it before adding another");
  const endpoint = AMO_API + "/addons/addon/" + encodeURIComponent(addon) + "/";
  const auth = () => ({ authorization: "JWT " + amoJwt(env.AMO_JWT_ISSUER, env.AMO_JWT_SECRET) });
  const body = new FormData();
  body.append("image", new Blob([png], { type: "image/png" }), "firefox-popup.png");
  body.append("position", "0");
  const created = await (
    await requireOk(
      await io.fetch(endpoint + "previews/", {
        method: "POST",
        headers: auth(),
        body,
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      }),
      "AMO preview upload",
    )
  ).json();
  if (!Number.isSafeInteger(created?.id) || created.id < 1)
    throw new StoreOperationError("AMO returned an invalid preview ID");
  const previewId = Number(created.id);
  const previewPath = encodeURIComponent(String(previewId));
  await requireOk(
    await io.fetch(endpoint + "previews/" + previewPath + "/", {
      method: "PATCH",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ caption: { "en-US": metadata.caption }, position: 0 }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    }),
    "AMO preview caption",
  );
  const verified = await (
    await requireOk(
      await io.fetch(endpoint + "?show_source=true", {
        headers: auth(),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      }),
      "AMO preview verification",
    )
  ).json();
  if (
    verified.guid !== manifest.browser_specific_settings.gecko.id ||
    verified.current_version?.version !== manifest.version ||
    verified.current_version?.file?.status !== "public" ||
    !verified.previews?.some(
      (item) => item.id === created.id && item.caption?.["en-US"] === metadata.caption,
    )
  )
    throw new StoreOperationError("AMO approved preview was not verified");
  // Preserve other previews. A human may remove obsolete manually managed images.
  io.log("AMO approved release preview synchronized and verified");
}
