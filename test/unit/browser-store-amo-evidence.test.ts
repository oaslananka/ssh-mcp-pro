import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";
import {
  isLowerHex,
  ensureAmoListingMetadata,
  ensureAmoVersionSource,
  prepareAmoReleaseEvidence,
} from "../../scripts/lib/browser-store-amo-release.mjs";
import {
  ensureAmoApprovedPreview,
  firefoxPreviewFingerprint,
  verifyAmoPreview,
} from "../../scripts/lib/browser-store-amo-preview.mjs";

const metadata = JSON.parse(readFileSync("apps/browser-extension/store-metadata.json", "utf8"));
const png = readFileSync("apps/browser-extension/store-previews/firefox-popup.png");
const preview = JSON.parse(
  readFileSync("apps/browser-extension/store-previews/firefox-preview.json", "utf8"),
);
const manifest = {
  manifest_version: 3,
  version: "1.27.1",
  browser_specific_settings: {
    gecko: {
      id: "browser-control@ssh-mcp-pro",
      data_collection_permissions: { required: ["none"] },
    },
  },
};
const env = {
  EXPECTED_SOURCE_SHA: "a".repeat(40),
  AMO_JWT_ISSUER: "test",
  AMO_JWT_SECRET: "not-a-real-secret",
};
const source = gzipSync(Buffer.from("test source"));
const archive = Buffer.from("test package");
const addon = manifest.browser_specific_settings.gecko.id;
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const evidence = prepareAmoReleaseEvidence(metadata, manifest, archive, env, {
  readSourceArchive: () => source,
});
function fake(bodies: unknown[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const io = {
    log: () => {},
    fetch: async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (!bodies.length) throw new Error("Unexpected request");
      return new Response(JSON.stringify(bodies.shift()));
    },
  };
  return { calls, io };
}
function listing(overrides = {}) {
  return {
    ...metadata,
    guid: addon,
    latest_listed_version: { version: manifest.version },
    current_version: { version: manifest.version, file: { status: "public" } },
    previews: [],
    ...overrides,
  };
}
function version(overrides = {}) {
  return {
    version: manifest.version,
    channel: "listed",
    file: { status: "unreviewed" },
    is_source_editable: true,
    approval_notes: evidence.metadata.approval_notes,
    source: null,
    ...overrides,
  };
}

describe("release-bound AMO evidence", () => {
  test("validates only exact lowercase hexadecimal strings", () => {
    expect(isLowerHex("ab".repeat(32), 64)).toBe(true);
    for (const value of [
      null,
      42,
      "A".repeat(64),
      "a".repeat(65),
      "g".repeat(64),
      "a".repeat(63) + "\n",
      "a".repeat(100000),
    ]) {
      expect(isLowerHex(value, 64)).toBe(false);
    }
  });
  test("requires the exact release commit and a bounded source archive", () => {
    expect(evidence.metadata.approval_notes).toContain(env.EXPECTED_SOURCE_SHA);
    expect(evidence.metadata.approval_notes).toContain(hash(archive));
    expect(evidence.metadata.approval_notes).toContain(hash(source));
    expect(evidence.metadata.release_notes["en-US"]).toContain("ssh-mcp-pro-v1.27.1");
    expect(() => prepareAmoReleaseEvidence(metadata, manifest, archive, {}, {})).toThrow(
      "exact verified release",
    );
    expect(() =>
      prepareAmoReleaseEvidence(metadata, manifest, archive, env, {
        readSourceArchive: () => Buffer.from("invalid"),
      }),
    ).toThrow("bounded gzip");
  });
  test("attaches the exact source only to matching evidence and verifies it", async () => {
    const { io, calls } = fake([
      version(),
      {},
      version({ source: "https://example.invalid/source" }),
    ]);
    await ensureAmoVersionSource(addon, manifest.version, evidence, env, io);
    expect(calls).toHaveLength(3);
    expect(calls[1].init?.method).toBe("PATCH");
    const form = calls[1].init?.body as FormData;
    const file = form.get("source") as File;
    expect(Buffer.from(await file.arrayBuffer())).toEqual(source);
    expect(calls.every((c) => new URL(c.url).hostname === "addons.mozilla.org")).toBe(true);
  });
  test("does not overwrite an existing source, even on retry", async () => {
    const { io, calls } = fake([version({ source: "existing" })]);
    await ensureAmoVersionSource(addon, manifest.version, evidence, env, io);
    expect(calls).toHaveLength(1);
  });
  test.each([
    { approval_notes: "unrelated release" },
    { version: "1.27.0" },
    { is_source_editable: false },
    { file: { status: "disabled" } },
  ])("refuses conflicting source evidence without mutation", async (change) => {
    const { io, calls } = fake([version(change)]);
    await expect(
      ensureAmoVersionSource(addon, manifest.version, evidence, env, io),
    ).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.method).toBeUndefined();
  });
  test("updates only changed English listing fields and preserves translations", async () => {
    const current = listing({ summary: { "en-US": "old", tr: "Türkçe" }, homepage: null });
    const { io, calls } = fake([
      current,
      {},
      listing({ summary: { ...metadata.summary, tr: "Türkçe" } }),
    ]);
    await ensureAmoListingMetadata(addon, manifest, metadata, env, io);
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({
      summary: { ...metadata.summary, tr: "Türkçe" },
      homepage: metadata.homepage,
    });
    expect(calls).toHaveLength(3);
  });
  test("renames the current listing in place without changing the slug or translated names", async () => {
    const name = { ...metadata.name, tr: "Türkçe" };
    const { io, calls } = fake([
      listing({ name: { "en-US": "Previous name", tr: "Türkçe" } }),
      {},
      listing({ name }),
    ]);
    await ensureAmoListingMetadata(addon, manifest, metadata, env, io);
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({ name });
    expect(calls[1].init?.method).toBe("PATCH");
  });
  test("refuses a stale release before any listing update", async () => {
    const { io, calls } = fake([listing({ latest_listed_version: { version: "1.28.0" } })]);
    await expect(ensureAmoListingMetadata(addon, manifest, metadata, env, io)).rejects.toThrow(
      "latest listed release",
    );
    expect(calls).toHaveLength(1);
  });
});

