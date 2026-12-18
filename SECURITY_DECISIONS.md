# Security Decisions

This document records security-relevant defaults that affect SSH sessions, remote command execution, HTTP transport, and registry readiness.

## Strict Host-Key Verification

`SSH_MCP_HOST_KEY_POLICY` defaults to `strict`, using `~/.ssh/known_hosts` unless `SSH_MCP_KNOWN_HOSTS_PATH` is set. This prevents silent trust-on-first-use in production paths.

Non-loopback HTTP startup is refused unless host-key verification remains strict. The HTTP transport can be exposed to browsers or hosted clients, so allowing `insecure` there would combine remote reachability with unverifiable SSH host identity.

## Non-Loopback HTTP Restrictions

For non-loopback HTTP bindings, startup requires:

- Bearer authentication or configured OAuth.
- Explicit allowed origins.
- A stable HTTPS public URL.
- A remote-safe tool profile.
- A non-empty host allowlist.
- Strict SSH host-key verification.

These checks prevent accidentally exposing the full local SSH automation surface on a public interface. The tool-profile decision is based on the fully resolved effective tool set, including ChatGPT- or Claude-specific extensions, and uses the same canonical allowlist as profile filtering. Unknown or non-approved tools make the profile unsafe for non-loopback binding and are reported by name. Loopback bindings intentionally retain local development extensions; they do not carry the remote-safe exposure guarantee.

## Root Login And Raw Sudo

Root login is denied by default through both security config and policy config. Raw `proc_sudo` is denied by default because it can bypass higher-level idempotent package and service helpers.

Operators who need privileged work should prefer `ensure_package`, `ensure_service`, `ensure_lines_in_file`, or `patch_apply`, with `SSH_MCP_POLICY_MODE=explain` before mutation when reviewing the plan.

## Destructive Commands And Filesystem Operations

Destructive command execution and destructive filesystem operations are denied by default. Policy allowlists, path prefixes, and explicit destructive toggles are required before tools such as `fs_rmrf` can remove remote paths.

## Remote Agent WebSocket Boundary

The internet-facing agent boundary uses the maintained `ws` implementation in no-server mode rather than a project-specific frame parser. Protocol masking, fragmentation, opcode handling, UTF-8 validation, close-code validation, and control-frame validation are delegated to that implementation. Per-message compression is disabled, binary application messages are rejected, and text payloads are limited to 1 MiB.

Accepted sockets must complete `agent.hello` within 10 seconds by default. The control plane bounds accepted connections globally at 128 and per enrolled agent at 2, allowing one live agent plus one replacement candidate without permitting unbounded handshakes. Protocol pings default to 30-second intervals; the idle timeout defaults to 90 seconds and is never configured below two heartbeat intervals. Connections that do not complete a close handshake are terminated after a short grace period.

Capacity rejection, hello timeout, idle timeout, connection replacement, and disconnect events are observable through the audit store and `/readyz` connection counts. Audit metadata records fixed reason categories, configured bounds, authentication state, and numeric close codes only. Peer-provided close reasons, WebSocket payloads, signatures, and enrollment material are not retained in audit metadata.

## Remote Agent Policy Update Freshness

Signed `policy.update` envelopes are accepted only when their nonce has not been used in the current agent process, their `issued_at` value is no more than five minutes old and no more than 30 seconds in the future, the envelope and embedded policy versions match, and the version is strictly greater than the currently persisted policy version. Accepted nonces use the shared five-minute TTL window and 4096-entry cap.

The agent validates the complete update before writing config or changing the in-memory executor policy. Replays, stale/future timestamps, version mismatches, and downgrade/equal-version attempts are recorded only as fixed reason codes; policy fields, paths, capabilities, and version values are not included in the rejection log. If a process restarts after persisting an accepted update, the persisted monotonic version still rejects reuse even though the in-memory nonce window is new.

## Remote Agent Local Path Boundaries

Remote-agent `file_read`, `file_write`, and file-based `tail_logs` operations authorize both the requested path and the canonical filesystem target. Symlinks are permitted only when their resolved target remains inside an allowed path and outside every denied path; a lexically allowed link to a denied target fails closed.

Existing files are opened through a verified file handle and rechecked against their canonical target before content is read or modified. New files require an existing, authorized canonical parent directory. On Linux, creation is anchored to the verified parent directory descriptor and uses no-follow flags; on other supported platforms the implementation uses canonical-parent and post-open identity checks. These controls reduce path-replacement race windows without exposing resolved host paths in action errors.

Directory-shaped write targets are rejected rather than normalized into a different file path. File-backed log tailing uses a bounded backward scan; if discovering the requested line boundary exceeds that budget, the response remains byte-bounded and is explicitly marked truncated. Authorization failures return generic policy messages, and filesystem operation failures return generic operation messages so denied target names and contents are not reflected to the remote caller.

## Audit Redaction

