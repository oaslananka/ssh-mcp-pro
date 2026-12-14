import {
  browserBridgePermitted,
  startBrowserLocalBridge,
  type BrowserLocalBridge,
} from "./agent-browser-local-bridge.js";
import type { AgentActivityLog } from "./agent-activity-log.js";
import type { AgentPolicy } from "./types.js";

/** Lifecycle owner for a status-only native bridge bound to signed agent readiness. */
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
    if (!this.connected || !browserBridgePermitted(this.policy()) || this.bridge || this.pending)
      return;
    const generation = this.epoch;
    this.pending = startBrowserLocalBridge(this.configFile)
      .then((bridge) => {
        if (generation !== this.epoch || !this.connected) {
          this.retired.push(bridge.close().catch(() => {}));
          return;
        }
        this.bridge = bridge;
        this.activity.event(
          "ok",
          "browser_bridge_ready",
          "Private browser bridge ready; actions unavailable.",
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

  /** Applied policy update or network disconnect always invalidates local status. */
  revoke(): void {
    this.connected = false;
    this.epoch++;
    if (this.bridge) {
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
