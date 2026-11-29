import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import { checkAgentUpdate, verifyAgentUpdate } from "../../src/remote/agent-update-release.js";

const api = "https://api.github.com/repos/oaslananka/ssh-mcp-pro";
const version = "1.20.0";
const tag = "ssh-mcp-pro-v" + version;
const packageName = "ssh-mcp-pro-" + version + ".tgz";
const tarball = "https://registry.npmjs.org/ssh-mcp-pro/-/" + packageName;
const source = "a".repeat(40);
const bytes = Buffer.from("fixture package bytes");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");

function fixture() {
  const release = {
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: "2026-11-29T00:00:00Z",
    assets: [{ name: packageName, size: bytes.length, digest: "sha256:" + sha256 }],
  };
  const ref = { ref: "refs/tags/" + tag, object: { type: "commit", sha: source } };
  const npm = { name: "ssh-mcp-pro", version, dist: { integrity, tarball } };
  let artifact = Buffer.from(bytes);
  const fetcher = vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
    expect(options?.redirect).toBe("error");
    const url = String(input);
    if (url === api + "/releases/latest") return Response.json(release);
    if (url === api + "/git/ref/tags/" + tag) return Response.json(ref);
    if (url === "https://registry.npmjs.org/ssh-mcp-pro/" + version) return Response.json(npm);
    if (url === tarball) return new Response(new Uint8Array(artifact));
    throw new Error("Unexpected network request");
  });
  return {
    release,
    ref,
    npm,
    fetcher,
    setArtifact: (value: Buffer) => {
      artifact = value;
    },
  };
}

describe("trusted agent update discovery", () => {
  test("reports a stable newer release without installing or claiming provenance", async () => {
    const f = fixture();
    const result = await checkAgentUpdate("1.19.3", f.fetcher);
    expect(result).toMatchObject({
      installedVersion: "1.19.3",
      offeredVersion: version,
      status: "available",
      sourceSha: source,
      packageProvenance: "not_verified",
    });
    expect(f.fetcher).toHaveBeenCalledTimes(3);
  });

  test("reports an already current agent", async () => {
    const f = fixture();
    expect(await checkAgentUpdate(version, f.fetcher)).toMatchObject({ status: "current" });
  });

  test("rejects a downgrade before downloading or resolving a package", async () => {
    const f = fixture();
    await expect(checkAgentUpdate("2.0.0", f.fetcher)).rejects.toThrow(/downgrade/i);
    expect(f.fetcher).toHaveBeenCalledTimes(1);
  });

  test("rejects an unknown installed version before making a request", async () => {
    const f = fixture();
    await expect(checkAgentUpdate("unknown", f.fetcher)).rejects.toThrow(/version/i);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  test("rejects prereleases and drafts", async () => {
    for (const key of ["draft", "prerelease"] as const) {
      const f = fixture();
      f.release[key] = true;
      await expect(checkAgentUpdate("1.19.3", f.fetcher)).rejects.toThrow(/stable/i);
    }
  });

  test("rejects an untrusted package URL", async () => {
    const f = fixture();
    f.npm.dist.tarball = "https://example.invalid/ssh-mcp-pro.tgz";
    await expect(checkAgentUpdate("1.19.3", f.fetcher)).rejects.toThrow(/npm package metadata/i);
  });

  test("rejects a missing release digest", async () => {
    const f = fixture();
    f.release.assets[0]!.digest = "";
    await expect(checkAgentUpdate("1.19.3", f.fetcher)).rejects.toThrow(/release asset/i);
  });

  test("rejects a mismatched tag reference", async () => {
    const f = fixture();
    f.ref.ref = "refs/tags/unrelated";
    await expect(checkAgentUpdate("1.19.3", f.fetcher)).rejects.toThrow(/source commit/i);
  });

  test("rejects invalid npm integrity and version mismatch", async () => {
    const f = fixture();
    f.npm.dist.integrity = "sha1-invalid";
    await expect(checkAgentUpdate("1.19.3", f.fetcher)).rejects.toThrow(/npm package metadata/i);
    f.npm.dist.integrity = integrity;
    f.npm.version = "1.19.3";
    await expect(checkAgentUpdate("1.19.3", f.fetcher)).rejects.toThrow(/npm package metadata/i);
  });
});

describe("agent artifact provenance preflight", () => {
  test("verifies matching bytes with the exact trusted release workflow and removes temporary files", async () => {
    const f = fixture();
    let file = "";
    const verify = vi.fn(async (args: string[]) => {
      file = args[2]!;
      expect(readFileSync(file)).toEqual(bytes);
      expect(args).toEqual([
        "attestation",
        "verify",
        file,
        "--repo",
        "oaslananka/ssh-mcp-pro",
        "--signer-workflow",
        "oaslananka/ssh-mcp-pro/.github/workflows/release.yml",
        "--source-digest",
        source,
        "--source-ref",
        "refs/heads/main",
        "--deny-self-hosted-runners",
        "--predicate-type",
        "https://slsa.dev/provenance/v1",
      ]);
    });
    const result = await verifyAgentUpdate("1.19.3", f.fetcher, verify);
    expect(result).toMatchObject({
      offeredVersion: version,
      packageProvenance: "verified",
      activation: "not_performed",
    });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(existsSync(file)).toBe(false);
  });

  test("does not invoke the verifier on tampered or oversized bytes", async () => {
    const f = fixture();
    const verify = vi.fn(async () => {});
    f.setArtifact(Buffer.alloc(bytes.length, 0x41));
    await expect(verifyAgentUpdate("1.19.3", f.fetcher, verify)).rejects.toThrow(/integrity/i);
    f.setArtifact(Buffer.alloc(bytes.length + 1));
    await expect(verifyAgentUpdate("1.19.3", f.fetcher, verify)).rejects.toThrow(/size/i);
    expect(verify).not.toHaveBeenCalled();
  });

  test("does not report verified when the provenance verifier fails", async () => {
    const f = fixture();
    let file = "";
    const verify = vi.fn(async (args: string[]) => {
      file = args[2]!;
      throw new Error("fixture failure");
    });
    await expect(verifyAgentUpdate("1.19.3", f.fetcher, verify)).rejects.toThrow(/provenance/i);
    expect(existsSync(file)).toBe(false);
  });
});
