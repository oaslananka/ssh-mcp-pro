import { createHmac, generateKeyPairSync, createVerify, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, test } from "vitest";
import {
  amoAddonId,
  amoJwt,
  chromeAccessToken,
  chromeItemPath,
  createZip,
  googleServiceAccountAssertion,
  readPackageDirectory,
  requireOk,
  storePackage,
} from "../../scripts/lib/browser-store.mjs";
import { releaseInputsChanged } from "../../scripts/lib/browser-store-baseline.mjs";
import {
  main,
  parseArguments,
  validateAmoStoreMetadata,
} from "../../scripts/publish-browser-extension.mjs";

const ITEM = "abcdefghijklmnopabcdefghijklmnop";
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function decodeJwtPart(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
}

/** Minimal reader for the archives createZip writes (no data descriptors, no ZIP64). */
function readZip(archive: Buffer): Map<string, string> {
  const files = new Map<string, string>();
  let offset = 0;
  while (archive.readUInt32LE(offset) === 0x04034b50) {
    const compressedSize = archive.readUInt32LE(offset + 18);
    const nameLength = archive.readUInt16LE(offset + 26);
    const name = archive.subarray(offset + 30, offset + 30 + nameLength).toString("utf8");
    const start = offset + 30 + nameLength;
    files.set(name, inflateRawSync(archive.subarray(start, start + compressedSize)).toString());
    offset = start + compressedSize;
  }
  return files;
}

function packageDir(manifest: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-pro-store-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(dir, "status.html"), "<!doctype html>");
  mkdirSync(join(dir, "nested"));
  writeFileSync(join(dir, "nested", "a.js"), "export {};");
  return dir;
}

const chromeManifest = { manifest_version: 3, name: "Test", version: "1.2.3", key: "PUBLICKEY" };
const firefoxManifest = {
  manifest_version: 3,
  name: "Test",
  version: "1.2.3",
  browser_specific_settings: {
    gecko: {
      id: "browser-control@ssh-mcp-pro",
      data_collection_permissions: { required: ["none"] },
    },
  },
};

type Call = { url: string; init?: RequestInit };

function fakeFetch(responses: Array<{ status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error(`Unexpected request to ${url}`);
    const body = typeof next.body === "function" ? next.body(calls) : next.body;
    return new Response(JSON.stringify(body), { status: next.status ?? 200 });
  };
  return { fetch, calls };
}

function io(fetch: (url: string, init?: RequestInit) => Promise<Response>) {
  const lines: string[] = [];
  return {
    lines,
    io: {
      fetch,
      log: (line: string) => lines.push(line),
      wait: async () => {},
      readSourceArchive: () => gzipSync(Buffer.from("fixture source")),
      readPreview: (fingerprint: string) => ({
        png: readFileSync("apps/browser-extension/store-previews/firefox-popup.png"),
        metadata: {
          ...JSON.parse(
            readFileSync("apps/browser-extension/store-previews/firefox-preview.json", "utf8"),
          ),
          package_fingerprint: fingerprint,
        },
      }),
    },
  };
}

const amoVersionPath =
  "https://addons.mozilla.org/api/v5/addons/addon/browser-control%40ssh-mcp-pro/versions/1.2.3/";
const amoListingPath =
  "https://addons.mozilla.org/api/v5/addons/addon/browser-control%40ssh-mcp-pro/";

function versionEvidenceResponses() {
  const evidence = (source: string | null) => (calls: Call[]) => {
    const submitted = calls.find(
      (call) =>
        call.init?.method === "POST" &&
        (call.url.endsWith("/versions/") || call.url.endsWith("/addons/addon/")),
    );
    const body = JSON.parse(String(submitted?.init?.body));
    return {
      version: "1.2.3",
      channel: "listed",
      is_disabled: false,
      is_source_editable: true,
      file: { status: "unreviewed" },
      source,
      approval_notes: body.version?.approval_notes ?? body.approval_notes,
    };
  };
  return [
    { body: evidence(null) },
    { body: {} },
    { body: evidence("https://addons.mozilla.org/source/archive.tar.gz") },
  ];
}

function currentListing() {
  return {
    ...JSON.parse(readFileSync("apps/browser-extension/store-metadata.json", "utf8")),
    guid: "browser-control@ssh-mcp-pro",
    latest_listed_version: { version: "1.2.3" },
  };
}