`AuditLog` stores policy decisions and selected action metadata. Before retention, it calls `redactSensitiveData()` and `redactErrorMessage()` so fields matching password, private key, passphrase, sudo password, secret, token, credential, auth, API key, bearer, and PEM patterns are redacted.

## Audit Buffer Size

The in-memory audit buffer keeps 500 events by default. This bounded size avoids unbounded memory growth in stdio and local HTTP deployments while retaining recent security-relevant decisions for inspection. Deployments with compliance retention requirements should export or persist audit events; OTLP log persistence is tracked separately from this baseline.

## Token Comparison

Bearer token comparison uses SHA-256 digests and `timingSafeEqual` through `constantTimeTokenEquals()`. Remote enrollment token validation also compares fixed-length hashes with `timingSafeEqual`. This avoids leaking token equality information through variable-time string comparison.

## CodeQL Agent Bootstrap Findings

CodeQL alerts #2, #4, #5, and #6 are documented false positives for the remote agent bootstrap flow. They are tracked by CodeQL as `js/http-to-file-access` / `js/file-access-to-http` because the agent writes enrollment data to its local config file and later uses that config to connect to the control plane.

The flow is intentional:

- `ssh-mcp-pro-agent enroll` requires an explicit `--server` URL and one-time enrollment token from the operator.
- Enrollment writes only to `SSHAUTOMATOR_AGENT_CONFIG` or `~/.sshautomator/agent.json` with file mode `0600`.
- Server response fields are validated with `requireString()` and `parseAgentPolicy()` before persistence.
- The agent private key is generated locally and is not received from the network.
- `ssh-mcp-pro-agent run` connects only to the enrolled `websocketUrl` from that config and sends signed agent envelopes to the configured control plane.
- The private key remains local; outbound payloads contain signed metadata, policy-limited capabilities, and policy-controlled action results.

These findings are dismissed individually with a false-positive rationale. No broad CodeQL suppression is used.

### CodeQL #156: required signed agent hello

CodeQL alert #156 (`js/file-access-to-http`) traces the locally stored agent
configuration through the signed `agent.hello` WebSocket send. This is
**intentional authenticated protocol traffic**, not an arbitrary upload of
the configuration file. The message contains the agent ID, capability names,
version, host metadata, nonce, timestamp, and Ed25519 signature. It does
**not** include the saved private key or enrollment token.

As defense in depth, enrollment and subsequent agent startup now check that
the WebSocket destination has the **same host and port** as the explicitly
enrolled HTTP(S) server, uses the matching WS(S) transport without a downgrade,
and contains no URL credentials, query, or fragment. Configured custom
WebSocket paths still work. Mismatched enrollment responses are rejected
without saving a config; modified saved destinations are rejected before
connecting. Do not suppress this rule globally or weaken legitimate signed
hello delivery to silence taint analysis.


## Other CodeQL False-Positive Dispositions

- **`js/file-access-to-http` in `src/remote/agent-cli.ts` (alerts #214, #217)**: the two `ws.send` calls for the signed `agent.hello` and the signed policy acknowledgement, validated against strict outbound schemas before transmission. The hello constrains the local identifier, and the acknowledgement uses the verified challenge identity and a positive safe integer for the locally applied version. They are the same intentional authenticated protocol traffic as alert #156 above: the agent ID, capability names, version, host metadata, nonce, policy version and digest, and an Ed25519 signature. The saved private key is used only to sign and is never sent, and the destination is checked to match the enrolled server before connecting. Do not weaken signed delivery to silence taint analysis.
- **`js/file-access-to-http` in `scripts/check-dependency-freshness.mjs` (`fetchJson`)**: annotated in-code with `codeql[js/file-access-to-http]`. Every URL reaching `fetch()` is either a hardcoded constant or built by `registryPackageUrl()`, which validates the package name against `assertNpmPackageName()` before use; names originate from this repository's own `package.json`, not external input.
- **`js/indirect-command-line-injection` in `scripts/lib/command.mjs` (`capture`, `run`)**: annotated in-code with `codeql[js/indirect-command-line-injection]` at both `spawnSync` call sites. This is a build/CI-only helper imported by internal maintenance scripts; it is not reachable from the shipped MCP server's runtime attack surface, and the Windows `cmd.exe` shim path quotes every argument via `quoteWindowsCommandArg()` before constructing the command line.

## Clear-Text Logging Fix (CodeQL Alert #1)

`scripts/start-chatgpt-http.mjs` previously logged `toolProfile`, `authMode`, and `allowedHosts.length` directly, all derived from `process.env`. CodeQL's `js/clear-text-logging` flagged this because the values were tainted by the environment, even though none of what was printed was itself secret (profile name, auth mode, and a count, not the URL or token values, which the code already deliberately avoids logging). Fixed by deriving the logged values from already-validated enum comparisons (`toolProfile === "chatgpt"`, `authMode === "bearer" || authMode === "oauth"`) instead of interpolating the environment-sourced strings directly, which both satisfies the analysis and keeps the log output equally informative.
