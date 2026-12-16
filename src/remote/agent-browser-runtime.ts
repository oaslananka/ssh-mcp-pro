import {
  browserBridgePermitted,
  startBrowserLocalBridge,
  type BrowserLocalBridge,
} from "./agent-browser-local-bridge.js";
import type { BrowserDispatchOutcome } from "./agent-browser-bridge-dispatch.js";
import type { AgentActivityLog } from "./agent-activity-log.js";
import type { ActionRequestEnvelope, AgentPolicy } from "./types.js";

/** Lifecycle owner for the authenticated native browser bridge bound to signed agent readiness. */
export class AgentBrowserRuntime {
  private bridge: BrowserLocalBridge | undefined;
  private pending: Promise<void> | undefined;
  private readonly retired: Promise<void>[] = [];
  private epoch = 0;
  private connected = false;

  constructor(
    private readonly configFile: string,
    private readonly policy: () => AgentPolicy,
    private readonly activity: Pick<AgentActivityLog, "event">,
  ) {}

  verifiedReady(): void {
    this.connected = true;
    this.start();
  }

  private start(): void {
    if (
      !this.connected ||
      !browserBridgePermitted(this.policy(), process.env.SSH_MCP_AGENT_BROWSER, this.configFile) ||
      this.bridge ||
      this.pending
    ) {
      return;
    }
    const generation = this.epoch;
    this.pending = startBrowserLocalBridge(this.configFile, { enableDispatch: true })
      .then((bridge) => {
        if (generation !== this.epoch || !this.connected) {
          this.retired.push(bridge.close().catch(() => {}));
          return;
        }
        this.bridge = bridge;
        this.activity.event(
          "ok",
          "browser_bridge_ready",
          "Private browser bridge ready for locally approved sessions.",
        );
      })
      .catch(() => {
        this.activity.event(
          "warn",
          "browser_bridge_unavailable",
          "Private browser bridge could not start.",
        );
      })
      .finally(() => {
        this.pending = undefined;
      });
  }

  async dispatch(
    action: ActionRequestEnvelope,
    timeoutMs: number,
  ): Promise<BrowserDispatchOutcome> {
    const currentPolicy = this.policy();
    if (
      !this.connected ||
      !browserBridgePermitted(currentPolicy, process.env.SSH_MCP_AGENT_BROWSER, this.configFile) ||
      !this.bridge?.dispatch
    ) {
      return {
        ok: false,
        error: {
          code: "UNSUPPORTED_PLATFORM",
          message:
            "Browser bridge is not active on this device. Run ssh-mcp-pro-agent browser enable (or set SSH_MCP_AGENT_BROWSER=on) and enable browser access.",
        },
      };
    }
    return this.bridge.dispatch(action, currentPolicy, timeoutMs);
  }

  /** Applied policy update revokes active local sessions and restarts if still permitted. */
  policyUpdated(): void {
    const stillConnected = this.connected;
    this.revoke();
    if (stillConnected) {
      this.connected = true;
      this.start();
    }
  }

  /** Applied policy update or network disconnect always invalidates local browser sessions. */
  revoke(): void {
    this.connected = false;
    this.epoch++;
    if (this.bridge) {
      this.bridge.revoke?.("Agent policy updated or disconnected");
      this.retired.push(this.bridge.close().catch(() => {}));
      this.bridge = undefined;
    }
  }

  async close(): Promise<void> {
    this.revoke();
    await this.pending;
    await Promise.all(this.retired);
  }
}
