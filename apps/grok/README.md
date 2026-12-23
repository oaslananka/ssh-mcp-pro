# SSH MCP Pro for Grok, Grok Bot and Cursor

The marketplace package lives in [plugin/](plugin/). It points at the hosted MCP server `https://ssh-mcp-pro.oaslananka.dev/mcp` and includes a read-only device-status skill plus a square logo.

Submit the public repository or MCP URL at [grok.com/marketplace/submit-a-plugin](https://grok.com/marketplace/submit-a-plugin). As of 23 December 2026 the form lists Grok Bot and Cursor; Grok itself is marked coming soon. A Grok Build catalog entry can also be proposed to [xai-org/plugin-marketplace](https://github.com/xai-org/plugin-marketplace) with a pinned commit SHA.

Validate the package with `pnpm run validate:grok-plugin`. Keep `publishReady` unset until a marketplace listing is actually accepted.
