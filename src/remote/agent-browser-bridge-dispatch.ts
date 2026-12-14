import { randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import { encodeNativeMessage } from "./browser-native-framing.js";
import {
  BROWSER_MAX_RESULT_BYTES,
  BROWSER_PROTOCOL_VERSION,
  isBrowserErrorCode,
  type BrowserErrorCode,
  type BrowserOp,
} from "./browser-protocol.js";
import type { ExecResult } from "./agent-command-runner.js";
import type { ActionRequestEnvelope, AgentPolicy, BrowserToolName } from "./types.js";

export interface BrowserDispatchOutcome {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: BrowserErrorCode; message: string };
}

interface ConnectedExtension {
  socket: Socket;
  caller: string;
  browserName: string;
  paused: boolean;
}

interface PendingBrowserRequest {
  readonly socket: Socket;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (outcome: BrowserDispatchOutcome) => void;
}

const TOOL_TO_OP = new Map<BrowserToolName, BrowserOp>([
  ["browser_list_tabs", "tabs.list"],
  ["browser_screenshot", "tab.screenshot"],
  ["browser_read_page", "page.read"],
  ["browser_activate_tab", "tab.activate"],
  ["browser_navigate", "tab.navigate"],
  ["browser_click", "page.click"],
  ["browser_type", "page.type"],
  ["browser_press_keys", "page.keys"],
  ["browser_scroll", "page.scroll"],
]);

const STRIPPED_BROWSER_ARGS = new Set([
  "agent_id_or_alias",
  "connection_id",
  "grant_revision",
  // Never forward model-supplied approval booleans to the extension.
  "allow_submit",
  "approved",
  "auto_approve",
]);

const MAX_IN_FLIGHT = 8;

function sanitizeBrowserArgs(
  tool: BrowserToolName,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const entries = Object.entries(args).filter(([key]) => !STRIPPED_BROWSER_ARGS.has(key));
  const clean = Object.fromEntries(entries);
  if (tool === "browser_list_tabs") {
    return typeof clean.browser === "string" ? { browser: clean.browser } : {};
  }
  return clean;
}

export async function executeBrowserAction(
  action: ActionRequestEnvelope,
  maxActionTimeoutSeconds: number,
  dispatch?: (action: ActionRequestEnvelope, timeoutMs: number) => Promise<BrowserDispatchOutcome>,
): Promise<ExecResult> {
  if (!dispatch || !action.connection_id) {
    throw Object.assign(new Error("Browser bridge is not available on this device"), {
      code: "UNSUPPORTED_PLATFORM" as const,
    });
  }
  const timeoutMs = Math.min(maxActionTimeoutSeconds, 30) * 1000;
  const outcome = await dispatch(action, timeoutMs);
  if (!outcome.ok || !outcome.result) {
    throw Object.assign(new Error(outcome.error?.message ?? "Browser action denied"), {
      code: outcome.error?.code ?? "POLICY_DENIED",
    });
  }
  const stdout = JSON.stringify(outcome.result);
  if (Buffer.byteLength(stdout, "utf8") > BROWSER_MAX_RESULT_BYTES) {
    throw Object.assign(new Error("Browser result exceeds the transfer limit"), {
      code: "OUTPUT_TRUNCATED" as const,
    });
  }
  return { exitCode: 0, stdout, stderr: "", truncated: false };
}

/**
 * Authenticated bidirectional dispatcher between the device agent and connected
 * native-host/MV3-extension sockets. Enforces replay-safe request IDs, bounded
 * timeouts, max result bytes, pause/disconnect fail-closed, and live revocation.
 */
export class BrowserBridgeDispatcher {
  private readonly extensions = new Map<Socket, ConnectedExtension>();
  private readonly pending = new Map<string, PendingBrowserRequest>();

  registerSocket(socket: Socket, caller: string): void {
    this.extensions.set(socket, { socket, caller, browserName: "default", paused: true });
    socket.once("close", () => {
      this.unregisterSocket(socket);
    });
  }

  unregisterSocket(socket: Socket): void {
    this.extensions.delete(socket);
    for (const [id, item] of this.pending.entries()) {
      if (item.socket === socket) {
        this.pending.delete(id);
        clearTimeout(item.timer);
        item.resolve({
          ok: false,
          error: { code: "POLICY_DENIED", message: "Browser extension disconnected" },
        });
      }
    }
  }

  handleClientMessage(socket: Socket, message: Record<string, unknown>): boolean {
    const ext = this.extensions.get(socket);
    if (!ext) return false;
    if (message.type === "hello") return this.handleHello(ext, message);
    if (message.type === "status" && typeof message.paused === "boolean") {
      ext.paused = message.paused;
      if (ext.paused) this.abortForSocket(socket, "Browser sharing is paused locally");
      return true;
    }
    if (message.type === "response" && typeof message.id === "string") {
      return this.handleResponse(socket, message);
    }
    return false;
  }