describe("browser store packaging", () => {
  test("creates a deterministic archive with sorted entries", () => {
    const first = createZip([
      { name: "b.txt", data: Buffer.from("two") },
      { name: "a.txt", data: Buffer.from("one") },
    ]);
    const second = createZip([
      { name: "a.txt", data: Buffer.from("one") },
      { name: "b.txt", data: Buffer.from("two") },
    ]);
    expect(first.equals(second)).toBe(true);
    expect([...readZip(first).entries()]).toEqual([
      ["a.txt", "one"],
      ["b.txt", "two"],
    ]);
  });

  test.each(["../x", "/abs", "a\\b", "a//b", "./a", ""])("rejects unsafe entry %j", (name) => {
    expect(() => createZip([{ name, data: Buffer.from("") }])).toThrow("Unsafe package entry name");
  });

  test("removes the development key from Chrome packages only", () => {
    const files = readPackageDirectory(packageDir(chromeManifest));
    expect(files.map((file) => file.name).sort()).toEqual([
      "manifest.json",
      "nested/a.js",
      "status.html",
    ]);
    const chrome = storePackage(files, "chrome");
    expect(chrome.manifest.key).toBeUndefined();
    expect(JSON.parse(readZip(chrome.archive).get("manifest.json") ?? "{}").key).toBeUndefined();
    expect(storePackage(files, "firefox-ignored" as "chrome").manifest.key).toBe("PUBLICKEY");
  });

  test("requires a Firefox add-on ID and data collection declaration", () => {
    const missingId = readPackageDirectory(packageDir(chromeManifest));
    expect(() => storePackage(missingId, "firefox")).toThrow("no add-on ID");
    const noConsent = readPackageDirectory(
      packageDir({
        ...firefoxManifest,
        browser_specific_settings: { gecko: { id: "x@y" } },
      }),
    );
    expect(() => storePackage(noConsent, "firefox")).toThrow("data_collection_permissions");
    expect(() => storePackage([], "chrome")).toThrow("no manifest.json");
    const v2 = readPackageDirectory(packageDir({ ...chromeManifest, manifest_version: 2 }));
    expect(() => storePackage(v2, "chrome")).toThrow("Manifest V3");
  });

  test("refuses a package path that is not a directory", () => {
    const dir = packageDir(chromeManifest);
    expect(() => readPackageDirectory(join(dir, "status.html"))).toThrow("not a directory");
  });
});

