/**
 * OAuth Client ID Metadata Documents (CIMD) for MCP clients that identify
 * themselves with an HTTPS URL instead of dynamic registration. The document is
 * fetched with SSRF protections, validated, and mirrored into the regular
 * client registry so authorization codes, tokens and connections work as usual.
 */
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import type { LookupFunction } from "node:net";
import { URL } from "node:url";
import { id, nowIso } from "./crypto.js";
import { isSafeRedirectUri, safeError } from "./http-util.js";
import type { RemoteStore } from "./store.js";
import type { AuditEvent } from "./types.js";

const MAX_DOCUMENT_BYTES = 10 * 1024;
const FETCH_TIMEOUT_MS = 5_000;
const MIN_CACHE_SECONDS = 300;
const DEFAULT_CACHE_SECONDS = 3_600;
const MAX_CACHE_SECONDS = 86_400;
const MAX_REDIRECT_URIS = 20;

export interface FetchedDocument {
  status: number;
  contentType: string | undefined;
  cacheControl: string | undefined;
  body: string;
}

export type MetadataFetcher = (url: URL) => Promise<FetchedDocument>;

export interface ClientMetadata {
  clientName: string;
  redirectUris: string[];
}

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blocked.addSubnet(network, prefix, "ipv6");
}

/** True for addresses an authorization server must never fetch from. */
export function isNonPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, "ipv4");
  if (family !== 6) return true;
  const prefix = "::ffff:";
  if (address.toLowerCase().startsWith(prefix)) {
    const mapped = address.slice(prefix.length);
    if (isIP(mapped) === 4) return blocked.check(mapped, "ipv4");
  }
  return blocked.check(address, "ipv6");
}

/** A client_id that names a metadata document rather than a registered client. */
export function isMetadataClientId(clientId: string): boolean {
  return clientId.startsWith("https://");
}

/** Parse and check the client_id URL form required by the CIMD specification. */
export function metadataDocumentUrl(clientId: string): URL {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    throw safeError("INVALID_CLIENT", "client_id is not a valid URL");
  }
  if (
    clientId.length > 2048 ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    url.port ||
    url.pathname === "/" ||
    url.href !== clientId ||
    isIP(url.hostname.replace(/^\[|\]$/gu, "")) !== 0 ||
    !url.hostname.includes(".")
  ) {
    throw safeError(
      "INVALID_CLIENT",
      "client_id must be an https URL with a host name and a path, without port, credentials or fragment",
    );
  }
  return url;
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? value
    : undefined;
}

function parseJsonObject(body: string): Record<string, unknown> {
  let document: unknown;
  try {
    document = JSON.parse(body);
  } catch {
    throw safeError("INVALID_CLIENT", "Client metadata document is not valid JSON");
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw safeError("INVALID_CLIENT", "Client metadata document must be a JSON object");
  }
  return document as Record<string, unknown>;
}

function metadataRedirectUris(value: unknown): string[] {
  const redirectUris = stringArray(value) ?? [];
  if (
    redirectUris.length === 0 ||
    redirectUris.length > MAX_REDIRECT_URIS ||
    !redirectUris.every((uri) => uri.length <= 2048 && isSafeRedirectUri(uri))
  ) {
    throw safeError(
      "INVALID_CLIENT",
      "Client metadata redirect_uris must list 1 to 20 https or loopback URLs",
    );
  }
  return [...new Set(redirectUris)];
}

/** Optional string-array field whose entries must all be in the allowed set. */
function allowedValues(value: unknown, allowed: readonly string[]): boolean {
  if (value === undefined) return true;
  return stringArray(value)?.every((entry) => allowed.includes(entry)) ?? false;
}

/** Validate a fetched metadata document; only public clients are supported. */
export function parseClientMetadataDocument(clientId: string, body: string): ClientMetadata {
  const fields = parseJsonObject(body);
  if (fields.client_id !== clientId) {
    throw safeError("INVALID_CLIENT", "Client metadata client_id does not match its URL");
  }
  const clientName =
    typeof fields.client_name === "string" ? fields.client_name.trim().slice(0, 120) : "";
  if (!clientName) {
    throw safeError("INVALID_CLIENT", "Client metadata must include client_name");
  }
  const redirectUris = metadataRedirectUris(fields.redirect_uris);
  // CIMD metadata advertises a *client's* capabilities, which can exceed
  // the methods implemented by our authorization server. A legacy singular
  // auth-method preference is not binding when a plural list also advertises
  // the server's PKCE public-client method (none).
  const authMethod = fields.token_endpoint_auth_method;
  const supportedMethods = fields.token_endpoint_auth_methods_supported;
  if (
    (authMethod !== undefined && authMethod !== "none" && authMethod !== "private_key_jwt") ||
    (supportedMethods !== undefined &&
      (!stringArray(supportedMethods) || !(supportedMethods as string[]).includes("none"))) ||
    (supportedMethods === undefined && authMethod !== undefined && authMethod !== "none")
  ) {
    throw safeError(
      "INVALID_CLIENT",
      "Only public clients (token_endpoint_auth_method none) are supported",
    );
  }
  // CIMD may also describe grants such as JWT bearer, which our token
  // endpoint does NOT accept. Require an authorization-code path but ignore
  // optional, well-formed additional grant declarations (never persist them).
  const clientGrants = fields.grant_types;
  if (clientGrants !== undefined && !stringArray(clientGrants)?.includes("authorization_code")) {
    throw safeError("INVALID_CLIENT", "Client metadata must support authorization_code");
  }
  if (!allowedValues(fields.response_types, ["code"])) {
    throw safeError("INVALID_CLIENT", "Client metadata response_types must be code");
  }
  return { clientName, redirectUris };
}

