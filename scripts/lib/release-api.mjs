import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

// No response-derived field may redirect the credentialed GitHub client to a
// different origin, repository, scheme or endpoint namespace.
export function trustedReleaseApiUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Unexpected GitHub release endpoint");
  }
  if (
    parsed.protocol !== "https:" ||
    (parsed.hostname !== "api.github.com" && parsed.hostname !== "uploads.github.com") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== "" ||
    !parsed.pathname.startsWith("/repos/oaslananka/ssh-mcp-pro/") ||
    parsed.hash !== ""
  ) {
    throw new Error("Unexpected GitHub release endpoint");
  }
  return parsed.href;
}

export function createReleaseApi({ repo, token, fetcher = fetch }) {
  if (repo !== "oaslananka/ssh-mcp-pro" || !token)
    throw new Error("Invalid release API configuration");
  const root = "https://api.github.com/repos/" + repo;
  async function request(url, options = {}, { allowNotFound = false } = {}) {
    const response = await fetcher(trustedReleaseApiUrl(url), {
      ...options,
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: "Bearer " + token,
        "X-GitHub-Api-Version": "2022-11-28",
        ...options.headers,
      },
    });
    if (allowNotFound && response.status === 404) return null;
    if (!response.ok) throw new Error("GitHub release API failed: HTTP " + response.status);
    return response.json();
  }
  async function pages(path) {
    const values = [];
    for (let page = 1; page <= 100; page++) {
      const batch = await request(root + path + "?per_page=100&page=" + page);
      if (!Array.isArray(batch)) throw new Error("Expected paginated GitHub API array");
      values.push(...batch);
      if (batch.length < 100) return values;
    }
    throw new Error("Release pagination limit exceeded");
  }
  function releasePath(id) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Invalid release ID");
    return "/releases/" + id;
  }
  async function peelTag(object, depth = 0) {
    if (depth >= 8) throw new Error("Tag nesting limit exceeded");
    if (!object || typeof object.sha !== "string" || !/^[0-9a-f]{40}$/.test(object.sha)) {
      throw new Error("Invalid tag object");
    }
    if (object.type === "commit") return object.sha;
    if (object.type !== "tag") throw new Error("Tag does not resolve to a commit");
    const next = await request(root + "/git/tags/" + encodeURIComponent(object.sha));
    return peelTag(next.object, depth + 1);
  }
  return {
    listReleases: () => pages("/releases"),
    findRelease: async (tag) => {
      const matches = (await pages("/releases")).filter((release) => release.tag_name === tag);
      if (matches.length > 1) throw new Error("Ambiguous release tag");
      return matches[0] ?? null;
    },
    getRelease: (id) => request(root + releasePath(id)),
    listAssets: (id) => pages(releasePath(id) + "/assets"),
    tagCommit: async (tag) => {
      if (!/^ssh-mcp-pro-v\d+\.\d+\.\d+$/.test(tag)) throw new Error("Invalid tag");
      // The prefix listing can omit an existing tag. Verify the single exact
      // ref instead: 404 is absence, never an authorization or transport failure.
      const exact = await request(root + "/git/ref/tags/" + tag, {}, { allowNotFound: true });
      if (exact === null) return null;
      if (exact?.ref !== "refs/tags/" + tag) throw new Error("Unexpected tag reference");
      return peelTag(exact.object);
    },
    upload: (id, asset) =>
      request(
        "https://uploads.github.com/repos/" +
          repo +
          releasePath(id) +
          "/assets?name=" +
          encodeURIComponent(asset.name),
        {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: asset.bytes,
        },
      ),
    publish: (id) =>
      request(root + releasePath(id), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ draft: false }),
      }),
  };
}

export function loadReleaseAssets(dir, version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid release version");
  const pkg = "ssh-mcp-pro-" + version + ".tgz";
  const runtime = "ssh-mcp-pro-agent-" + version + ".mjs";
  const checksummed = [pkg, "sbom.cdx.json", runtime];
  const names = [
    ...checksummed.flatMap((name) => [name, name + ".sha256"]),
    runtime + ".sigstore.json",
  ];
  const assets = names.map((name) => {
    const path = join(dir, name);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes;
    try {
      if (!fstatSync(fd).isFile()) throw new Error("Not a regular release asset: " + name);
      bytes = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!bytes.length) throw new Error("Empty release asset: " + name);
    return {
      name,
      bytes,
      size: bytes.length,
      digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    };
  });
  const byName = new Map(assets.map((asset) => [asset.name, asset]));
  for (const name of checksummed) {
    const expected = byName.get(name).digest.slice("sha256:".length) + "  " + name + "\n";
    if (!byName.get(name + ".sha256").bytes.equals(Buffer.from(expected))) {
      throw new Error("Checksum does not match exact release asset: " + name);
    }
  }
  return assets;
}
