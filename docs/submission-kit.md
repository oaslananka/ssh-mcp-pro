# Marketplace submission kit

One command prepares a submission for the Claude directory, the ChatGPT plugin store and Antigravity from the manifests already in this repository. It adds no second source of truth.

```bash
pnpm run submit:kit            # build the verified ZIPs and the checklist
pnpm run submit:kit -- --live  # also check the deployed server
pnpm run submit:kit -- --check # field limits only, write nothing
```

Output goes to `artifacts/submission-kit/`: the ChatGPT, Claude and Antigravity plugin ZIPs (each verified, with its SHA-256) and `SUBMISSION.md`, a one-page checklist with the endpoints, reviewer access, the shared review test cases, where to upload each file, what to type and what is still open.

## What it checks

- **Field limits** from the portals' documentation: OpenAI display name and subtitle (30), long description (4,000), up to three default prompts of 128 characters, exactly five positive and three negative review cases; Claude name (100), one-liner (200) and listing description (2,000).
- **The deployed server** (`--live`): privacy, terms and support pages; authorization-server metadata with PKCE `S256`, client ID metadata documents and registration; protected-resource metadata and the `401` challenge for `/mcp`, `/mcp/devices` and `/mcp/inspect`; the OpenAI domain challenge route.
- **The readiness files**: every flag still `false` becomes a plain step.

A failing `ERROR` line means a portal would reject or fail to connect. `WARN` marks a step that waits on you, such as the OpenAI domain challenge.

## Use one reviewer path everywhere

Give every platform the same reviewer sign-in (`/oauth/reviewer/login`, synthetic data, read-only scopes, no MFA) and the same review test cases. The ChatGPT and Claude plugins connect to `/mcp`, so their users can grant every tool. The Claude plugin was published with that URL, and the directory refuses an update that changes it. The Claude connector submission uses `/mcp/devices`. That list is the same 17 single-operation device tools for everyone, whatever a token carries, and it never offers shell, desktop or browser control. See [openai-reviewer-sandbox.md](openai-reviewer-sandbox.md) for the account.

## Hosted MCP catalog matrix

Tool counts below are verified directly against `listRemoteToolDescriptors` in `src/remote/mcp-tools.ts`:

| Endpoint | Principal / Grant | Tool count | Notes |
| --- | --- | --- | --- |
| `/mcp/devices` | Reviewer sandbox, or a grant with file, log and service scopes | 17 | The Claude connector submission: one operation per tool, defined in `src/remote/mcp-tools-directory-catalog.ts` |
| `/mcp/devices` | View-only grant | 9 | The same list without the tools that prepare or make a change |
| `/mcp/inspect` | Any token (strictly narrowed) | 3 | `list_hosts`, `list_agents`, `get_system_status` only |
| `/mcp` | Normal account, default read-only scopes (`hosts:read agents:read status:read`) | 3 | Read-only device, host, and status inspection |
| `/mcp` | Reviewer sandbox (`demo:openai-reviewer`, all 3 read scopes) | 61 | Static synthetic samples of every tool except `browser_api`, `browser_cdp`, `browser_screenshot` and the legacy Docker tools (no live execution) |
| `/mcp` | Normal account, all public scopes, shell tools OFF | 57 | Files, services, processes, desktop, and browser tools gated by per-device policy |
| `/mcp` | Normal account, all public scopes, shell tools ON | 63 | Adds account-gated shell/root tools when explicitly enabled |

## What stays manual

Each portal has no public submission API, so these are typed by hand once: the verified publisher identity, the reviewer credentials, the demo video URL, categories and slug, and the Antigravity partner form. After the first approval most updates are automatic. OpenAI scans the server daily and applies tool changes after its checks; a Claude plugin submitted with the GitHub push webhook syncs from the repository. Only changed metadata or skills need a new upload.

See [plugin-store-requirements.md](plugin-store-requirements.md) for the vendors' sources and status.
