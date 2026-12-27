import { safeError } from "./http-util.js";
import type { RemoteStore } from "./store.js";
import type { RemoteAgentRecord, RemoteConfig } from "./types.js";

/** What the billing service says about one account. The numbers are managed there, never here. */
export interface AccountPlan {
  tier: "free" | "pro";
  deviceLimit: number;
  expiresAt: string | null;
  /** The buyer cancelled: the plan ends at expiresAt instead of renewing. */
  cancelled: boolean;
  /** Device limit after an upgrade; null while no upgrade can be bought. */
  upgradeLimit: number | null;
}

interface CachedPlan {
  plan: AccountPlan | undefined;
  refreshAfter: number;
  /** When the service last confirmed this plan. */
  confirmedAt: number;
  /** Until then a purchase or cancellation may arrive, so answers are kept only briefly. */
  changingUntil: number;
}

const FRESH_MS = 60_000;
const RETRY_MS = 15_000;
const CHANGING_MS = 3_600_000;
const CHANGING_FRESH_MS = 5_000;
/** Keep the last confirmed plan this long while the billing service cannot be reached. */
const STALE_MS = 72 * 3_600_000;
const TIMEOUT_MS = 4_000;
const MAX_CACHED_PLANS = 5_000;

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** A limit of zero means the product is not set up yet, so no plan applies. */
function parsePlan(body: Record<string, unknown>): AccountPlan | undefined {
  if (body.tier !== "free" && body.tier !== "pro") throw new Error("Unexpected billing answer");
  const deviceLimit = positiveInteger(body.limit);
  if (deviceLimit === null) return undefined;
  const upgradeLimit = positiveInteger(body.upgrade_limit);
  return {
    tier: body.tier,
    deviceLimit,
    expiresAt: typeof body.expires_at === "string" ? body.expires_at : null,
    cancelled: body.tier === "pro" && body.cancelled === true,
    upgradeLimit:
      body.tier === "free" && upgradeLimit !== null && upgradeLimit > deviceLimit
        ? upgradeLimit
        : null,
  };
}

/** Only the payment provider's own pages may be opened from a billing answer. */
function paymentPageUrl(value: unknown): string {
  try {
    const url = new URL(String(value));
    const trustedHost = url.hostname === "polar.sh" || url.hostname.endsWith(".polar.sh");
    if (url.protocol === "https:" && trustedHost && !url.username && !url.password) return url.href;
  } catch {
    // Fall through to the shared error.
  }
  throw new Error("Unexpected payment page address");
}

/**
 * Client for the central billing service. Without BILLING_SERVICE_URL and
 * BILLING_SERVICE_TOKEN, as in every self-hosted installation, there are no plans
 * and no limits. An unreachable service never blocks an account.
 */
export class AccountPlans {
  private readonly cache = new Map<string, CachedPlan>();

