/**
 * Messages between the device agent and the browser extension. The native
 * messaging host relays them unchanged, so the agent, the host and the
 * extension share these definitions. This module has no imports: the
 * extension bundle includes it as-is.
 */

/** Native messaging host name registered for every supported browser. */
export const BROWSER_NATIVE_HOST_NAME = "io.github.oaslananka.ssh_mcp_pro";

/** Firefox add-on ID, fixed in the Firefox manifest. */
export const BROWSER_FIREFOX_EXTENSION_ID = "browser-control@ssh-mcp-pro";

/**
 * Chromium extension ID of development builds, derived from the public key
 * in the Chromium manifest. Store builds get their own ID, which is passed to
 * `ssh-mcp-pro-agent browser install --extension-id`.
 */
export const BROWSER_CHROMIUM_DEV_EXTENSION_ID = "fidgedfakgcpdgnmmimdiljpcfoogkhc";

export const BROWSER_PROTOCOL_VERSION = 1;

/**
 * Chromium limits a message from a native host to 1 MiB; requests stay far
 * below that. Results travel the other way, where the limit is 64 MiB, but
 * the agent forwards at most this many bytes to the control plane.
 */
export const BROWSER_MAX_RESULT_BYTES = 940_000;

export const BROWSER_OPS = [
  "tabs.list",
  "tab.screenshot",
  "page.read",
  "tab.activate",
  "tab.navigate",
  "page.click",
  "page.type",
  "page.keys",
  "page.scroll",
] as const;

export type BrowserOp = (typeof BROWSER_OPS)[number];

/** Error codes the extension reports; each is also a control-plane error code. */
export const BROWSER_ERROR_CODES = [
  "POLICY_DENIED",
  "CAPABILITY_DENIED",
  "UNSUPPORTED_PLATFORM",
  "COMMAND_TIMEOUT",
  "INTERNAL_ERROR",
] as const;

export type BrowserErrorCode = (typeof BROWSER_ERROR_CODES)[number];

export type BrowserEngine = "chromium" | "gecko";

/** First message from the extension after the host connects. */
export interface BrowserHelloMessage {
  type: "hello";
  protocol: number;
  browser: { name: string; version: string; engine: BrowserEngine };
  extension_version: string;
  paused: boolean;
}

/** Sent by the extension whenever the person pauses or resumes AI control. */
export interface BrowserStatusMessage {
  type: "status";
  paused: boolean;
}

/** Initial wire contract: authorization is not carried in operation arguments. */
export type BrowserRequestMessage = {
  type: "request";
  protocol: typeof BROWSER_PROTOCOL_VERSION;
  id: string;
} & (
  { op: "tabs.list"; args: Record<string, never> } | { op: "page.read"; args: { tab_id: number } }
);

export interface BrowserResponseMessage {
  type: "response";
  id: string;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: BrowserErrorCode; message: string };
}

export type BrowserToAgentMessage =
  BrowserHelloMessage | BrowserStatusMessage | BrowserResponseMessage;

/** First message from the native host to the agent bridge. */
export interface BrowserHostHelloMessage {
  type: "host.hello";
  token: string;
  /** Caller reported by the browser: an extension origin or add-on ID. */
  caller: string;
}

export function isBrowserErrorCode(value: unknown): value is BrowserErrorCode {
  return (BROWSER_ERROR_CODES as readonly unknown[]).includes(value);
}
