import { createSiteReview } from "./site-review.js";
import { profile } from "./store.js";
import { createChannel, identity } from "./wire.js";
import { createWorkspace, dashboard } from "./workspace.js";
import * as page from "./page-bridge.js";
import { browserUrlAllowed } from "./origins.js";
const api = globalThis.browser ?? globalThis.chrome;
const popupUrl = new URL("popup.html", import.meta.url).href;
const version = api.runtime.getManifest().version;
const seen = new Map();
const dashboardUrl = dashboard + "/dashboard";
let active,
  generation = 0,
  delay = 1000,
  retry;

globalThis.sshSiteReview = () => !!active?.review.current();
async function show(status) {
  await api.storage.session.set({ status });
  if (globalThis.sshNativeSharing?.()) return;
  await api.action.setBadgeText({
    text: status === "Connected" ? "ON" : status === "Paused" ? "II" : "",
  });
  await api.action.setBadgeBackgroundColor({
    color: status === "Connected" ? "#08755e" : "#92571c",
  });
}
function stop() {
  generation++;
  clearTimeout(retry);
  const previous = active;
  active = null;
  previous?.review.cancel();
  previous?.workspace.stop();
  clearInterval(previous?.timer);
  previous?.socket.close();
}
function reconnect() {
  stop();
  void show("Reconnecting");
  retry = setTimeout(() => void connect(), delay);
  delay = Math.min(delay * 2, 30000);
}
async function connect() {
  if (active) return;
  const epoch = ++generation;
  try {
    const pair = await profile();
    const { paused } = await api.storage.local.get("paused");
    if (epoch !== generation) return;
    if (!pair || pair.pending) return show("Not paired");
    if (paused) return show("Paused");
    const url = new URL(pair.wsPath, dashboard);
    if (url.origin !== dashboard || url.username || url.password) throw Error("Invalid endpoint");
    url.protocol = "wss:";
    const review = createSiteReview(
      async (visible) => {
        if (epoch !== generation || globalThis.sshNativeSharing?.()) return;
        await api.action.setBadgeText({ text: visible ? "?" : "ON" });
      },
      (msg) => socket.send(JSON.stringify(msg)),
    );
    const workspace = createWorkspace(api, page, browserUrlAllowed, review.request);
    const channel = await createChannel(pair, version, workspace, seen);
    if (epoch !== generation) return;
    const socket = new WebSocket(url.href);
    const current = { socket, workspace, review, alive: Date.now(), ready: false };
    active = current;
    void show("Connecting");
    current.timer = setInterval(() => {
      if (Date.now() - current.alive > 45000 || !current.ready) return socket.close();
      if (socket.readyState === WebSocket.OPEN)
        socket.send(JSON.stringify({ type: "browser.ping" }));
    }, 20000);
    socket.onopen = async () => {
      try {
        const hello = await channel.hello();
        if (active === current) socket.send(JSON.stringify(hello));
      } catch {
        socket.close();
      }
    };
    let queue = Promise.resolve();
    socket.onmessage = (event) => {
      if (active !== current) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
        // Heartbeats and signed permission decisions must not queue behind the waiting tab.
        if (msg.type === "browser.pong") {
          current.alive = Date.now();
          return;
        }
        if (msg.type === "browser.site.decision") {
          void channel
            .verifyDecision(msg)
            .then(review.finish)
            .catch(() => socket.close());
          return;
        }
        if (msg.type === "policy.update" || msg.type === "error") review.cancel();
      } catch {
        socket.close();
        return;
      }
      // Do not inherit a site permission granted while a different action was queued.
      const round = review.round();
      queue = queue
        .then(async () => {
          if (active !== current) return;
          if (msg.type === "error" && msg.code === "AGENT_NOT_FOUND") {
            stop();
            await api.storage.local.set({ paused: true });
            return show("Revoked");
          }
          const reply = await channel.handle(msg, round === null || round !== review.round());
          if (active !== current) return;
          current.alive = Date.now();
          if (reply) socket.send(JSON.stringify(reply));
          if (reply?.type === "policy.applied") {
            delay = 1000;
            current.ready = true;
            await show("Connected");
          }
        })
        .catch(() => socket.close());
    };
    socket.onclose = () => {
      if (active === current) reconnect();
    };
    socket.onerror = () => socket.close();
  } catch {
    if (epoch === generation) reconnect();
  }
}

