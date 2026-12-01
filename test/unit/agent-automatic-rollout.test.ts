import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { privateLeaseFixture } from "../helpers/private-supervisor-fixture.js";
import { expect, test, vi } from "vitest";
import {
  automaticRolloutEligible,
  stageAutomaticRuntime,
  stageAgentRuntimeUpdate,
} from "../../src/remote/agent-runtime-release.js";
const publishedAt = "2026-11-29T00:00:00Z";
const published = Date.parse(publishedAt);
const day = 24 * 60 * 60 * 1000;
const release = { offeredVersion: "1.20.0", publishedAt };
const ids = Array.from({ length: 1000 }, (_, i) => "agt_rollout_" + i);
function bucket(id: string, version: string) {
  return (
    createHash("sha256")
      .update(JSON.stringify([id, version]))
      .digest()
      .readUInt32BE(0) / 0x100000000
  );
}
test("automatic rollout is stable per device and release, expands by age, and never regresses between waves", () => {
  const first = ids.filter((id) => automaticRolloutEligible(id, release, published));
  const second = ids.filter((id) => automaticRolloutEligible(id, release, published + day));
  expect(first).toEqual(ids.filter((id) => bucket(id, release.offeredVersion) < 0.1));
  expect(second).toEqual(ids.filter((id) => bucket(id, release.offeredVersion) < 0.5));
  expect(first.length).toBeGreaterThan(0);
  expect(second.length).toBeGreaterThan(first.length);
  expect(second.length).toBeLessThan(ids.length);
  expect(first.every((id) => second.includes(id))).toBe(true);
  expect(ids.every((id) => automaticRolloutEligible(id, release, published + 2 * day))).toBe(true);
  expect(ids.filter((id) => automaticRolloutEligible(id, release, published + day - 1))).toEqual(
    first,
  );
  expect(
    ids.filter((id) => automaticRolloutEligible(id, release, published + 2 * day - 1)),
  ).toEqual(second);
  expect(
    ids.filter((id) =>
      automaticRolloutEligible(id, { ...release, offeredVersion: "1.20.1" }, published),
    ),
  ).not.toEqual(first);
});
test("an invalid or future publication time never opens an automatic rollout", () => {
  expect(automaticRolloutEligible("agt_fixture", release, published - 1)).toBe(false);
  expect(
    automaticRolloutEligible("agt_fixture", { ...release, publishedAt: "invalid" }, published),
  ).toBe(false);
  expect(automaticRolloutEligible("agt_fixture", release, NaN)).toBe(false);
});

test("ineligible or failed cohorts do not download or reuse a staged artifact; owner-directed staging remains available", async () => {
  const root = privateLeaseFixture("ssh-rollout-stage-");
  try {
    const config = join(root, "agent.json");
    writeFileSync(config, "{}", { mode: 0o600 });
    const version = release.offeredVersion;
    const bytes = Buffer.from(
      "#!/usr/bin/env node\n// ssh-mcp-pro-agent-runtime-version: " + version + "\nfixture runtime",
    );
    const sha = createHash("sha256").update(bytes).digest("hex");
    const source = "a".repeat(40);
    const tag = "ssh-mcp-pro-v" + version;
    const filename = "ssh-mcp-pro-agent-" + version + ".mjs";
    const redirect = "https://release-assets.githubusercontent.com/fixture";
    const metadata = {
      tag_name: tag,
      draft: false,
      prerelease: false,
      published_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      assets: [{ name: filename, size: bytes.length, digest: "sha256:" + sha }],
    };
    const ref = { ref: "refs/tags/" + tag, object: { type: "commit", sha: source } };
    const fetcher = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const address = String(input);
      if (address.endsWith("/releases/latest")) return Response.json(metadata);
      if (address.endsWith("/git/ref/tags/" + tag)) return Response.json(ref);
      if (
        address ===
        "https://github.com/oaslananka/ssh-mcp-pro/releases/download/" + tag + "/" + filename
      )
        return Response.redirect(redirect);
      if (address === redirect) return new Response(new Uint8Array(bytes));
      throw Error("Unexpected fixture URL");
    });
    const verify = vi.fn(async (file: string, digest: string, commit: string) => {
      expect(readFileSync(file)).toEqual(bytes);
      expect(digest).toBe(sha);
      expect(commit).toBe(source);
    });
    const early = ids.find((id) => bucket(id, version) < 0.1)!;
    const deferred = ids.find((id) => bucket(id, version) >= 0.5)!;
    const automatic = (
      id: string,
      failed?: { version: string; sha256: string; sourceSha: string },
      installed = "1.19.3",
    ) => stageAutomaticRuntime(config, installed, failed, id, fetcher, verify);
    expect(await automatic(deferred)).toBeNull();
    expect(await automatic(early, { version, sha256: sha, sourceSha: source })).toBeNull();
    expect(await automatic(early, undefined, version)).toBeNull();
    expect(existsSync(join(root, "updates"))).toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(
      fetcher.mock.calls.every(([url]) => String(url).startsWith("https://api.github.com/")),
    ).toBe(true);
    const manual = await stageAgentRuntimeUpdate(config, "1.19.3", fetcher, verify);
    expect(manual.runtimeProvenance).toBe("verified");
    fetcher.mockClear();
    verify.mockClear();
    expect(await automatic(deferred)).toBeNull();
    expect(verify).not.toHaveBeenCalled();
    expect(await automatic(early)).toMatchObject({
      version,
      sha256: sha,
      sourceSha: source,
      runtimePath: manual.runtimePath,
    });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(
      fetcher.mock.calls.every(([url]) => String(url).startsWith("https://api.github.com/")),
    ).toBe(true);
    metadata.published_at = new Date(Date.now() - 3 * day).toISOString();
    expect(await automatic(deferred)).toMatchObject({ version, sha256: sha });
    ref.object.sha = "0".repeat(40);
    await expect(automatic(deferred)).rejects.toThrow(/stage conflicts/i);
    ref.object.sha = source;
    metadata.assets[0]!.digest = "sha256:" + "0".repeat(64);
    await expect(automatic(deferred)).rejects.toThrow(/stage conflicts/i);
    expect(readFileSync(manual.runtimePath)).toEqual(bytes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
