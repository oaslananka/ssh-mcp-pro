# MCP protocol compatibility (2026-07-28)

This repository uses the official TypeScript v2 MCP SDK. The canonical SSH tool registry and policy checks are shared across the modern and legacy protocol eras; there is no second domain, gateway, or server deployment.

## Supported paths

- **stdio**: `serveStdio` negotiates the 2026-07-28 era and preserves the 2025 `initialize` handshake for legacy clients.
- **Standard `/mcp` HTTP**: the SDK's `createMcpHandler` handles modern per-request traffic. The existing session registry and Node Streamable HTTP transport still handle legacy sessionful traffic, selected using the SDK's `isLegacyRequest` classifier.
- **Legacy SSE**: the optional `/sse` and `/messages` endpoints use the official `server-legacy` compatibility transport. The HTTP+SSE bridge is deprecated and remains disabled by default. Enabled listeners warn at startup; use the [migration guide](../../MIGRATION.md#migrate-legacy-httpsse-clients-to-streamable-http). Do not remove it without a documented client compatibility decision and major-version notice. Streamable HTTP and stdio are unaffected.
- **Remote-agent control plane**: when its MCP routing is enabled, the distinct authenticated endpoint now serves the 2026-07-28 protocol through the official `createMcpHandler` and preserves its earlier 2025 `initialize` contract for legacy clients. Every incoming request must pass JWT validation before either era is routed; the per-request modern handler is created only with that principal's capability-filtered tool descriptors. This endpoint never falls back to the standard SSH MCP tool registry or another user's agent inventory. Official SDK clients with `versionNegotiation: { mode: "auto" }` select modern, pinned 2026 clients succeed, and explicitly legacy clients continue to work. See `test/integration/remote-mcp-auth-boundary.integration.test.ts` for real HTTP acceptance.

## Security and operation

The existing HTTP router enforces authentication, origin policy, request-size limits, and public-boundary controls before dispatching either protocol era. The remote authorization server also includes the RFC 9207 issuer parameter on authorization-code redirects and advertises issuer-identification support in OAuth metadata. The modern SDK supplies header/body consistency validation, protocol discovery, default private/no-cache hints, and 2026 transport behavior. Do not use user-provided MCP metadata to authorize SSH host access; the existing authenticated identity and host policy remain authoritative.

Tool names, input parameters and capability requirements remain stable across the protocol eras. Hosted and SSH descriptors are checked against JSON Schema 2020-12. A remote device inspection can be read-only while still being open-world; local inventory reads are closed-world. Mutating tools use conservative retry and destructive hints. Annotations describe risk to clients, not permission to execute.

Scope-dependent hosted discovery advertises the SDK's zero TTL and private cache scope. Both hosted eras return HTTP `Cache-Control: no-store` to protect discovery and account-specific tool results from intermediary caching. Keep the SDK's standard request-header validation; do not advertise custom `x-mcp-header` parameters without an actual routing requirement.

JWT validation requires the expected issuer and MCP resource audience, including when the signature is valid. DCR remains available for existing clients with registered redirect URIs and PKCE. Existing issuer and audience checks remain mandatory.

The authorization server also supports Client ID Metadata Documents (CIMD) and advertises `client_id_metadata_document_supported: true`. When `/oauth/authorize` receives an `https` `client_id`, `src/remote/oauth-client-metadata.ts` handles it as follows:

- The URL must use `https`, a host name (not an IP literal), the default port and a path, with no credentials or fragment.
- The document is fetched only from public addresses. Every resolved address is checked against private, loopback, link-local and reserved ranges, and the connection is pinned to the checked address to prevent DNS rebinding.
- Redirects are not followed. The response must be JSON, at most 10 KiB, and arrive within 5 seconds.
- The document's `client_id` must equal the URL exactly. It must include `client_name` and 1 to 20 `https` or loopback `redirect_uris`. Only public clients (`token_endpoint_auth_method: none`) are accepted.
- The validated client is stored in the normal client registry, so codes, refresh tokens and AI connections work unchanged.
- The cache follows `Cache-Control`, clamped to 5 minutes to 24 hours. Once the cache expires, the document is fetched again and the stored redirect URIs are updated. A failed fetch fails closed and is audited with the client host only.
- The consent screen shows the client name and the host that published its identity. It also warns when sign-in returns to a loopback address.

The SDK supports W3C trace context for modern requests. Existing OpenTelemetry is opt-in via configured OTLP export; end-to-end tracing across the hosted control plane and outbound agent is not established by protocol negotiation alone. Do not attach bearer tokens, command arguments, file contents or policy material to tracing metadata. No new exporter, custom headers, Tasks, Skills or interactive elicitation are enabled by this compatibility change.

## Acceptance

- `pnpm run check:quality`
- `pnpm run test:coverage`
- `pnpm run check:package`
- `pnpm exec vitest run --project integration test/integration/http-server-boundary.integration.test.ts`
- `pnpm exec vitest run --project unit test/unit/mcp-v2-transport.test.ts`
- `pnpm exec vitest run --project integration test/integration/remote-mcp-auth-boundary.integration.test.ts`

The standard HTTP boundary tests exercise modern SDK client discovery/tool calls, malformed modern header rejection, existing legacy session lifecycle, bearer/OAuth rejection and opt-in SSE routing. The stdio-era tests exercise both modern and legacy clients against the same tool contract. The remote-agent acceptance tests separately cover JWT-scoped modern discovery and calls, a pinned 2026 client, explicit legacy initialization, forged version headers, unauthenticated rejection and cross-tenant tool isolation. The outbound-agent integration additionally exercises independently issued OAuth tokens, scope-specific discovery, private zero-TTL responses, HTTP no-store, missing and mismatched modern headers, and rejection of prototype property names as legacy tool names.

Official migration references:

- https://ts.sdk.modelcontextprotocol.io/v2/migration/upgrade-to-v2
- https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28
- https://modelcontextprotocol.io/specification/2026-07-28