describe("actual Firefox preview gate", () => {
  test("normalizes only the version and detects UI drift", () => {
    const files = (version: string, text: string) => [
      { name: "manifest.json", data: Buffer.from(JSON.stringify({ ...manifest, version })) },
      { name: "popup.html", data: Buffer.from(text) },
    ];
    expect(firefoxPreviewFingerprint(files("1.27.0", "UI"))).toBe(
      firefoxPreviewFingerprint(files("1.28.0", "UI")),
    );
    expect(firefoxPreviewFingerprint(files("1.27.0", "UI"))).not.toBe(
      firefoxPreviewFingerprint(files("1.27.0", "changed UI")),
    );
    expect(verifyAmoPreview(preview.package_fingerprint, {}).png).toEqual(png);
    expect(() => verifyAmoPreview("a".repeat(64), {})).toThrow("recapture");
    expect(() =>
      verifyAmoPreview(preview.package_fingerprint, {
        readPreview: () => ({ metadata: preview, png: Buffer.from("bad") }),
      }),
    ).toThrow("invalid");
  });
  test("does not publish screenshots while the version is unreviewed", async () => {
    const { io, calls } = fake([]);
    await ensureAmoApprovedPreview(
      addon,
      manifest,
      listing({ current_version: { version: manifest.version, file: { status: "unreviewed" } } }),
      preview.package_fingerprint,
      env,
      io,
    );
    expect(calls).toHaveLength(0);
  });
  test("uploads and verifies a captioned approved preview without deleting other previews", async () => {
    const old = { id: 2, caption: { "en-US": "Other preview" } };
    const { io, calls } = fake([
      { id: 3 },
      {},
      listing({ previews: [old, { id: 3, caption: { "en-US": preview.caption } }] }),
    ]);
    await ensureAmoApprovedPreview(
      addon,
      manifest,
      listing({ previews: [old] }),
      preview.package_fingerprint,
      env,
      io,
    );
    expect(calls.map((c) => c.init?.method)).toEqual(["POST", "PATCH", undefined]);
    expect((calls[0].init?.body as FormData).get("image")).toBeInstanceOf(Blob);
    expect(JSON.parse(String(calls[1].init?.body)).caption["en-US"]).toBe(preview.caption);
  });
  test("skips already captioned previews and rejects ambiguous partial uploads", async () => {
    const { io, calls } = fake([]);
    await ensureAmoApprovedPreview(
      addon,
      manifest,
      listing({ previews: [{ id: 3, caption: { "en-US": preview.caption } }] }),
      preview.package_fingerprint,
      env,
      io,
    );
    await expect(
      ensureAmoApprovedPreview(
        addon,
        manifest,
        listing({ previews: [{ id: 3, caption: null }] }),
        preview.package_fingerprint,
        env,
        io,
      ),
    ).rejects.toThrow("unlabeled");
    expect(calls).toHaveLength(0);
  });
});