async function startPairing() {
  const existing = await profile();
  if (existing?.pending) await profile(null);
  else if (existing) throw Error("Already connected");
  const tab = await api.tabs.create({ url: "about:blank" });
  await api.storage.session.set({ pairing: { id: tab.id, until: Date.now() + 300000 } });
  await api.tabs.update(tab.id, { url: dashboardUrl });
}
async function acceptPairing(message, sender) {
  const { pairing } = await api.storage.session.get("pairing");
  if (
    !pairing ||
    sender.tab?.id !== pairing.id ||
    sender.frameId !== 0 ||
    pairing.until < Date.now() ||
    sender.url?.split(/[?#]/u)[0] !== dashboardUrl ||
    (await profile())
  )
    return;
  if (message.type === "pending") return true;
  if (message.type === "identity") {
    const key = await identity();
    await profile({ ...key, pending: true, tabId: pairing.id, until: pairing.until });
    return key.publicKey;
  }
}
async function finish(message, sender) {
  const pending = await profile();
  if (
    !pending?.pending ||
    pending.tabId !== sender.tab?.id ||
    sender.frameId !== 0 ||
    sender.url?.split(/[?#]/u)[0] !== dashboardUrl
  )
    return false;
  if (message.type === "failed" || pending.until < Date.now()) {
    await profile(null);
    return false;
  }
  const { agentId, alias, serverKey, wsPath } = message.data;
  if (
    !/^agt_browser_[a-f0-9]{32}$/u.test(agentId) ||
    typeof serverKey !== "string" ||
    typeof wsPath !== "string" ||
    !wsPath.startsWith("/")
  )
    throw Error("Invalid pairing");
  await profile({ privateKey: pending.privateKey, agentId, alias, serverKey, wsPath });
  await api.storage.session.remove("pairing");
  await api.storage.local.set({ alias, paused: false, sites: [] });
  await connect();
  return true;
}
async function handle(message, sender) {
  if (sender.id !== api.runtime.id) return;
  if (sender.url === popupUrl) {
    if (message.type === "siteRequest") return active?.review.current();
    if (message.type === "siteResponse")
      return active?.review.respond(message.id, message.granted === true);
    if (message.type === "pair") return startPairing();
    if (message.type === "disconnect") {
      stop();
      await profile(null);
      seen.clear();
      await api.storage.local.remove(["alias", "paused", "sites"]);
      await api.storage.session.remove(["status", "pairing", "requested"]);
      return show("Not paired");
    }
    if (message.type === "refresh") {
      stop();
      return connect();
    }
    return;
  }
  if (["finish", "failed"].includes(message.type)) return finish(message, sender);
  return acceptPairing(message, sender);
}
api.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.url !== popupUrl && sender.url?.split(/[?#]/u)[0] !== dashboardUrl) return false;
  handle(message, sender).then(
    (value) => respond(value ?? null),
    () => respond(null),
  );
  return true;
});
api.tabs.onRemoved.addListener((id) => active?.workspace.forget(id));
api.tabs.onUpdated.addListener((id, change, tab) => active?.workspace.changed(id, change, tab));
api.permissions.onRemoved.addListener(async () => {
  stop();
  const { sites = [] } = await api.storage.local.get("sites");
  const retained = [];
  for (const site of sites)
    if (await api.permissions.contains({ origins: [site + "/*"] })) retained.push(site);
  await api.storage.local.set({ sites: retained });
  await connect();
});
api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "connection" && !active) void connect();
});
void api.alarms.create("connection", { periodInMinutes: 1 });
void connect();