describe("browser store credentials", () => {
  test("signs a short-lived AMO token with HS256", () => {
    const testSecret = randomBytes(32).toString("hex");
    const token = amoJwt("user:1:2", testSecret, 1_000);
    const [header, payload, signature] = token.split(".");
    expect(decodeJwtPart(header)).toEqual({ alg: "HS256", typ: "JWT" });
    const claims = decodeJwtPart(payload);
    expect(claims).toMatchObject({ iss: "user:1:2", iat: 1_000, exp: 1_060 });
    expect(typeof claims.jti).toBe("string");
    expect(signature).toBe(
      createHmac("sha256", testSecret).update(`${header}.${payload}`).digest("base64url"),
    );
    expect(() => amoJwt("", "secret")).toThrow("AMO_JWT_ISSUER");
  });

  test("signs a Google service account assertion for the store scope", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const key = JSON.stringify({
      type: "service_account",
      client_email: "publisher@example.iam.gserviceaccount.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    });
    const [header, payload, signature] = googleServiceAccountAssertion(key, 50).split(".");
    expect(decodeJwtPart(payload)).toEqual({
      iss: "publisher@example.iam.gserviceaccount.com",
      scope: "https://www.googleapis.com/auth/chromewebstore",
      aud: "https://oauth2.googleapis.com/token",
      iat: 50,
      exp: 650,
    });
    const verifier = createVerify("RSA-SHA256").update(`${header}.${payload}`);
    expect(verifier.verify(publicKey, signature, "base64url")).toBe(true);
    expect(() => googleServiceAccountAssertion("{")).toThrow("not valid JSON");
    expect(() => googleServiceAccountAssertion('{"type":"user"}')).toThrow("not a service account");
  });

  test("prefers a keyless access token and exchanges a key otherwise", async () => {
    await expect(chromeAccessToken({ CWS_ACCESS_TOKEN: "fixture-keyless-access" })).resolves.toBe(
      "fixture-keyless-access",
    );
    await expect(chromeAccessToken({})).rejects.toThrow("CWS_SERVICE_ACCOUNT_KEY");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const key = JSON.stringify({
      type: "service_account",
      client_email: "a@b.iam.gserviceaccount.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    });
    const { fetch, calls } = fakeFetch([{ body: { access_token: "fixture-exchanged-access" } }]);
    await expect(chromeAccessToken({ CWS_SERVICE_ACCOUNT_KEY: key }, fetch)).resolves.toBe(
      "fixture-exchanged-access",
    );
    expect(String(calls[0].init?.body)).toContain("grant_type=urn");
    expect(calls[0].init?.redirect).toBe("error");
    const failing = fakeFetch([{ status: 400, body: { error: "invalid_grant" } }]);
    await expect(
      chromeAccessToken({ CWS_SERVICE_ACCOUNT_KEY: key }, failing.fetch),
    ).rejects.toThrow("HTTP 400");
  });

  test("validates store identifiers", () => {
    expect(chromeItemPath({ CWS_PUBLISHER_ID: "pub-1", CWS_ITEM_ID: ITEM })).toBe(
      `publishers/pub-1/items/${ITEM}`,
    );
    expect(() => chromeItemPath({ CWS_PUBLISHER_ID: "a/b", CWS_ITEM_ID: ITEM })).toThrow(
      "CWS_PUBLISHER_ID",
    );
    expect(() => chromeItemPath({ CWS_PUBLISHER_ID: "p", CWS_ITEM_ID: "xyz" })).toThrow(
      "CWS_ITEM_ID",
    );
    expect(amoAddonId({}, firefoxManifest)).toBe("browser-control@ssh-mcp-pro");
    expect(amoAddonId({ AMO_ADDON_ID: "other@x" }, firefoxManifest)).toBe("other@x");
    expect(() => amoAddonId({ AMO_ADDON_ID: "a/b" }, firefoxManifest)).toThrow("AMO_ADDON_ID");
    expect(() => amoAddonId({ AMO_ADDON_ID: ".." }, firefoxManifest)).toThrow("AMO_ADDON_ID");
  });
});

describe("store API failures", () => {
  test("reports only fixed Google error codes, never the response body", async () => {
    const response = new Response(
      JSON.stringify({
        error: {
          status: "FAILED_PRECONDITION",
          message: "secret-looking detail: token=abc123",
          details: [{ reason: "ITEM_PENDING_REVIEW" }, { reason: "not a code" }],
        },
      }),
      { status: 400 },
    );
    const failure = await requireOk(response, "Chrome Web Store publish").catch(
      (error: Error) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      "Chrome Web Store publish failed with HTTP 400 (FAILED_PRECONDITION, ITEM_PENDING_REVIEW)",
    );
    expect((failure as Error).message).not.toContain("abc123");
  });

  test("falls back to the status alone when the body is not JSON", async () => {
    const failure = await requireOk(
      new Response("<html>nope</html>", { status: 502 }),
      "Upload",
    ).catch((error: Error) => error);
    expect((failure as Error).message).toBe("Upload failed with HTTP 502");
  });
});

describe("release-coupled store workflow", () => {
  test("guards check and submit behind protected main/release and browser-stores environment", () => {
    const workflow = readFileSync(".github/workflows/browser-extension-publish.yml", "utf8");
    expect(workflow).toContain("workflow_dispatch:\n");
    expect(workflow).toContain("vars.BROWSER_STORE_FORCE");
    expect(workflow).not.toContain("inputs.");
    expect(workflow).toContain("github.ref_type == 'tag'");
    expect(workflow).not.toContain("release:\n    types: [published]");
    expect(workflow).toContain("environment: browser-stores");
    expect(workflow).toContain("github.ref == 'refs/heads/main'");
    expect(workflow).toContain("needs.package.outputs.is_release == 'true'");
    expect(workflow).toContain("store: [chrome, firefox]");
    expect(workflow.match(/pnpm run build:browser-extension --with-direct/gu)).toHaveLength(2);
    // One kill switch replaces the former per-store gates: auto (default), check or off.
    expect(workflow).toContain("vars.BROWSER_STORE_PUBLISH != 'off'");
    expect(workflow).toContain('if [[ "${PUBLISH_MODE}" == "check" ]]');
    expect(workflow).not.toContain("BROWSER_DIRECT_CHROME_SUBMIT");
    expect(workflow).not.toContain("BROWSER_STORE_AUTO_SUBMIT");
    // Unchanged extensions are not resubmitted for review on every release.
    expect(workflow).not.toContain("needs.package.outputs.extension_changed");
    expect(workflow).toContain('BROWSER_STORE_COMPARE_RELEASE: "true"');
    expect(workflow).toContain("DEFAULT_PUBLISH");
    expect(workflow).toContain("EXPECTED_EXTENSION_VERSION:");
    expect(workflow).toContain('SUBMIT_FLAG="disabled"');
    expect(workflow).toContain("dopplerhq/cli-action@014df23b1329b615816a38eb5f473bb9000700b1");
    expect(workflow).toContain(
      "doppler run --no-fallback --project ssh-mcp-pro --config ci -- node scripts/publish-browser-extension.mjs chrome",
    );
    expect(workflow).toContain(
      "doppler run --no-fallback --project ssh-mcp-pro --config ci -- node scripts/publish-browser-extension.mjs firefox",
    );
    expect(workflow).toContain("secrets.DOPPLER_TOKEN");
    expect(workflow).not.toContain("secrets.CWS_PUBLISHER_ID");
    expect(workflow).not.toContain("secrets.AMO_JWT_SECRET");
    expect(workflow).toContain("Verify public setup guide before store submission");
    expect(workflow).toContain("ssh-mcp-pro.oaslananka.dev/browser-setup");
  });
});

describe("publish-browser-extension command", () => {
  const chromeEnv = { CWS_ACCESS_TOKEN: "t", CWS_PUBLISHER_ID: "pub", CWS_ITEM_ID: ITEM };
  const amoEnv = {
    AMO_JWT_ISSUER: "user:1:2",
    AMO_JWT_SECRET: "s",
    EXPECTED_SOURCE_SHA: "a".repeat(40),
  };

  test("parses only the supported arguments", () => {
    expect(parseArguments(["chrome", "check"]).directory).toMatch(/browser-extension/u);
    expect(() => parseArguments(["edge", "check"])).toThrow("Usage");
    expect(() => parseArguments(["chrome", "publish"])).toThrow("Usage");
    expect(() => parseArguments(["chrome", "check", "dir", "extra"])).toThrow("Usage");
  });

  test("rejects mismatched EXPECTED_EXTENSION_VERSION before calling store APIs", async () => {
    const { fetch, calls } = fakeFetch([]);
    await expect(
      main(
        ["chrome", "check", packageDir(chromeManifest)],
        { ...chromeEnv, EXPECTED_EXTENSION_VERSION: "9.9.9" },
        io(fetch).io,
      ),
    ).rejects.toThrow("does not match expected version");
    expect(calls).toHaveLength(0);
  });

  test("skips duplicate Chrome submission when version is already published", async () => {
    const { fetch, calls } = fakeFetch([
      {
        body: {
          publishedItemRevisionStatus: {
            distributionChannels: [{ crxVersion: "1.2.3" }],
          },
        },
      },
    ]);
    const run = io(fetch);
    await main(
      ["chrome", "submit", packageDir(chromeManifest)],
      { ...chromeEnv, BROWSER_STORE_SUBMIT: "enabled" },
      run.io,
    );
    expect(calls).toHaveLength(1);
    expect(run.lines.join("\n")).toContain("skipping duplicate submit");
  });

  test("retries transient HTTP 503 responses with bounded retry", async () => {
    const { fetch, calls } = fakeFetch([{ status: 503, body: {} }, { body: {} }]);
    const run = io(fetch);
    await main(["chrome", "check", packageDir(chromeManifest)], chromeEnv, run.io);
    expect(calls).toHaveLength(2);
    expect(run.lines.join("\n")).toContain("reachable");
  });

  test("Chrome check only reads the item status", async () => {
    const { fetch, calls } = fakeFetch([{ body: { itemId: ITEM, lastAsyncUploadState: "NONE" } }]);
    const run = io(fetch);
    await main(["chrome", "check", packageDir(chromeManifest)], chromeEnv, run.io);
    expect(calls.map((call) => call.url)).toEqual([
      `https://chromewebstore.googleapis.com/v2/publishers/pub/items/${ITEM}:fetchStatus`,
    ]);
    expect(run.lines.join("\n")).toContain("item reachable");
    expect(calls.every((call) => call.init?.redirect === "error")).toBe(true);
  });

  test("Chrome submit requires the explicit switch", async () => {
    const { fetch } = fakeFetch([{ body: { itemId: ITEM } }]);
    await expect(
      main(["chrome", "submit", packageDir(chromeManifest)], chromeEnv, io(fetch).io),
    ).rejects.toThrow("BROWSER_STORE_SUBMIT=enabled");
  });

  test("Chrome submit uploads, waits for processing and publishes staged", async () => {
    const { fetch, calls } = fakeFetch([
      { body: { itemId: ITEM } },
      { body: { uploadState: "IN_PROGRESS" } },
      { body: { lastAsyncUploadState: "SUCCEEDED" } },
      { body: { state: "PENDING_REVIEW" } },
    ]);
    const run = io(fetch);
    await main(
      ["chrome", "submit", packageDir(chromeManifest)],
      { ...chromeEnv, BROWSER_STORE_SUBMIT: "enabled" },
      run.io,
    );
    expect(calls[1].url).toBe(
      `https://chromewebstore.googleapis.com/upload/v2/publishers/pub/items/${ITEM}:upload`,
    );
    expect(calls[3].url).toMatch(/:publish$/u);
    expect(JSON.parse(String(calls[3].init?.body))).toEqual({ publishType: "STAGED_PUBLISH" });
    expect(calls.every((call) => call.init?.redirect === "error")).toBe(true);
    expect(run.lines.at(-1)).toBe("Chrome Web Store submission accepted");
  });

  test("Chrome submit stops when the upload fails", async () => {
    const { fetch } = fakeFetch([{ body: {} }, { body: { uploadState: "FAILED" } }]);
    await expect(
      main(
        ["chrome", "submit", packageDir(chromeManifest)],
        { ...chromeEnv, BROWSER_STORE_SUBMIT: "enabled" },
        io(fetch).io,
      ),
    ).rejects.toThrow("state FAILED");
    await expect(
      main(
        ["chrome", "submit", packageDir(chromeManifest)],
        { ...chromeEnv, BROWSER_STORE_SUBMIT: "enabled", CWS_PUBLISH_TYPE: "NOW" },
        io(fakeFetch([{ body: {} }]).fetch).io,
      ),
    ).rejects.toThrow("CWS_PUBLISH_TYPE");
  });

  test("refuses alternate AMO endpoints before sending credentials", async () => {
    const { fetch, calls } = fakeFetch([]);
    await expect(
      main(
        ["firefox", "check", packageDir(firefoxManifest)],
        { ...amoEnv, AMO_BASE_URL: "https://example.invalid/api/v5" },
        io(fetch).io,
      ),
    ).rejects.toThrow("AMO_BASE_URL is not supported");
    expect(calls).toHaveLength(0);
  });

  test("does not expose provider-controlled error bodies", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 401, body: { detail: "fixture-secret\n::error::injected" } },
    ]);
    await expect(
      main(["firefox", "check", packageDir(firefoxManifest)], amoEnv, io(fetch).io),
    ).rejects.toThrow(/^AMO credential check failed with HTTP 401$/u);
    expect(calls[0].init?.redirect).toBe("error");
  });

  test("does not print provider-controlled validation messages", async () => {
    const { fetch, calls } = fakeFetch([
      { body: {} },
      {
        body: {
          uuid: "u-1",
          processed: true,
          valid: true,
          validation: {
            errors: 0,
            warnings: 1,
            messages: [{ type: "warning", message: "fixture-secret\n::error::injected" }],
          },
        },
      },
    ]);
    const run = io(fetch);
    await main(["firefox", "check", packageDir(firefoxManifest)], amoEnv, run.io);
    expect(run.lines.join("\n")).not.toContain("fixture-secret");
    expect(run.lines.join("\n")).toContain("passed with warnings");
    expect(calls.every((call) => call.init?.redirect === "error")).toBe(true);
  });

  test("rejects API upload identifiers that can change the endpoint path", async () => {
    const { fetch, calls } = fakeFetch([{ body: {} }, { body: { uuid: "..", processed: false } }]);
    await expect(
      main(["firefox", "check", packageDir(firefoxManifest)], amoEnv, io(fetch).io),
    ).rejects.toThrow("invalid upload identifier");
    expect(calls).toHaveLength(2);
  });

  test("rejects a poll response belonging to another upload", async () => {
    const { fetch, calls } = fakeFetch([
      { body: {} },
      { status: 404, body: {} },
      { body: { uuid: "first-upload", processed: false } },
      { body: { uuid: "other-upload", processed: true, valid: true } },
    ]);
    await expect(
      main(
        ["firefox", "submit", packageDir(firefoxManifest)],
        { ...amoEnv, BROWSER_STORE_SUBMIT: "enabled" },
        io(fetch).io,
      ),
    ).rejects.toThrow("AMO returned a different upload identifier");
    expect(calls).toHaveLength(4);
  });

  test("refuses an upload already submitted as a version", async () => {
    const { fetch, calls } = fakeFetch([
      { body: {} },
      { status: 404, body: {} },
      { body: { uuid: "u-1", processed: true, valid: true, submitted: true } },
    ]);
    await expect(
      main(
        ["firefox", "submit", packageDir(firefoxManifest)],
        { ...amoEnv, BROWSER_STORE_SUBMIT: "enabled" },
        io(fetch).io,
      ),
    ).rejects.toThrow("AMO upload was already submitted");
    expect(calls).toHaveLength(3);
  });

  test("rejects a nonboolean processed flag rather than accepting validation", async () => {
    const { fetch, calls } = fakeFetch([
      { body: {} },
      { body: { uuid: "u-1", processed: "false", valid: true } },
    ]);
    await expect(
      main(["firefox", "check", packageDir(firefoxManifest)], amoEnv, io(fetch).io),
    ).rejects.toThrow("AMO returned an invalid processing state");
    expect(calls).toHaveLength(2);
  });

  test("Firefox check validates the package without creating a version", async () => {
    const { fetch, calls } = fakeFetch([
      { body: { username: "dev" } },
      { body: { uuid: "u-1", processed: false } },
      {
        body: {
          uuid: "u-1",
          processed: true,
          valid: true,
          validation: { errors: 0, warnings: 1, messages: [{ type: "warning", message: "w" }] },
        },
      },
    ]);
    const run = io(fetch);
    await main(["firefox", "check", packageDir(firefoxManifest)], amoEnv, run.io);
    expect(calls.map((call) => call.url)).toEqual([
      "https://addons.mozilla.org/api/v5/accounts/profile/",
      "https://addons.mozilla.org/api/v5/addons/upload/",
      "https://addons.mozilla.org/api/v5/addons/upload/u-1/",
    ]);
    const authorization = new Headers(calls[0].init?.headers).get("authorization") ?? "";
    expect(authorization.startsWith("JWT ")).toBe(true);
    expect(run.lines.join("\n")).toContain("passed with warnings");
  });

  test("Firefox store metadata matches the package license and declares valid listing categories", () => {
    const packageMetadata = JSON.parse(readFileSync("package.json", "utf8")) as { license: string };
    const storeMetadata = JSON.parse(
      readFileSync("apps/browser-extension/store-metadata.json", "utf8"),
    ) as {
      license: string;
      categories: { firefox: string[] };
    };
    expect(storeMetadata.license).toBe(packageMetadata.license);
    expect(storeMetadata.categories.firefox).toEqual(
      expect.arrayContaining(["web-development", "privacy-security"]),
    );
  });

  test("Firefox metadata accepts explicit English fields and rejects inherited or invalid translations", () => {
    const metadata = JSON.parse(readFileSync("apps/browser-extension/store-metadata.json", "utf8"));
    expect(validateAmoStoreMetadata(metadata)).toEqual(metadata);
    for (const change of [
      { default_locale: "__proto__" },
      { default_locale: "fr" },
      { name: Object.create({ "en-US": "inherited" }) },
      { name: { "en-US": "   " } },
      { name: [] },
      { release_notes: null },
    ]) {
      expect(() => validateAmoStoreMetadata({ ...metadata, ...change })).toThrow(
        "Firefox store metadata is incomplete",
      );
    }
    expect(() => validateAmoStoreMetadata(null)).toThrow("Firefox store metadata is incomplete");
  });

  test("Firefox submit creates the first listed add-on from metadata and attaches the privacy policy", async () => {
    const metadata = JSON.parse(
      readFileSync("apps/browser-extension/store-metadata.json", "utf8"),
    ) as {
      slug: string;
      name: Record<string, string>;
      summary: Record<string, string>;
      categories: Record<string, string[]>;
      license: string;
    };
    const privacyPolicy = readFileSync("docs/security/privacy-policy.md", "utf8").trim();
    const { fetch, calls } = fakeFetch([
      { body: { username: "dev" } },
      { status: 404, body: { detail: "not found" } },
      { body: { uuid: "u-first", processed: true, valid: true, validation: {} } },
      {
        body: {
          guid: "browser-control@ssh-mcp-pro",
          latest_listed_version: {
            version: "1.2.3",
            channel: "listed",
            is_disabled: false,
            file: { status: "unreviewed" },
          },
        },
      },
      ...versionEvidenceResponses(),
      { body: { privacy_policy: null } },
      { body: {} },
    ]);
    const run = io(fetch);
    await main(
      ["firefox", "submit", packageDir(firefoxManifest)],
      { ...amoEnv, BROWSER_STORE_SUBMIT: "enabled" },
      run.io,
    );
    expect(calls.map((call) => call.url)).toEqual([
      "https://addons.mozilla.org/api/v5/accounts/profile/",
      "https://addons.mozilla.org/api/v5/addons/addon/browser-control%40ssh-mcp-pro/",
      "https://addons.mozilla.org/api/v5/addons/upload/",
      "https://addons.mozilla.org/api/v5/addons/addon/",
      amoVersionPath + "?show_source=true",
      amoVersionPath,
      amoVersionPath + "?show_source=true",
      "https://addons.mozilla.org/api/v5/addons/addon/browser-control%40ssh-mcp-pro/eula_policy/?show_source=true",
      "https://addons.mozilla.org/api/v5/addons/addon/browser-control%40ssh-mcp-pro/eula_policy/",
    ]);
    expect(JSON.parse(String(calls[3].init?.body))).toMatchObject({
      slug: metadata.slug,
      name: metadata.name,
      summary: metadata.summary,
      categories: metadata.categories,
      version: {
        upload: "u-first",
        license: metadata.license,
        release_notes: {
          "en-US": expect.stringContaining("ssh-mcp-pro-v1.2.3"),
        },
        approval_notes: expect.stringContaining("disposable browser profile"),
      },
    });
    expect(JSON.parse(String(calls[8].init?.body))).toEqual({
      privacy_policy: { "en-US": privacyPolicy },
    });
    expect(run.lines.at(-1)).toBe("AMO first listing created and submitted for review");
  });

  test("Firefox first listing refuses an AMO ID that differs from the manifest GUID", async () => {
    const { fetch, calls } = fakeFetch([
      { body: { username: "dev" } },
      { status: 404, body: { detail: "not found" } },
    ]);
    await expect(
      main(
        ["firefox", "submit", packageDir(firefoxManifest)],
        {
          ...amoEnv,
          AMO_ADDON_ID: "another-addon",
          BROWSER_STORE_SUBMIT: "enabled",
        },
        io(fetch).io,
      ),
    ).rejects.toThrow("AMO first listing must use the Firefox manifest add-on ID");
    expect(calls).toHaveLength(2);
  });

  test("Firefox submit refuses an existing AMO listing with a different manifest GUID", async () => {
    const { fetch, calls } = fakeFetch([
      { body: { username: "dev" } },
      { body: { guid: "another-addon" } },
    ]);
    await expect(
      main(
        ["firefox", "submit", packageDir(firefoxManifest)],
        { ...amoEnv, BROWSER_STORE_SUBMIT: "enabled" },
        io(fetch).io,
      ),
    ).rejects.toThrow("AMO add-on ID does not match the Firefox manifest");
    expect(calls).toHaveLength(2);
  });

  test("Firefox submit creates a listed version for an existing add-on", async () => {
    const privacyPolicy = readFileSync("docs/security/privacy-policy.md", "utf8").trim();
    const { fetch, calls } = fakeFetch([
      { body: { username: "dev" } },
      {
        body: {
          guid: "browser-control@ssh-mcp-pro",
          latest_listed_version: { version: "1.2.2", file: { status: "public" } },
        },
      },
      { body: { results: [{ version: "1.2.2" }], next: null } },
      { body: { privacy_policy: { "en-US": privacyPolicy } } },
      { body: { uuid: "u-2", processed: true, valid: true, validation: {} } },
      {
        body: {
          version: "1.2.3",
          channel: "listed",
          is_disabled: false,
          file: { status: "unreviewed" },
        },
      },
      ...versionEvidenceResponses(),
      { body: currentListing() },
    ]);
    await main(
      ["firefox", "submit", packageDir(firefoxManifest)],
      { ...amoEnv, BROWSER_STORE_SUBMIT: "enabled" },
      io(fetch).io,
    );
    expect(calls.map((call) => call.url)).toEqual([
      "https://addons.mozilla.org/api/v5/accounts/profile/",
      "https://addons.mozilla.org/api/v5/addons/addon/browser-control%40ssh-mcp-pro/",
      "https://addons.mozilla.org/api/v5/addons/addon/browser-control%40ssh-mcp-pro/versions/?filter=all_with_unlisted&page_size=100&page=1",
      "https://addons.mozilla.org/api/v5/addons/addon/browser-control%40ssh-mcp-pro/eula_policy/?show_source=true",
      "https://addons.mozilla.org/api/v5/addons/upload/",
      "https://addons.mozilla.org/api/v5/addons/addon/browser-control%40ssh-mcp-pro/versions/",
      amoVersionPath + "?show_source=true",
      amoVersionPath,
      amoVersionPath + "?show_source=true",
      amoListingPath + "?show_source=true",
    ]);
    expect(JSON.parse(String(calls[5].init?.body))).toEqual({
      upload: "u-2",
      license: "AGPL-3.0-only",
      release_notes: {
        "en-US": expect.stringContaining("ssh-mcp-pro-v1.2.3"),
      },
      approval_notes: expect.stringContaining("disposable browser profile"),
    });
  });

  test("Firefox submit skips a version already submitted to AMO", async () => {
    const { fetch, calls } = fakeFetch([
      { body: { username: "dev" } },
      {
        body: { guid: "browser-control@ssh-mcp-pro", latest_listed_version: { version: "1.2.4" } },
      },
      {
        body: {
          results: [
            { version: "1.2.3", channel: "listed", is_disabled: false, file: { status: "public" } },
          ],
          next: null,
        },
      },
    ]);
    const run = io(fetch);
    await main(
      ["firefox", "submit", packageDir(firefoxManifest)],
      { ...amoEnv, BROWSER_STORE_SUBMIT: "enabled" },
      run.io,
    );
    expect(calls).toHaveLength(3);
    expect(run.lines.at(-1)).toBe(
      "AMO historical listed version exists; preserving newer listing metadata",
    );
  });

  test.each([
    { channel: "listed", is_disabled: true, file: { status: "public" } },
    { channel: "listed", is_disabled: false, file: { status: "disabled" } },
    { channel: "unlisted", is_disabled: false, file: { status: "public" } },
    { channel: "listed", is_disabled: false, file: {} },
  ])(
    "Firefox refuses to treat unusable existing versions as successful duplicates (%j)",
    async (version) => {
      const { fetch, calls } = fakeFetch([
        { body: { username: "dev" } },
        { body: { guid: "browser-control@ssh-mcp-pro" } },
        { body: { results: [{ version: "1.2.3", ...version }], next: null } },
      ]);
      await expect(
        main(
          ["firefox", "submit", packageDir(firefoxManifest)],
          { ...amoEnv, BROWSER_STORE_SUBMIT: "enabled" },
          io(fetch).io,
        ),
      ).rejects.toThrow("AMO version exists but is not an active listed submission");
      expect(calls).toHaveLength(3);
      expect(calls.every((call) => call.init?.method === undefined)).toBe(true);
    },
  );

  test("Firefox scans later pages without following provider-supplied next URLs", async () => {
    const { fetch, calls } = fakeFetch([
      { body: {} },
      {
        body: { guid: "browser-control@ssh-mcp-pro", latest_listed_version: { version: "1.2.4" } },
      },
      { body: { results: [{ version: "1.2.2" }], next: "https://untrusted.example/redirect" } },
      {
        body: {
          results: [{ version: "1.2.3", channel: "listed", file: { status: "unreviewed" } }],
          next: null,
        },
      },
    ]);
    const run = io(fetch);
    await main(
      ["firefox", "submit", packageDir(firefoxManifest)],
      { ...amoEnv, BROWSER_STORE_SUBMIT: "enabled" },
      run.io,
    );
    expect(calls).toHaveLength(4);
    expect(calls[3].url).toBe(
      "https://addons.mozilla.org/api/v5/addons/addon/browser-control%40ssh-mcp-pro/versions/?filter=all_with_unlisted&page_size=100&page=2",
    );
    expect(calls.every((call) => new URL(call.url).hostname === "addons.mozilla.org")).toBe(true);
    expect(run.lines.at(-1)).toContain("preserving newer listing metadata");
  });

  test("Firefox fails closed if the version listing is incomplete after the page limit", async () => {
    const { fetch, calls } = fakeFetch([
      { body: {} },
      { body: { guid: "browser-control@ssh-mcp-pro" } },
      ...Array.from({ length: 20 }, () => ({ body: { results: [], next: "more" } })),
    ]);
    await expect(
      main(
        ["firefox", "submit", packageDir(firefoxManifest)],
        { ...amoEnv, BROWSER_STORE_SUBMIT: "enabled" },
        io(fetch).io,
      ),
    ).rejects.toThrow("AMO version lookup exceeded its safe page limit");
    expect(calls).toHaveLength(22);
    expect(calls.every((call) => call.init?.method === undefined)).toBe(true);
  });

  test("Firefox refuses a disabled listing before any upload or privacy update", async () => {
    const { fetch, calls } = fakeFetch([
      { body: {} },
      { body: { guid: "browser-control@ssh-mcp-pro", is_disabled: true } },
    ]);
    await expect(
      main(
        ["firefox", "submit", packageDir(firefoxManifest)],
        { ...amoEnv, BROWSER_STORE_SUBMIT: "enabled" },
        io(fetch).io,
      ),
    ).rejects.toThrow("AMO add-on is disabled");
    expect(calls).toHaveLength(2);
  });

  test("Firefox submit updates the AMO privacy policy before submitting a new version", async () => {
    const privacyPolicy = readFileSync("docs/security/privacy-policy.md", "utf8").trim();
    const { fetch, calls } = fakeFetch([
      { body: { username: "dev" } },
      {
        body: {
          guid: "browser-control@ssh-mcp-pro",
          latest_listed_version: { version: "1.2.2", file: { status: "public" } },
        },
      },
      { body: { results: [{ version: "1.2.2" }], next: null } },
      { body: { privacy_policy: { "en-US": "Older policy" } } },
      { body: {} },
      { body: { uuid: "u-3", processed: true, valid: true, validation: {} } },
      {
        body: {
          version: "1.2.3",
          channel: "listed",
          is_disabled: false,
          file: { status: "unreviewed" },
        },
      },
      ...versionEvidenceResponses(),
      { body: currentListing() },
    ]);
    await main(
      ["firefox", "submit", packageDir(firefoxManifest)],
      { ...amoEnv, BROWSER_STORE_SUBMIT: "enabled" },
      io(fetch).io,
    );
    expect(calls[4].url).toContain("/eula_policy/");
    expect(calls[4].init?.method).toBe("PATCH");
    expect(JSON.parse(String(calls[4].init?.body))).toEqual({
      privacy_policy: { "en-US": privacyPolicy },
    });
    expect(calls[6].url).toContain("/versions/");
  });

  test("Firefox stops on invalid packages and rejected credentials", async () => {
    const invalid = fakeFetch([
      { body: {} },
      { body: { uuid: "u", processed: true, valid: false, validation: { errors: 2 } } },
    ]);
    await expect(
      main(["firefox", "check", packageDir(firefoxManifest)], amoEnv, io(invalid.fetch).io),
    ).rejects.toThrow("AMO rejected the package");
    const denied = fakeFetch([{ status: 401, body: { detail: "bad" } }]);
    await expect(
      main(["firefox", "check", packageDir(firefoxManifest)], amoEnv, io(denied.fetch).io),
    ).rejects.toThrow("AMO credential check failed with HTTP 401");
  });
});

