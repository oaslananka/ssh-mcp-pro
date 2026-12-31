# OpenAI Reviewer Sandbox

The reviewer sandbox provides a dedicated username/password entry point for the OpenAI app review. It is a separate identity and data path; it is not an owner account, a general sign-up flow, or a connection to production devices.

## Configuration

Set both variables in the hosted control-plane deployment's secret configuration:

- `SSH_MCP_REVIEWER_USERNAME`: a dedicated reviewer username.
- `SSH_MCP_REVIEWER_PASSWORD_HASH`: the scrypt password hash described below.

Reviewer access stays disabled unless both values are present and the password hash has the supported format. Never commit either value, the plaintext password, or a generated credential file. Do not put reviewer credentials in issue comments, logs, source files, or Context Ledger. Provide the plaintext password only through the OpenAI Platform's secure reviewer-credentials field.

### Password hash format

The server uses Node.js built-in scrypt with fixed parameters and no additional authentication dependency. The encoded value is:

```text
scrypt$16384$8$1$<salt-base64url>$<derived-key-base64url>
```

Generate it on a trusted workstation with Python 3 (standard library only). This prompts without echoing the password, verifies it twice, and prints only the encoded hash:

```bash
python3 - <<'PY'
import base64
import getpass
import hashlib
import secrets

password = getpass.getpass("Reviewer password: ")
confirmation = getpass.getpass("Confirm reviewer password: ")
if not password or password != confirmation:
    raise SystemExit("Passwords are empty or do not match")
if len(password.encode("utf-8")) > 1024:
    raise SystemExit("Password exceeds the 1024-byte limit")
salt = secrets.token_bytes(16)
derived = hashlib.scrypt(
    password.encode("utf-8"), salt=salt, n=16384, r=8, p=1,
    dklen=64, maxmem=64 * 1024 * 1024,
)
b64url = lambda value: base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")
print(f"scrypt$16384$8$1${b64url(salt)}${b64url(derived)}")
PY
```

Keep the plaintext out of shell arguments and command history; store only the encoded hash in the deployment secret manager. Choose a unique, high-entropy password and deliver the plaintext only through the OpenAI Platform's secure reviewer-credentials field.

## Reviewer login

Use the hosted HTTPS URL:

```text
https://<control-plane-host>/oauth/reviewer/login
```

The page is English-language, labels the environment as **Review sandbox — synthetic data only**, and uses a dedicated 12-hour HttpOnly session. When opened from an OAuth consent request, successful sign-in safely returns to that same-origin consent request; external return targets are rejected. Login and logout forms use same-origin checks and one-use CSRF tokens. Five failed attempts for the same peer and username are temporarily blocked for a 15-minute window.

The reserved identity is `demo:openai-reviewer` with provider `demo`. It has no GitHub ID, Google ID, or real email address. It cannot sign in to the normal owner dashboard.

## Available MCP access

The review account is granted the public scopes the client requests (every `REMOTE_SCOPES` entry except `docker:manage`). The ChatGPT portal refuses to connect unless all requested scopes are granted, and nothing the account calls is real: MCP tools answer with synthetic samples, and the account API (`/api/agents`, enrollment tokens, policy, revoke, audit) rejects it.

With the three basic read scopes (`hosts:read agents:read status:read`), the sandbox exposes the 23 installed tools plus nine browser tools for listing, reading, activating, navigating, clicking, typing, keyboard navigation, scrolling and closing tabs. Use reviewer-linux-online with browser default and tab_id 1 for static examples. No actual browser is opened. It preserves production risk annotations and OAuth requirements. A partial grant exposes only the corresponding basic inspection tools. No scope and no sample request can authorize production dispatch.

The sample tenant contains two synthetic devices, `reviewer-linux-online` and `reviewer-linux-offline`. Every successful response includes `sample_data: true` and `source: "synthetic"`. All previews are stateless. Use the online alias, sample path `/demo/report.txt`, service `sample-api` and process ID `sample-process-1`. Commands, file contents and process input are never executed or echoed. The enrollment example cannot issue a token or open a real confirmation link.

## Disable and acceptance

Remove either reviewer environment variable and restart/redeploy the control plane to disable reviewer access. Existing reviewer authorization-code exchanges, refresh-token exchanges, and bearer-token requests then fail closed; the normal GitHub/Google login and production device flows remain independent.

## Test the isolated inspection flow

1. Use the sample sign-in and confirm the scopes the consent page lists.
2. Compare the scanned descriptors against the installed catalog before submitting. Expect additions only, no removals. Verify the review identity before consenting.
3. Inspect both sample devices and call each tool with valid example input. Confirm every result is labeled synthetic and that no production actions, enrollment, audit or agent records are touched.
4. Confirm offline status returns `AGENT_OFFLINE` and unknown devices return `AGENT_NOT_FOUND`. Verify that `/mcp` exposes the 61 reviewer catalog tools, all with synthetic results: no command runs, no input is sent and no page or screen is read. The open-ended `browser_api` and `browser_cdp` tools, the disabled `browser_screenshot` and the legacy Docker tools are not listed. `/mcp/devices` exposes exactly the 17 device tools submitted to the directories, and `/mcp/inspect` exposes at most the three read-only inspection tools (`list_hosts`, `list_agents`, `get_system_status`).
5. Test revocation in an isolated test instance. Keep the review account available for scheduled review scans.
