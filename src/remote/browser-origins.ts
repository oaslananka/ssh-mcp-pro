/**
 * Explicit site authorization shared by the control plane, agent and extension.
 * The URL parser is available in both Node and browsers.
 * An empty allowlist denies access; host wildcards are unsupported. The single
 * shared-tabs scope only works with a locally shared and origin-bound tab.
 */

/** Applies to ordinary HTTP(S) tabs explicitly shared in the local extension. */
export const SHARED_BROWSER_TABS_SCOPE = "shared-tabs";
export const MAX_BROWSER_ORIGINS = 50;
const MAX_ENTRY_LENGTH = 260;
const SCHEMES = ["https://", "http://"] as const;
const RESTRICTED_HOSTS = new Set([
  "chromewebstore.google.com",
  "chrome.google.com",
  "addons.mozilla.org",
  "microsoftedge.microsoft.com",
]);

function splitScheme(entry: string): { scheme: string | undefined; rest: string } {
  const scheme = SCHEMES.find((prefix) => entry.startsWith(prefix));
  return scheme ? { scheme, rest: entry.slice(scheme.length) } : { scheme: undefined, rest: entry };
}

function splitHostPort(value: string): { host: string; port: string | undefined } {
  const separator = value.lastIndexOf(":");
  if (separator === -1 || value.lastIndexOf("]") > separator) {
    return { host: value, port: undefined };
  }
  return { host: value.slice(0, separator), port: value.slice(separator + 1) };
}

function hasForbiddenCharacter(value: string): boolean {
  return [...value].some(
    (character) =>
      (character.codePointAt(0) ?? 0) <= 32 ||
      character.codePointAt(0) === 127 ||
      String.raw`/?#@\%*`.includes(character),
  );
}

function isRestrictedHost(host: string): boolean {
  return RESTRICTED_HOSTS.has(host.replace(/\.$/u, ""));
}

function isValidPort(port: string | undefined): boolean {
  if (port === undefined) return true;
  if (!/^\d{1,5}$/u.test(port)) return false;
  const number = Number(port);
  return number > 0 && number <= 65535 && String(number) === port;
}

function isIpv4Host(host: string): boolean {
  const parts = host.split(".");
  return (
    parts.length === 4 &&
    parts.every(
      (part) =>
        part.length >= 1 &&
        part.length <= 3 &&
        [...part].every((character) => character >= "0" && character <= "9"),
    )
  );
}

function validParsedSite(parsed: URL, host: string): boolean {
  if (parsed.pathname !== "/" || !parsed.hostname || isRestrictedHost(parsed.hostname)) {
    return false;
  }
  // Do not silently canonicalize short, octal or hexadecimal IPv4 spellings.
  return !isIpv4Host(parsed.hostname) || parsed.hostname === host;
}

/** Return a canonical explicit site, or undefined when the entry is invalid. */
export function normalizeBrowserOrigin(raw: string): string | undefined {
  let entry = raw.trim().toLowerCase();
  if (entry === SHARED_BROWSER_TABS_SCOPE) return entry;
  if (entry.endsWith("/")) entry = entry.slice(0, -1);
  if (entry.length === 0 || entry.length > MAX_ENTRY_LENGTH) return undefined;
  const { scheme, rest } = splitScheme(entry);
  if (rest.length === 0 || hasForbiddenCharacter(rest)) return undefined;
  const { host, port } = splitHostPort(rest);
  if (!host || !isValidPort(port)) return undefined;

  let parsed: URL;
  try {
    parsed = new URL(`${scheme ?? "https://"}${rest}`);
  } catch {
    return undefined;
  }
  if (!validParsedSite(parsed, host)) return undefined;
  // Explicit ports on a scheme-less entry must survive URL normalization.
  // Otherwise host:443 would silently widen to default HTTP as well.
  const explicitPort = port === undefined ? "" : ":" + port;
  const canonicalSite = scheme ? parsed.host : parsed.hostname + explicitPort;
  return `${scheme ?? ""}${canonicalSite}`;
}

/** Validate and canonicalize the user-provided allowlist. */
export function normalizeBrowserOrigins(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("Allowed sites must be a list");
  if (value.length > MAX_BROWSER_ORIGINS) {
    throw new Error(`List at most ${MAX_BROWSER_ORIGINS} allowed sites`);
  }
  const normalized: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") throw new Error("Each allowed site must be text");
    if (entry.trim().length === 0) continue;
    const site = normalizeBrowserOrigin(entry);
    if (!site) throw new Error(`"${entry.trim().slice(0, 80)}" is not an explicit allowed site`);
    if (!normalized.includes(site)) normalized.push(site);
  }
  // Broad locally-shared access and exact-site restrictions are mutually exclusive:
  // mixing them would look restrictive while silently granting all shared sites.
  if (normalized.includes(SHARED_BROWSER_TABS_SCOPE) && normalized.length !== 1)
    throw new Error("Shared-tab access cannot be mixed with exact allowed sites");
  return normalized;
}

function matchesPattern(url: URL, pattern: string): boolean {
  const canonical = normalizeBrowserOrigin(pattern);
  if (!canonical) return false;
  const { scheme, rest } = splitScheme(canonical);
  if (scheme !== undefined && url.protocol !== scheme.slice(0, -2)) return false;
  const { host, port } = splitHostPort(rest);
  if (url.hostname !== host) return false;
  if (port === undefined) return url.port === "";
  const actualPort = url.port || (url.protocol === "https:" ? "443" : "80");
  return actualPort === port;
}

/** True only for an ordinary HTTP(S) URL on an explicitly allowed site. */
export function browserUrlAllowed(rawUrl: string, patterns: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username.length > 0 || url.password.length > 0 || isRestrictedHost(url.hostname)) {
    return false;
  }
  if (patterns.includes(SHARED_BROWSER_TABS_SCOPE))
    return patterns.length === 1 && patterns[0] === SHARED_BROWSER_TABS_SCOPE;
  return patterns.some((pattern) => matchesPattern(url, pattern));
}
