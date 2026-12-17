import { site } from "./workspace.js";
const api = globalThis.browser ?? globalThis.chrome;
const el = (id) => document.getElementById(id);
const send = (type) => api.runtime.sendMessage({ type });
const perm = (origin) => ({ origins: [origin + "/*"] });
const { alias, paused, sites = [] } = await api.storage.local.get(["alias", "paused", "sites"]);
el("welcome").hidden = !!alias;
el("controls").hidden = !alias;
el("forget").hidden = !alias;
el("alias").textContent = alias || "Browser workspace";
const nativeLink = el("nativeLink");
nativeLink.hidden = location.pathname !== "/direct/popup.html";
function status() {
  return api.storage.session.get("status").then(
    (data) => {
      el("status").textContent = paused ? "Paused" : (data.status ?? "Not paired");
    },
    () => {
      el("status").textContent = "Unavailable";
    },
  );
}
api.storage.onChanged.addListener(() => void status());
await status();
function failed() {
  el("status").textContent = "Action failed. Reopen the extension to check access.";
}
el("connect").onclick = () => send("pair").catch(failed);
el("pause").textContent = paused ? "Resume access" : "Pause access";
el("pause").onclick = () =>
  api.storage.local
    .set({ paused: !paused })
    .then(() => send("refresh"))
    .then(() => location.reload())
    .catch(failed);
el("forget").onclick = () => {
  if (
    !confirm(
      "Disconnect this profile and remove local site permissions? Remove its device record in the dashboard.",
    )
  )
    return;
  return send("disconnect")
    .then(() => Promise.all(sites.map((origin) => api.permissions.remove(perm(origin)))))
    .then(() => location.reload())
    .catch(failed);
};
function change(origin, enable) {
  const list = enable ? [...new Set([...sites, origin])] : sites.filter((s) => s !== origin);
  return api.storage.local
    .set({ sites: list })
    .then(() => (enable ? undefined : api.permissions.remove(perm(origin))))
    .then(() => location.reload())
    .catch(() => {
      el("feedback").textContent = "Review site access in browser settings.";
    });
}
for (const origin of sites) {
  const li = document.createElement("li");
  li.textContent = new URL(origin).host;
  const button = document.createElement("button");
  button.textContent = "Remove";
  button.onclick = () => change(origin, false);
  li.append(button);
  el("sites").append(li);
}
function clearRequest() {
  return api.storage.session.remove("requested").then(() => send("updateBadge"));
}
function allow(origin) {
  return api.permissions
    .request(perm(origin))
    .then((granted) => {
      if (!granted) {
        el("feedback").textContent = "Site access was not granted.";
        return;
      }
      return clearRequest().then(() => change(origin, true));
    })
    .catch(() => {
      el("feedback").textContent = "Could not grant access. Check browser site settings.";
    });
}
if (alias) {
  const { requested } = await api.storage.session.get("requested");
  if (requested && !paused && !sites.includes(requested)) {
    const origin = site(requested);
    el("request").hidden = false;
    el("requested").textContent = "Always allow " + new URL(origin).host;
    el("requested").onclick = () => allow(origin);
    el("dismiss").onclick = () =>
      clearRequest()
        .then(() => location.reload())
        .catch(failed);
  }
  const button = el("allow");
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    const origin = site(tab.url);
    const already = sites.includes(origin);
    button.disabled = already || paused;
    button.textContent = (already ? "Allowed · " : "Always allow ") + new URL(origin).hostname;
    button.hidden = requested === origin && !already;
    button.onclick = () => allow(origin);
  } catch {
    button.disabled = true;
    button.textContent = "Open an HTTPS site to allow it";
  }
}
