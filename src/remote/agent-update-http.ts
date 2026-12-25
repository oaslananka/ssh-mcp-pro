/** The release source could not be reached: nothing was verified or rejected,
 * so a caller that launches nothing may safely try again later. */
export class ReleaseSourceUnavailableError extends Error {}

function unreachable(cause: unknown): ReleaseSourceUnavailableError {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new ReleaseSourceUnavailableError("Release source unavailable: " + reason, { cause });
}

function isTransientStatus(response: Response): boolean {
  const { status } = response;
  if (status === 403) return response.headers.get("x-ratelimit-remaining") === "0";
  return status === 408 || status === 429 || status >= 500;
}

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
  }).catch((error: unknown) => {
    throw unreachable(error);
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    const message = "Update source unavailable (HTTP " + response.status + ")";
    throw isTransientStatus(response)
      ? new ReleaseSourceUnavailableError(message)
      : new Error(message);
  }
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) > limit) {
    await response.body.cancel();
    throw new Error("Update response exceeds the permitted size");
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const value of response.body) {
      total += value.byteLength;
      // Leaving the loop cancels the stream; the size is judged below.
      if (total > limit) break;
      chunks.push(value);
    }
  } catch (error) {
    throw unreachable(error);
  }
  if (total > limit) throw new Error("Update response exceeds the permitted size");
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
