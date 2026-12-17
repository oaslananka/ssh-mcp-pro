import { permissionScopeKey } from "./permissions.js";

// Pending navigation lives only on this socket. Never persist the destination or replay a tool.
export function createSiteReview(notify, send) {
  let pending;
  let round = 0;
  function cancel() {
    if (!pending) return;
    const current = pending;
    pending = undefined;
    clearTimeout(current.timer);
    current.resolve(false);
  }
  function request(origin, action) {
    const expires = Math.min(Date.parse(action.deadline), Date.now() + 45000);
    if (pending || !action.site_client || !(expires > Date.now())) return false;
    round++;
    const prompt = {
      id: action.action_id,
      origin,
      expires,
      client: action.site_client,
      connection: action.connection_id.slice(-6),
    };
    const detail = {
      ...prompt,
      connectionId: action.connection_id,
      userId: action.user_id ?? "",
      scopeKey: permissionScopeKey(action),
    };
    const result = new Promise((resolve) => {
      pending = {
        prompt,
        detail,
        nonce: action.nonce,
        resolve,
        checking: false,
        timer: setTimeout(cancel, Math.max(0, expires - Date.now())),
      };
    });
    void notify(true).catch(cancel);
    return result.finally(() => notify(false));
  }
  function respond(id, granted) {
    if (!pending || pending.prompt.id !== id || pending.checking) return false;
    if (!granted || pending.prompt.expires <= Date.now()) {
      cancel();
      return false;
    }
    pending.checking = true;
    send({ type: "browser.site.check", action_id: id, nonce: pending.nonce });
    return true;
  }
  function finish(decision) {
    if (
      !pending?.checking ||
      decision.action_id !== pending.prompt.id ||
      decision.nonce !== pending.nonce
    )
      return;
    const current = pending;
    pending = undefined;
    clearTimeout(current.timer);
    current.resolve(decision.allowed === true && current.prompt.expires > Date.now());
  }
  return {
    request,
    respond,
    finish,
    cancel,
    current: () => (pending?.checking ? undefined : pending?.prompt),
    detail: () => (pending?.checking ? undefined : pending?.detail),
    round: () => (pending ? null : round),
  };
}
