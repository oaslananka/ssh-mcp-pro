function matchingRelease(releases, tag) {
  const matches = releases.filter((release) => release.tag_name === tag);
  if (matches.length > 1) throw new Error("Ambiguous release tag");
  return matches[0] ?? null;
}

function validateRelease(release, tag, source) {
  if (
    !release ||
    !Number.isSafeInteger(release.id) ||
    release.id <= 0 ||
    release.tag_name !== tag ||
    typeof release.draft !== "boolean" ||
    release.prerelease !== false
  ) {
    throw new Error("Missing or unexpected release");
  }
  if (release.draft && release.target_commitish !== source) {
    throw new Error("Draft does not target the exact preflight source; resume the original run");
  }
}

export function selectRelease(releases, tag, source) {
  const release = matchingRelease(releases, tag);
  if (!release) return { candidate: true, draftExists: false };
  validateRelease(release, tag, source);
  return { candidate: release.draft, draftExists: release.draft };
}

function verifyAsset(actual, expected) {
  if (
    !expected ||
    actual.name !== expected.name ||
    actual.state !== "uploaded" ||
    actual.digest !== expected.digest ||
    actual.size !== expected.size
  ) {
    throw new Error("Unexpected or unverified release asset: " + actual.name);
  }
}

export async function finalizeDraft(api, { tag, source, assets }) {
  const expected = new Map(assets.map((asset) => [asset.name, asset]));
  if (!expected.size || expected.size !== assets.length) throw new Error("Invalid expected assets");
  const initial = await api.findRelease(tag);
  validateRelease(initial, tag, source);
  const id = initial.id;

  async function snapshot() {
    const release = await api.getRelease(id);
    validateRelease(release, tag, source);
    if (release.id !== id) throw new Error("Release ID changed");
    const commit = await api.tagCommit(tag);
    if (commit !== source && (commit !== null || !release.draft)) {
      throw new Error("Release tag does not resolve to the exact preflight source");
    }
    const existing = new Set();
    for (const asset of await api.listAssets(id)) {
      verifyAsset(asset, expected.get(asset.name));
      if (existing.has(asset.name)) throw new Error("Duplicate release asset");
      existing.add(asset.name);
    }
    if (!release.draft && existing.size !== expected.size) {
      throw new Error("Published release is incomplete; refusing any mutation");
    }
    return { draft: release.draft, existing };
  }

  // Every upload depends on the prior upload being confirmed. Re-read the
  // server state rather than issuing concurrent writes to a draft.
  async function uploadMissing(index = 0) {
    if (index === assets.length) return;
    const state = await snapshot();
    if (!state.draft) return;
    const asset = assets[index];
    if (!state.existing.has(asset.name)) {
      verifyAsset(await api.upload(id, asset), asset);
    }
    await uploadMissing(index + 1);
  }
  await uploadMissing();
  const ready = await snapshot();
  if (ready.existing.size !== expected.size) throw new Error("Release assets incomplete");
  if (ready.draft) {
    try {
      await api.publish(id);
    } catch (error) {
      // GitHub can persist the publish, then return HTTP 5xx. Only accept
      // that ambiguous response if a fresh exact-state read proves success.
      if (
        !(error instanceof Error) ||
        !/^GitHub release API failed: HTTP 5\d\d$/.test(error.message)
      ) {
        throw error;
      }
      const afterError = await snapshot();
      if (afterError.draft) throw error;
    }
  }
  const published = await snapshot();
  if (published.draft) throw new Error("Release remains a draft after publication");
}
