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
function answer(prompt, granted) {
  return api.runtime.sendMessage({ type: "siteResponse", id: prompt.id, granted });
}
async function remember(origin, prompt) {
  if (!prompt) return change(origin, true);
  const current = await send("siteRequest");
  const settings = await api.storage.local.get(["sites", "paused", "alias"]);
  if (
    current?.id !== prompt.id ||
    current.expires <= Date.now() ||
    settings.paused ||
    settings.alias !== alias
  ) {
    el("feedback").textContent = "Request expired or cancelled. Ask for a new tab.";
    return;
  }
  await api.storage.local.set({ sites: [...new Set([...(settings.sites ?? []), origin])] });
  await answer(prompt, true);
  location.reload();
}
function allow(origin, prompt) {
  return api.permissions
    .request(perm(origin))
    .then((granted) => {
      if (!granted) {
        el("feedback").textContent = "Site access was not granted.";
        if (prompt) {
          el("request").hidden = true;
          return answer(prompt, false);
        }
        return;
      }
      return remember(origin, prompt);
    })
    .catch(() => {
      el("feedback").textContent = "Could not grant access. Check browser site settings.";
    });
}
if (alias) {
  const prompt = paused ? null : await send("siteRequest");
  const requested = prompt?.origin;
  if (requested && prompt.expires > Date.now()) {
    const origin = site(requested);
    el("request").hidden = false;
    el("requester").textContent = prompt.client + " (" + prompt.connection + ") requests a new tab";
    el("requested").textContent = "Always allow " + new URL(origin).host;
    el("requested").onclick = () => allow(origin, prompt);
    el("dismiss").onclick = () =>
      answer(prompt, false)
        .then(() => location.reload())
        .catch(failed);
    setTimeout(() => {
      el("request").hidden = true;
      el("feedback").textContent = "Request expired. Ask for a new tab.";
    }, prompt.expires - Date.now());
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
