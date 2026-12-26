import type { IncomingMessage, ServerResponse } from "node:http";
import { countPlanDevices, type AccountPlans } from "./account-plans.js";
import { addNoStore } from "./http-util.js";
import { isServiceOwner } from "./service-owners.js";
import type { RemoteStore } from "./store.js";
import type { RemoteConfig, RemotePrincipal } from "./types.js";
import { jsonResponse } from "./util.js";

export interface PlanRouteDependencies {
  config: RemoteConfig;
  store: RemoteStore;
  plans: AccountPlans;
}

/**
 * The payment page adds a billing session to its return address. Nothing here needs it,
 * so it must not stay in the address bar or the browser history.
 */
export function redirectPaymentReturn(req: IncomingMessage, res: ServerResponse): boolean {
  const query = new URL(req.url ?? "/", "http://localhost").searchParams;
  if (!query.has("customer_session_token")) return false;
  res.writeHead(302, {
    Location: "/dashboard?setup=paid",
    "Referrer-Policy": "no-referrer",
    ...addNoStore(),
  });
  res.end();
  return true;
}

/**
 * Plan summary and links to the payment provider for the signed-in account. The
 * dashboard router has already validated browser mutation headers.
 */
export async function handlePlanRoute(
  deps: PlanRouteDependencies,
  principal: RemotePrincipal | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<boolean> {
  const route = `${req.method} ${pathname}`;
  const isSummary = route === "GET /api/dashboard/plan";
  const isCheckout = route === "POST /api/dashboard/plan/checkout";
  if (!isSummary && !isCheckout && route !== "POST /api/dashboard/plan/portal") return false;
  if (!principal) {
    jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
    return true;
  }
  const serviceOwner = isServiceOwner(principal);
  const plan = await (serviceOwner
    ? deps.plans.current(principal.userId)
    : deps.plans.forCustomer(principal.userId));
  if (isSummary) {
    const devicesUsed = countPlanDevices(
      deps.store.listAgents(principal.userId),
      deps.config.enrollmentTokenTtlSeconds,
    );
    const owner = serviceOwner ? { unlimited: true, ownersOnly: deps.plans.ownersOnly } : {};
    jsonResponse(
      res,
      200,
      { plan: plan ? { ...plan, devicesUsed, ...owner } : null },
      addNoStore(),
    );
    return true;
  }
  if (!plan || (isCheckout && plan.upgradeLimit === null)) {
    jsonResponse(res, 409, { error: "No upgrade is available for this account" }, addNoStore());
    return true;
  }
  const url = await deps.plans.paymentPage(isCheckout ? "checkout" : "portal", principal.userId);
  jsonResponse(res, 200, { url }, addNoStore());
  return true;
}
