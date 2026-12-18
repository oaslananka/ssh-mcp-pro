import { describe, expect, test } from "vitest";
import { createReleaseApi, loadReleaseAssets } from "../../scripts/lib/release-api.mjs";
import { bundleChecksumName, bundleNames } from "../../scripts/lib/release-bundles.mjs";
import { mkdtempSync, writeFileSync, rmSync, symlinkSync, unlinkSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

const repo = "oaslananka/ssh-mcp-pro";
const tag = "ssh-mcp-pro-v1.21.0";
const sha = "a".repeat(40);
const root = "https://api.github.com/repos/" + repo;

describe("release REST adapter", () => {
  test("paginates, resolves exact tag refs, and mutates only the selected release ID", async () => {
    const calls: { url: string; options: RequestInit }[] = [];
    const release = { id: 23, tag_name: tag, draft: true, target_commitish: sha };
    const api = createReleaseApi({
      repo,
      token: "fixture-token",
      fetcher: async (url: string, options: RequestInit) => {
        calls.push({ url, options });
        let payload: unknown;
        if (url.endsWith("releases?per_page=100&page=1")) {
          payload = Array.from({ length: 100 }, (_, i) => ({ tag_name: "old-" + i }));
        } else if (url.endsWith("releases?per_page=100&page=2")) {
          payload = [release];
        } else if (url === root + "/git/ref/tags/" + tag) {
          payload = { ref: "refs/tags/" + tag, object: { type: "tag", sha: "c".repeat(40) } };
        } else if (url.endsWith("/commits/" + tag)) {
          payload = { sha };
        } else if (options.method === "POST") {
          payload = { name: "file.tgz" };
        } else if (options.method === "PATCH") {
          payload = { ...release, draft: false };
        } else {
          throw new Error("Unexpected request " + url);
        }
        return Response.json(payload);
      },
    });
    expect(await api.findRelease(tag)).toEqual(release);
    expect(await api.tagCommit(tag)).toBe(sha);
    expect(calls.some((call) => call.url === root + "/git/ref/tags/" + tag)).toBe(true);
    expect(calls.some((call) => call.url === root + "/commits/" + tag)).toBe(true);
    expect(calls.some((call) => call.url.includes("/git/matching-refs/"))).toBe(false);
    expect(calls.some((call) => call.url.includes("/git/tags/"))).toBe(false);
    await api.upload(23, { name: "file.tgz", bytes: Buffer.from("fixture") });
    await api.publish(23);
    const mutations = calls.filter((call) => call.options.method);
    expect(mutations.map((call) => [call.options.method, call.url])).toEqual([
      ["POST", "https://uploads.github.com/repos/" + repo + "/releases/23/assets?name=file.tgz"],
      ["PATCH", root + "/releases/23"],
    ]);
    expect(mutations[0]?.options.body).toEqual(Buffer.from("fixture"));
    expect(mutations[1]?.options.body).toBe(JSON.stringify({ draft: false }));
    expect(calls.every((call) => call.options.redirect === "error")).toBe(true);
  });

  test("rejects unsafe tag names without any outgoing request", async () => {
    for (const invalid of [
      "ssh-mcp-pro-v1.22.0/../releases",
      "ssh-mcp-pro-v1.22.0?evil=true",
      "https://example.invalid",
      "ssh-mcp-pro-v1.22.0%2f",
    ]) {
      const calls = [];
      const api = createReleaseApi({
        repo,
        token: "fixture-token",
        fetcher: async (url: string) => {
          calls.push(url);
          throw new Error("Unexpected network request");
        },
      });
      await expect(api.tagCommit(invalid)).rejects.toThrow("Invalid tag");
      expect(calls).toHaveLength(0);
    }
  });

  test("distinguishes a missing tag from a failed API lookup", async () => {
    const api = createReleaseApi({
      repo,
      token: "fixture-token",
      fetcher: async () => new Response(null, { status: 404 }),
    });
    expect(await api.tagCommit(tag)).toBeNull();
    const denied = createReleaseApi({
      repo,
      token: "fixture-token",
      fetcher: async () => new Response("", { status: 403 }),
    });
    await expect(denied.findRelease(tag)).rejects.toThrow("HTTP 403");
  });

  test("rejects nonstring, oversized and malformed tag object IDs without following them", async () => {
    for (const invalid of [[sha], sha + "\n", "a".repeat(100_000), "g".repeat(40), null]) {
      const api = createReleaseApi({
        repo,
        token: "fixture-token",
        fetcher: async () =>
          Response.json({ ref: "refs/tags/" + tag, object: { type: "commit", sha: invalid } }),
      });
      await expect(api.tagCommit(tag)).rejects.toThrow("Invalid tag object");
    }
  });

  test("rejects missing, wrong and malformed exact tag refs without accepting a prefix", async () => {
    for (const ref of ["refs/tags/" + tag + "-suffix", "refs/heads/" + tag, ""]) {
      const api = createReleaseApi({
        repo,
        token: "fixture-token",
        fetcher: async () => Response.json({ ref, object: { type: "commit", sha } }),
      });
      await expect(api.tagCommit(tag)).rejects.toThrow("Unexpected tag reference");
    }
    for (const status of [403, 500]) {
      const api = createReleaseApi({
        repo,
        token: "fixture-token",
        fetcher: async () => new Response(null, { status }),
      });
      await expect(api.tagCommit(tag)).rejects.toThrow("HTTP " + status);
    }
  });

  test("requires a valid GitHub commit when peeling an annotated tag by name", async () => {
    for (const value of [null, { sha: "z".repeat(40) }, { sha: [sha] }]) {
      const calls: string[] = [];
      const api = createReleaseApi({
        repo,
        token: "fixture-token",
        fetcher: async (url: string) => {
          calls.push(url);
          return Response.json(
            url.endsWith("/git/ref/tags/" + tag)
              ? { ref: "refs/tags/" + tag, object: { type: "tag", sha: "c".repeat(40) } }
              : value,
          );
        },
      });
      await expect(api.tagCommit(tag)).rejects.toThrow("Invalid resolved tag commit");
      expect(calls).toEqual([root + "/git/ref/tags/" + tag, root + "/commits/" + tag]);
    }
  });

  test("binds the three checksum files to their exact expected filenames and bytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "release-assets-"));
    try {
      const names = ["ssh-mcp-pro-1.21.0.tgz", "sbom.cdx.json", "ssh-mcp-pro-agent-1.21.0.mjs"];
      for (const name of names) {
        const bytes = Buffer.from(name);
        writeFileSync(join(dir, name), bytes);
        writeFileSync(
          join(dir, name + ".sha256"),
          createHash("sha256").update(bytes).digest("hex") + "  " + name + "\n",
        );
      }
      writeFileSync(join(dir, names[2] + ".sigstore.json"), "{}");
      const bundleLines = bundleNames("1.21.0").map((name) => {
        const bytes = Buffer.from(name);
        writeFileSync(join(dir, name), bytes);
        return createHash("sha256").update(bytes).digest("hex") + "  " + name;
      });
      writeFileSync(join(dir, bundleChecksumName("1.21.0")), bundleLines.join("\n") + "\n");
      expect(loadReleaseAssets(dir, "1.21.0")).toHaveLength(14);
      writeFileSync(join(dir, bundleNames("1.21.0")[0]), "tampered");
      expect(() => loadReleaseAssets(dir, "1.21.0")).toThrow("release bundles");
      writeFileSync(join(dir, bundleNames("1.21.0")[0]), bundleNames("1.21.0")[0]);
      if (process.platform !== "win32") {
        const runtimeBundle = join(dir, names[2] + ".sigstore.json");
        unlinkSync(runtimeBundle);
        symlinkSync(join(dir, names[0]), runtimeBundle);
        expect(() => loadReleaseAssets(dir, "1.21.0")).toThrow();
        unlinkSync(runtimeBundle);
        mkdirSync(runtimeBundle);
        expect(() => loadReleaseAssets(dir, "1.21.0")).toThrow();
        rmSync(runtimeBundle, { recursive: true });
        writeFileSync(runtimeBundle, "{}");
      }
      writeFileSync(
        join(dir, names[0] + ".sha256"),
        createHash("sha256").update(names[0]).digest("hex") + "  wrong-name\n",
      );
      expect(() => loadReleaseAssets(dir, "1.21.0")).toThrow("Checksum");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
