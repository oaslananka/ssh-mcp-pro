export async function fetchBounded(
  url: string,
  limit: number,
  fetcher: typeof fetch,
): Promise<Buffer> {
  const response = await fetcher(url, {
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: {
      "User-Agent": "ssh-mcp-pro-agent-update",
      Accept: "application/json, application/octet-stream",
    },
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Update source unavailable (HTTP " + response.status + ")");
  }
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) > limit) {
    await response.body.cancel();
    throw new Error("Update response exceeds the permitted size");
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const value of response.body) {
    total += value.byteLength;
    if (total > limit) throw new Error("Update response exceeds the permitted size");
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

export async function fetchMetadata(url: string, fetcher: typeof fetch): Promise<unknown> {
  return JSON.parse(
    (await fetchBounded(url, 2 * 1024 * 1024, fetcher)).toString("utf8"),
  ) as unknown;
}

/** Follow only GitHub's public release asset redirect, never arbitrary origins. */
export async function fetchGitHubReleaseAsset(
  tag: string,
  filename: string,
  limit: number,
  fetcher: typeof fetch,
): Promise<Buffer> {
  const url =
    "https://github.com/oaslananka/ssh-mcp-pro/releases/download/" +
    encodeURIComponent(tag) +
    "/" +
    encodeURIComponent(filename);
  const response = await fetcher(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
    headers: { "User-Agent": "ssh-mcp-pro-agent-update", Accept: "application/octet-stream" },
  });
  const location = response.headers.get("location");
  await response.body?.cancel();
  if (response.status !== 302 || !location)
    throw new Error("Expected a GitHub release asset redirect");
  const target = URL.parse(location);
  if (
    target?.origin !== "https://release-assets.githubusercontent.com" ||
    target.username ||
    target.password ||
    target.hash
  )
    throw new Error("Untrusted release asset redirect");
  return fetchBounded(target.href, limit, fetcher);
}