describe("store-specific release reconciliation", () => {
  const env = { BROWSER_STORE_COMPARE_RELEASE: "true", BROWSER_STORE_SUBMIT: "enabled" };
  const chrome = { ...env, CWS_ACCESS_TOKEN: "t", CWS_PUBLISHER_ID: "pub", CWS_ITEM_ID: ITEM };
  const amo = { ...env, AMO_JWT_ISSUER: "user:1:2", AMO_JWT_SECRET: "s" };
  const channels = (crxVersion: string) => [{ crxVersion, deployPercentage: 100 }];
  const chromePublished = { state: "PUBLISHED", distributionChannels: channels("1.2.0") };
  const amoListing = (status: string) => ({
    guid: firefoxManifest.browser_specific_settings.gecko.id,
    current_version: { version: "1.1.0", file: { status: "public" } },
    latest_listed_version: { version: "1.2.0", file: { status } },
  });

  test("Chrome preserves any active review even when forced", async () => {
    const { fetch, calls } = fakeFetch([
      {
        body: {
          publishedItemRevisionStatus: chromePublished,
          submittedItemRevisionStatus: {
            state: "PENDING_REVIEW",
            distributionChannels: channels("1.2.2"),
          },
        },
      },
    ]);
    const run = io(fetch);
    await main(
      ["chrome", "submit", packageDir(chromeManifest)],
      { ...chrome, BROWSER_STORE_FORCE: "true" },
      run.io,
    );
    expect(calls).toHaveLength(1);
    expect(run.lines.join()).toContain("pending review");
  });

  test("Chrome compares against its approved tag and makes no write when unchanged", async () => {
    const { fetch, calls } = fakeFetch([
      { body: { publishedItemRevisionStatus: chromePublished } },
    ]);
    const baseline: string[] = [];
    await main(["chrome", "submit", packageDir(chromeManifest)], chrome, {
      ...io(fetch).io,
      releaseInputsChanged: (v: string) => {
        baseline.push(v);
        return false;
      },
    });
    expect(baseline).toEqual(["1.2.0"]);
    expect(calls).toHaveLength(1);
  });

  test("Chrome does not re-submit identical source following a rejection", async () => {
    const { fetch, calls } = fakeFetch([
      {
        body: {
          publishedItemRevisionStatus: chromePublished,
          submittedItemRevisionStatus: {
            state: "REJECTED",
            distributionChannels: channels("1.2.2"),
          },
        },
      },
    ]);
    const baseline: string[] = [];
    await main(["chrome", "submit", packageDir(chromeManifest)], chrome, {
      ...io(fetch).io,
      releaseInputsChanged: (v: string) => {
        baseline.push(v);
        return false;
      },
    });
    expect(baseline).toContain("1.2.2");
    expect(calls).toHaveLength(1);
  });

  test("release input lookup only passes refs emitted by Git to the diff command", () => {
    const calls: string[][] = [];
    const git = (_command: string, args: string[]) => {
      calls.push(args);
      return args[0] === "diff"
        ? { status: 1 }
        : { status: 0, stdout: "refs/tags/ssh-mcp-pro-v1.2.1\nrefs/tags/ssh-mcp-pro-v1.2.2\n" };
    };
    expect(releaseInputsChanged("1.2.1", "firefox", git)).toBe(true);
    expect(calls[0]).toEqual([
      "for-each-ref",
      "--merged=HEAD",
      "--format=%(refname)",
      "refs/tags/ssh-mcp-pro-v*",
    ]);
    expect(calls[1]).toContain("refs/tags/ssh-mcp-pro-v1.2.1");
    expect(calls[1]).toContain("apps/browser-extension/store-previews");
    expect(() => releaseInputsChanged("--untrusted", "chrome", git)).toThrow(
      "unsupported release baseline",
    );
    expect(() => releaseInputsChanged("1.2.9", "chrome", git)).toThrow("not a known ancestor");
    expect(calls).toHaveLength(3);
  });

  test("Firefox still requires current preview evidence before writes for a changed release", async () => {
    const { fetch, calls } = fakeFetch([{ body: {} }, { body: amoListing("public") }]);
    const run = io(fetch);
    await expect(
      main(["firefox", "submit", packageDir(firefoxManifest)], amo, {
        ...run.io,
        releaseInputsChanged: () => true,
        readPreview: () => ({ metadata: {}, png: Buffer.alloc(0) }),
      }),
    ).rejects.toThrow("preview does not match");
    expect(calls).toHaveLength(2);
  });

  test("Firefox does not validate an unused preview while another version is awaiting review", async () => {
    const { fetch, calls } = fakeFetch([{ body: {} }, { body: amoListing("unreviewed") }]);
    const run = io(fetch);
    await main(["firefox", "submit", packageDir(firefoxManifest)], amo, {
      ...run.io,
      readPreview: () => {
        throw new Error("must not touch the preview");
      },
    });
    expect(calls).toHaveLength(2);
    expect(run.lines.join()).toContain("pending review");
  });

  test("Firefox compares against its own approved release before requiring proof of a new preview", async () => {
    const { fetch, calls } = fakeFetch([{ body: {} }, { body: amoListing("public") }]);
    const baseline: string[] = [];
    await main(["firefox", "submit", packageDir(firefoxManifest)], amo, {
      ...io(fetch).io,
      readPreview: () => {
        throw new Error("must not touch the preview");
      },
      releaseInputsChanged: (v: string) => {
        baseline.push(v);
        return false;
      },
    });
    expect(baseline).toEqual(["1.1.0"]);
    expect(calls).toHaveLength(2);
  });
});