  private handleHello(ext: ConnectedExtension, message: Record<string, unknown>): boolean {
    const browser = message.browser as Record<string, unknown> | undefined;
    if (typeof browser?.name === "string" && browser.name.length > 0 && browser.name.length <= 64) {
      ext.browserName = browser.name.toLowerCase();
    }
    if (typeof message.paused === "boolean") ext.paused = message.paused;
    return true;
  }

  private handleResponse(socket: Socket, message: Record<string, unknown>): boolean {
    const id = message.id as string;
    const item = this.pending.get(id);
    if (item?.socket !== socket) return true;
    this.pending.delete(id);
    clearTimeout(item.timer);
    const serialized = JSON.stringify(message.result ?? {});
    if (Buffer.byteLength(serialized, "utf8") > BROWSER_MAX_RESULT_BYTES) {
      item.resolve({
        ok: false,
        error: { code: "POLICY_DENIED", message: "Browser response exceeded size limit" },
      });
      return true;
    }
    if (
      message.ok === true &&
      message.result &&
      typeof message.result === "object" &&
      !Array.isArray(message.result)
    ) {
      item.resolve({ ok: true, result: message.result as Record<string, unknown> });
      return true;
    }
    const err = message.error as Record<string, unknown> | undefined;
    const code = isBrowserErrorCode(err?.code) ? err.code : "POLICY_DENIED";
    const text =
      typeof err?.message === "string" && err.message.length <= 240
        ? err.message
        : "Browser request denied";
    item.resolve({ ok: false, error: { code, message: text } });
    return true;
  }

  /** Broadcast live revocation to every connected extension and abort pending calls. */
  revokeAll(reason: string): void {
    const frame = encodeNativeMessage({
      type: "bridge.revoke",
      protocol: BROWSER_PROTOCOL_VERSION,
      reason: reason.slice(0, 120),
    });
    for (const { socket } of this.extensions.values()) {
      try {
        socket.write(frame);
      } catch {
        /* closing */
      }
      this.abortForSocket(socket, reason);
    }
  }

  private abortForSocket(socket: Socket, message: string): void {
    for (const [id, item] of this.pending.entries()) {
      if (item.socket === socket) {
        this.pending.delete(id);
        clearTimeout(item.timer);
        item.resolve({ ok: false, error: { code: "POLICY_DENIED", message } });
      }
    }
  }

  private selectTarget(requestedBrowser?: unknown): ConnectedExtension | undefined {
    const wanted =
      typeof requestedBrowser === "string" && requestedBrowser.trim().length > 0
        ? requestedBrowser.trim().toLowerCase()
        : undefined;
    for (const ext of this.extensions.values()) {
      if (ext.paused) continue;
      if (!wanted || ext.browserName === wanted || ext.browserName === "default") return ext;
    }
    return undefined;
  }

  dispatch(
    action: ActionRequestEnvelope,
    policy: AgentPolicy,
    timeoutMs: number,
  ): Promise<BrowserDispatchOutcome> {
    const op = TOOL_TO_OP.get(action.tool as BrowserToolName);
    if (!op || !action.connection_id) {
      return Promise.resolve({
        ok: false,
        error: { code: "POLICY_DENIED", message: "Invalid browser action" },
      });
    }
    if (this.pending.size >= MAX_IN_FLIGHT) {
      return Promise.resolve({
        ok: false,
        error: { code: "POLICY_DENIED", message: "Too many concurrent browser requests" },
      });
    }
    const target = this.selectTarget(action.args.browser);
    if (!target) {
      return Promise.resolve({
        ok: false,
        error: {
          code: "POLICY_DENIED",
          message: "No active, unpaused browser sharing session is connected",
        },
      });
    }
    const id = `brq_${randomBytes(12).toString("hex")}`;
    const payload = {
      type: "request",
      protocol: BROWSER_PROTOCOL_VERSION,
      id,
      op,
      args: sanitizeBrowserArgs(action.tool as BrowserToolName, action.args),
      authority: {
        connection_id: action.connection_id,
        grant_revision: action.grant_revision ?? 0,
        policy_version: policy.version,
        can_read: policy.capabilities["browser.read"] === true,
        can_control: policy.capabilities["browser.control"] === true,
        allowed_origins: policy.allowBrowserOrigins ?? [],
      },
    };
    const boundedTimeout = Math.max(1_000, Math.min(timeoutMs, 30_000));
    return new Promise<BrowserDispatchOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({
          ok: false,
          error: { code: "COMMAND_TIMEOUT", message: "Browser operation timed out" },
        });
      }, boundedTimeout);
      this.pending.set(id, { socket: target.socket, timer, resolve });
      try {
        target.socket.write(encodeNativeMessage(payload));
      } catch {
        this.pending.delete(id);
        clearTimeout(timer);
        resolve({
          ok: false,
          error: {
            code: "POLICY_DENIED",
            message: "Could not deliver request to browser extension",
          },
        });
      }
    });
  }
}