  constructor(
    private readonly config: Pick<
      RemoteConfig,
      "billingServiceUrl" | "billingServiceToken" | "billingOwnersOnly"
    >,
    private readonly request: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  get enabled(): boolean {
    return Boolean(this.config.billingServiceUrl && this.config.billingServiceToken);
  }

  /** During the trial phase only service owners see plans and the payment page. */
  get ownersOnly(): boolean {
    return this.config.billingOwnersOnly === true;
  }

  /** The plan of an account that does not own the service: none during the trial phase. */
  async forCustomer(userId: string): Promise<AccountPlan | undefined> {
    return this.ownersOnly ? undefined : this.current(userId);
  }

  async current(userId: string): Promise<AccountPlan | undefined> {
    if (!this.enabled) return undefined;
    const cached = this.cache.get(userId);
    if (cached && this.now() < cached.refreshAfter) return cached.plan;
    try {
      const plan = parsePlan(await this.call("entitlement", userId));
      const changingUntil = this.changingUntil(userId);
      this.remember(userId, {
        plan,
        refreshAfter: this.now() + (this.now() < changingUntil ? CHANGING_FRESH_MS : FRESH_MS),
        confirmedAt: this.now(),
        changingUntil,
      });
      return plan;
    } catch {
      console.error("Billing service did not answer; keeping the last known plan");
      const usable = cached && this.now() - cached.confirmedAt < STALE_MS ? cached : undefined;
      this.remember(userId, {
        plan: usable?.plan,
        refreshAfter: this.now() + RETRY_MS,
        confirmedAt: usable?.confirmedAt ?? 0,
        changingUntil: this.changingUntil(userId),
      });
      return usable?.plan;
    }
  }

  /** Address of the provider's checkout or billing history page for this account. */
  async paymentPage(kind: "checkout" | "portal", userId: string): Promise<string> {
    try {
      return paymentPageUrl((await this.call(kind, userId)).url);
    } catch {
      throw safeError(
        "INTERNAL_ERROR",
        "Billing is not available right now. Try again later.",
        503,
      );
    } finally {
      // What is bought or cancelled there reaches the billing service a little later.
      const cached = this.cache.get(userId);
      this.remember(userId, {
        plan: cached?.plan,
        refreshAfter: 0,
        confirmedAt: cached?.confirmedAt ?? 0,
        changingUntil: this.now() + CHANGING_MS,
      });
    }
  }

  private async call(
    operation: "entitlement" | "checkout" | "portal",
    userId: string,
  ): Promise<Record<string, unknown>> {
    if (!this.enabled) throw new Error("Billing is not configured");
    const response = await this.request(
      `${this.config.billingServiceUrl}/v1/products/ssh-mcp-pro/${operation}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.billingServiceToken}`,
          "Content-Type": "application/json",
        },
        // The buyer picks the billing period on the payment page, which shows the prices.
        body: JSON.stringify({
          user_id: userId,
          ...(operation === "checkout" ? { all_plans: true } : {}),
        }),
        redirect: "error",
        signal: AbortSignal.timeout(operation === "entitlement" ? TIMEOUT_MS : TIMEOUT_MS * 3),
      },
    );
    if (!response.ok) throw new Error(`Billing service answered ${response.status}`);
    const body: unknown = await response.json();
    if (!body || typeof body !== "object") throw new Error("Unexpected billing answer");
    return body as Record<string, unknown>;
  }

  private changingUntil(userId: string): number {
    return this.cache.get(userId)?.changingUntil ?? 0;
  }

  private remember(userId: string, entry: CachedPlan): void {
    this.cache.delete(userId);
    this.cache.set(userId, entry);
    if (this.cache.size > MAX_CACHED_PLANS) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }
}

/**
 * Devices that use up a plan. Revoked devices, browser profiles and setups whose
 * one-time token has expired do not count.
 */
export function countPlanDevices(
  agents: RemoteAgentRecord[],
  setupTtlSeconds: number,
  now = Date.now(),
): number {
  return agents.filter((agent) => {
    if (agent.status === "revoked" || agent.id.startsWith("agt_browser_")) return false;
    return agent.status !== "pending" || now - Date.parse(agent.createdAt) < setupTtlSeconds * 1000;
  }).length;
}

/**
 * Applies to new devices only: a lower limit never disconnects an existing one.
 * AI apps can see this message, so it must not advertise an upgrade.
 */
export function assertRoomForDevice(
  plan: AccountPlan | undefined,
  store: Pick<RemoteStore, "listAgents">,
  userId: string,
  setupTtlSeconds: number,
  alias?: unknown,
): void {
  if (!plan) return;
  // Trying the same name again replaces the unfinished setup, so it needs no extra room.
  const name = typeof alias === "string" ? alias.trim() : "";
  const kept = store
    .listAgents(userId)
    .filter((agent) => !name || agent.status !== "pending" || agent.alias !== name);
  if (countPlanDevices(kept, setupTtlSeconds) < plan.deviceLimit) return;
  throw safeError(
    "FORBIDDEN",
    `This account can have up to ${plan.deviceLimit} device${plan.deviceLimit === 1 ? "" : "s"}. Remove a device you no longer use, or see Account in your workspace.`,
    403,
  );
}
