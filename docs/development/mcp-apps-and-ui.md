# MCP Apps & UI Integration

This document describes how `ssh-mcp-pro` ships interactive UI through the
[MCP Apps extension](https://github.com/modelcontextprotocol/ext-apps)
(`io.modelcontextprotocol/ui`, app protocol `2026-01-26`) for ChatGPT, Claude
and other hosts that render MCP Apps.

## Shipped apps

| Resource URI | Linked tool | Needs | Purpose |
| --- | --- | --- | --- |
| `ui://ssh-mcp-pro/device-overview.html` | `list_agents` | `agents.read` | Device list with status, OS, profile and desktop badges. |
| `ui://ssh-mcp-pro/desktop-viewer.html` | `desktop_screenshot` | `desktop.view` | Screen viewer with refresh, full screen and optional control mode. |

Both are served with MIME type `text/html;profile=mcp-app`, listed by
`resources/list` only when the principal holds the capability, and read through
`resources/read`. Tools link to them with `_meta.ui.resourceUri` and
`_meta.ui.visibility: ["model", "app"]`.

Source: `src/remote/device-overview-app.ts`, `src/remote/desktop-viewer-app.ts`
and the shared bridge and styles in `src/remote/mcp-app-shared.ts`.

## Host bridge

Apps talk to the host over JSON-RPC 2.0 `postMessage`:

| Direction | Method | Use |
| --- | --- | --- |
| app → host | `ui/initialize` | Sends `appInfo`, `appCapabilities.availableDisplayModes` and `protocolVersion`; receives host capabilities and `hostContext`. |
| app → host | `ui/notifications/initialized` | Sent right after initialize; hosts may time out without it. |
| app → host | `tools/call` | Calls a server tool, for example `desktop_click` from control mode. |
| app → host | `ui/request-display-mode` | Switches between `inline` and `fullscreen`. |
| app → host | `ui/open-link` | Opens the dashboard from the device overview. |
| app → host | `ui/notifications/size-changed` | Reports content height (from a `ResizeObserver`). |
| host → app | `ui/notifications/tool-input` | Tool arguments, used to learn the device alias. |
| host → app | `ui/notifications/tool-result` | The tool result to render. |
| host → app | `ui/notifications/tool-cancelled` | The call was cancelled. |
| host → app | `ui/notifications/host-context-changed` | Theme, CSS variables, fonts, display mode, safe-area insets. |
| host → app | `ui/resource-teardown` | Request; the app answers before it is removed. |

## Theming

Apps use the standard MCP Apps CSS variables
(`--color-background-primary`, `--color-text-primary`, `--border-radius-md`,
`--font-sans`, …) with `light-dark()` fallbacks, apply `hostContext.styles`
when the host sends them, and respect `prefers-reduced-motion`.

## Security and CSP

- `_meta.ui.csp` declares empty `connectDomains` and `resourceDomains`: apps
  load no remote scripts, fonts or images and make no network calls of their
  own. Screenshots arrive as data in the tool result.
- All data goes through server tools with the same OAuth scopes, device grants
  and agent policy as direct tool calls.
- The resources use the origin of the configured public base URL for
  `_meta.ui.domain`. Verify the HTTPS origin against the existing OpenAI
  listing before rollout.

## Tool metadata

Hosted tools include a title and explicit read-only, destructive, idempotence
and open-world hints. The server advertises the OAuth scopes for each tool
in `securitySchemes` and its `_meta` mirror. Selected tools also have progress
labels. Missing OAuth scopes can return `_meta["mcp/www_authenticate"]`
with an insufficient-scope challenge. Device policy denials and synthetic
reviewer restrictions never ask the host to widen access.

## References

- MCP Apps documentation: <https://apps.extensions.modelcontextprotocol.io/>
- MCP Apps SDK and specification: <https://github.com/modelcontextprotocol/ext-apps>
- OpenAI Apps SDK: <https://developers.openai.com/apps-sdk>
- Claude MCP Apps: <https://claude.com/docs/connectors/building/mcp-apps/getting-started>
