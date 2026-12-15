/** Display grouping for recognized HTTPS callback hosts, not an authentication identity. */
export type OAuthProviderGroup = "chatgpt" | "claude" | "google";

function callbackProvider(uri: string): OAuthProviderGroup | undefined {
  try {
    const url = new URL(uri);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
    switch (url.hostname) {
      case "chatgpt.com":
      case "chat.openai.com":
        return "chatgpt";
      case "claude.ai":
        return "claude";
      case "oauth-redirect.googleusercontent.com":
      case "oauth-redirect-sandbox.googleusercontent.com":
      case "oauth-redirect-test.googleusercontent.com":
        return "google";
      default:
        return undefined;
    }
  } catch {
    return undefined;
  }
}

export function oauthProviderGroup(
  redirectUris: readonly string[],
): OAuthProviderGroup | undefined {
  const first = redirectUris[0];
  const group = first ? callbackProvider(first) : undefined;
  return group && redirectUris.every((uri) => callbackProvider(uri) === group) ? group : undefined;
}