/** application/json or an application/*+json media type, ignoring parameters. */
export function isJsonMediaType(contentType: string | undefined): boolean {
  const mediaType = (contentType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!mediaType.startsWith("application/")) return false;
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

/** Cache lifetime from Cache-Control, clamped to a safe window. */
export function cacheSeconds(cacheControl: string | undefined): number {
  if (!cacheControl) return DEFAULT_CACHE_SECONDS;
  const directives = cacheControl.toLowerCase();
  if (/\b(?:no-store|no-cache)\b/u.test(directives)) return MIN_CACHE_SECONDS;
  const maxAge = /\bmax-age=(\d+)/u.exec(directives);
  if (!maxAge?.[1]) return DEFAULT_CACHE_SECONDS;
  return Math.min(MAX_CACHE_SECONDS, Math.max(MIN_CACHE_SECONDS, Number(maxAge[1])));
}

/** Fetch over HTTPS from a vetted public address; no redirects, bounded size and time. */
export const fetchClientMetadataDocument: MetadataFetcher = async (url) => {
  const addresses = await lookup(url.hostname, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some((entry) => isNonPublicAddress(entry.address))) {
    throw safeError("INVALID_CLIENT", "Client metadata host does not resolve to a public address");
  }
  const target = addresses.at(0);
  if (!target) {
    throw safeError("INVALID_CLIENT", "Client metadata host did not resolve");
  }
  const pinned: LookupFunction = (_hostname, options, callback) => {
    if (options.all) {
      callback(null, [{ address: target.address, family: target.family }]);
    } else {
      callback(null, target.address, target.family);
    }
  };
  return new Promise<FetchedDocument>((resolve, reject) => {
    const req = request(
      {
        host: url.hostname,
        servername: url.hostname,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { Accept: "application/json", "User-Agent": "ssh-mcp-pro-oauth" },
        lookup: pinned,
        timeout: FETCH_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_DOCUMENT_BYTES) {
            req.destroy(new Error("Client metadata document is too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            contentType: res.headers["content-type"],
            cacheControl: res.headers["cache-control"],
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("Client metadata request timed out")));
    req.on("error", reject);
    req.end();
  });
};

/** Keeps CIMD clients in the client registry, refreshing them when their cache expires. */
export class ClientMetadataResolver {
  private readonly freshUntil = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<void>>();

  constructor(
    private readonly store: RemoteStore,
    private readonly audit: (event: Omit<AuditEvent, "id" | "createdAt">) => void,
    private readonly fetcher: MetadataFetcher = fetchClientMetadataDocument,
    private readonly now: () => number = Date.now,
  ) {}

  /** Make sure a URL client_id is registered from a current, valid metadata document. */
  async ensureClient(clientId: string): Promise<void> {
    if (!isMetadataClientId(clientId)) return;
    const url = metadataDocumentUrl(clientId);
    if ((this.freshUntil.get(clientId) ?? 0) > this.now() && this.store.getClient(clientId)) {
      return;
    }
    const running = this.inflight.get(clientId);
    if (running) return running;
    const task = this.refresh(clientId, url).finally(() => this.inflight.delete(clientId));
    this.inflight.set(clientId, task);
    return task;
  }

  private async refresh(clientId: string, url: URL): Promise<void> {
    let metadata: ClientMetadata;
    let lifetime: number;
    try {
      const response = await this.fetcher(url);
      if (response.status !== 200) {
        throw safeError("INVALID_CLIENT", `Client metadata request returned ${response.status}`);
      }
      if (!isJsonMediaType(response.contentType)) {
        throw safeError("INVALID_CLIENT", "Client metadata must be served as JSON");
      }
      metadata = parseClientMetadataDocument(clientId, response.body);
      lifetime = cacheSeconds(response.cacheControl);
    } catch (error) {
      this.freshUntil.delete(clientId);
      this.audit({
        eventType: "oauth_client_metadata_rejected",
        severity: "warn",
        metadata: { client_host: url.hostname },
      });
      const message =
        error && typeof error === "object" && "code" in error && "message" in error
          ? String((error as { message: unknown }).message)
          : "Client metadata document could not be fetched";
      throw safeError("INVALID_CLIENT", message);
    }
    const existing = this.store.getClient(clientId);
    if (existing) {
      this.store.updateClientRedirectUris(clientId, metadata.redirectUris);
    } else {
      this.store.insertClient({
        id: id("clirow"),
        clientId,
        clientName: metadata.clientName,
        redirectUris: metadata.redirectUris,
        grantTypes: ["authorization_code", "refresh_token"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: nowIso(),
      });
      this.audit({
        eventType: "oauth_client_metadata_registered",
        severity: "info",
        metadata: { client_host: url.hostname },
      });
    }
    this.freshUntil.set(clientId, this.now() + lifetime * 1000);
  }
}
