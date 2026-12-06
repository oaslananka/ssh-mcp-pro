import { describe, expect, test } from "vitest";
import { finalizeDraft, selectRelease } from "../../scripts/lib/release-draft.mjs";

const source = "a".repeat(40);
const tag = "ssh-mcp-pro-v1.21.0";
const asset = { name: "package.tgz", digest: "sha256:" + "b".repeat(64), size: 10 };
const other = { name: "sbom.json", digest: "sha256:" + "c".repeat(64), size: 20 };
const uploaded = (item: typeof asset) => ({ ...item, state: "uploaded" });
function fixture() {
  const release = {
    id: 17,
    tag_name: tag,
    target_commitish: source,
    draft: true,
    prerelease: false,
  };
  let commit: string | null = null;
  const assets: ReturnType<typeof uploaded>[] = [];
  const writes: string[] = [];
  const api = {
    findRelease: async () => ({ ...release }),
    getRelease: async () => ({ ...release }),
    tagCommit: async () => commit,
    listAssets: async () => assets.map((item) => ({ ...item })),
    upload: async (id: number, item: typeof asset) => {
      expect(id).toBe(release.id);
      writes.push(item.name);
      assets.push(uploaded(item));
      return uploaded(item);
    },
    publish: async (id: number) => {
      expect(id).toBe(release.id);
      writes.push("publish");
      release.draft = false;
      commit = source;
    },
  };
  const run = () => finalizeDraft(api, { tag, source, assets: [asset, other] });
  return {
    release,
    assets,
    writes,
    api,
    run,
    setCommit: (value: string) => {
      commit = value;
    },
  };
}

describe("draft-first release publication", () => {
  test("classifies new, existing draft and published releases without treating errors as absence", () => {
    const f = fixture();
    expect(selectRelease([], tag, source)).toEqual({ candidate: true, draftExists: false });
    expect(selectRelease([f.release], tag, source)).toEqual({ candidate: true, draftExists: true });
    expect(selectRelease([{ ...f.release, draft: false }], tag, source)).toEqual({
      candidate: false,
      draftExists: false,
    });
    expect(() =>
      selectRelease([{ ...f.release, target_commitish: "main" }], tag, source),
    ).toThrow();
    expect(() => selectRelease([f.release, f.release], tag, source)).toThrow();
  });
  test("uploads all missing assets before publishing and verifies the tag", async () => {
    const f = fixture();
    await f.run();
    expect(f.writes).toEqual([asset.name, other.name, "publish"]);
    expect(f.release.draft).toBe(false);
  });
  test("resumes a partial exact draft and treats an exact published retry as read-only", async () => {
    const f = fixture();
    f.assets.push(uploaded(asset));
    await f.run();
    await f.run();
    expect(f.writes).toEqual([other.name, "publish"]);
  });
  test("refuses existing assets with wrong digest, state, size or unexpected name", async () => {
    for (const bad of [
      { ...uploaded(asset), digest: "sha256:" + "d".repeat(64) },
      { ...uploaded(asset), state: "starter" },
      { ...uploaded(asset), size: 9 },
      { ...uploaded(asset), name: "unknown.tgz" },
    ]) {
      const f = fixture();
      f.assets.push(bad);
      await expect(f.run()).rejects.toThrow();
      expect(f.writes).toEqual([]);
    }
  });
  test("never changes a partial published release", async () => {
    const f = fixture();
    f.release.draft = false;
    f.setCommit(source);
    f.assets.push(uploaded(asset));
    await expect(f.run()).rejects.toThrow();
    expect(f.writes).toEqual([]);
  });
  test("rejects mismatched draft source or existing tag before upload", async () => {
    for (const field of ["draft", "tag"]) {
      const f = fixture();
      if (field === "draft") f.release.target_commitish = "main";
      else f.setCommit("d".repeat(40));
      await expect(f.run()).rejects.toThrow();
      expect(f.writes).toEqual([]);
    }
  });
  test("an interrupted upload leaves a draft and a safe retry finishes it", async () => {
    const f = fixture();
    const upload = f.api.upload;
    f.api.upload = async (id, item) => {
      await upload(id, item);
      throw new Error("connection lost after upload");
    };
    await expect(f.run()).rejects.toThrow("connection lost");
    expect(f.release.draft).toBe(true);
    f.api.upload = upload;
    await f.run();
    expect(f.writes).toEqual([asset.name, other.name, "publish"]);
  });
  test("accepts a post-publication 500 only after exact state revalidation", async () => {
    const f = fixture();
    const publish = f.api.publish;
    f.api.publish = async (id) => {
      await publish(id);
      throw new Error("GitHub release API failed: HTTP 500");
    };
    await f.run();
    expect(f.release.draft).toBe(false);
    expect(f.writes).toEqual([asset.name, other.name, "publish"]);
  });

  test("keeps publication failures terminal when the draft remains or authorization fails", async () => {
    for (const status of [403, 500]) {
      const f = fixture();
      f.api.publish = async () => {
        throw new Error("GitHub release API failed: HTTP " + status);
      };
      await expect(f.run()).rejects.toThrow("HTTP " + status);
      expect(f.release.draft).toBe(true);
    }
  });

  test("a failed lookup or publish must not be treated as success", async () => {
    const f = fixture();
    f.api.listAssets = async () => {
      throw new Error("unavailable");
    };
    await expect(f.run()).rejects.toThrow("unavailable");
    expect(f.writes).toEqual([]);
  });
});
