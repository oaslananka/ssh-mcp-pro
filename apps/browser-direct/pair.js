function addConnections(app, apps) {
  const inherited = [];
  for (const c of apps.connections.filter((c) => c.status === "active")) {
    if (c.allDevices) inherited.push(c.clientName);
    else if (!c.profileId) app.add(new Option(c.clientName + " · " + c.id.slice(-6), c.id));
  }
  return inherited;
}
function detectBrowser(api) {
  if (api.runtime.getURL("").startsWith("moz-extension:")) return "Firefox";
  const agent = navigator.userAgent;
  if (agent.includes("Edg/")) return "Edge";
  const brands = navigator.userAgentData?.brands;
  if (
    brands?.some((b) => b.brand === "Chromium") &&
    !brands.some((b) => b.brand === "Google Chrome")
  )
    return "Chromium";
  return agent.includes("Chrome/") ? "Chrome" : "Chromium";
}
function offerDefault(modal, connections, computer, app, family) {
  const label = document.createElement("label");
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  const caption = document.createElement("span");
  label.append(checkbox, caption);
  modal.append(label);
  function reset() {
    checkbox.checked = false;
    const selected = connections.find((c) => c.id === app.value);
    label.hidden = !computer.value || !selected?.deviceIds?.includes(computer.value);
    if (!label.hidden) {
      caption.textContent = ` Use as the default ${family.selectedOptions[0].textContent} profile on ${computer.selectedOptions[0].textContent} for ${selected.clientName}. This replaces the previous default.`;
    }
  }
  for (const field of [computer, app, family]) field.addEventListener("change", reset);
  reset();
  return checkbox;
}

async function updateProfile(args) {
  try {
    const response = await fetch("/api/dashboard/browser-profile", {
      method: "PUT",
      redirect: "error",
      headers: { "Content-Type": "application/json", "X-SSH-MCP-Dashboard": "1" },
      body: JSON.stringify(args),
    });
    if (!response.ok) return false;
    const result = await response.json();
    return (
      result.browserId === args.browserId &&
      (args.action === "share"
        ? result.shared === true
        : result.computerId === args.computerId && result.family === args.family)
    );
  } catch {
    return false;
  }
}

async function shareProfile(browserId, selection) {
  const { connectionId, computerId, family, preferred } = selection;
  if (!(await updateProfile({ action: "share", browserId, connectionId })))
    return "Paired. App sharing was not confirmed. Check Connected AI Apps.";
  if (!preferred)
    return "Paired and shared. Approve sites in the extension. Browser scopes are required.";
  if (!(await updateProfile({ action: "default", browserId, connectionId, computerId, family })))
    return "Paired and shared. Check the default profile in Devices. The change was not confirmed.";
  return "Paired and shared. Default profile saved. Approve sites in the extension. Browser scopes are required.";
}

// Isolated content script on the signed-in first-party dashboard only.
(async () => {
  const api = globalThis.browser ?? globalThis.chrome;
  const send = (type, data) => api.runtime.sendMessage({ type, data });
  if (location.pathname !== "/dashboard" || window.top !== window || !(await send("pending")))
    return;
  const me = await (await fetch("/api/dashboard/me", { cache: "no-store" })).json();
  if (!me.authenticated) return;
  const [devices, apps] = await Promise.all(
    ["devices", "ai-clients"].map(async (name) => {
      const response = await fetch("/api/dashboard/" + name, { cache: "no-store" });
      if (!response.ok) throw Error("Sign in again to choose devices");
      return response.json();
    }),
  );
  const modal = document.createElement("dialog");
  modal.style.cssText =
    "border:1px solid #cedbd9;border-radius:18px;padding:24px;width:min(410px,80vw);max-height:85vh;overflow:auto;background:white;color:#152b38;font:15px/1.5 system-ui";
  function element(tag, text) {
    const el = document.createElement(tag);
    el.textContent = text;
    modal.append(el);
    return el;
  }
  element("h2", "Connect this browser");
  element(
    "p",
    "Signed in as " +
      (me.user.displayName || me.user.email) +
      ". Your AI can use signed-in accounts in new tabs on sites you approve. Use a separate browser profile to isolate accounts. You can pause access at any time.",
  );
  const family = detectBrowser(api);
  function choose(label, first) {
    const caption = element("label", label);
    const select = element("select", "");
    caption.append(select);
    select.style.cssText = "display:block;width:100%;padding:8px;margin:4px 0 10px";
    select.add(new Option(first, ""));
    return select;
  }
  const computer = choose("Group with computer", "Independent browser");
  for (const device of devices.devices) {
    if (!device.id.startsWith("agt_browser_") && ["online", "offline"].includes(device.status))
      computer.add(new Option(device.alias, device.id));
  }
  element(
    "small",
    "Grouping is a label you choose. It does not verify the computer or grant access.",
  );
  const app = choose("Share with AI connection", "No additional access");
  const inherited = addConnections(app, apps);
  if (inherited.length)
    element("p", "Existing all-device grants include this profile: " + inherited.join(", "));
  element(
    "p",
    "Approved page text, links and actions can be sent directly through SSH MCP Pro to authorized AI apps. Each app needs browser access. Manage shared AI profiles in Connected AI Apps.",
  );
  const familyChoice = choose("Browser family", family);
  for (const name of ["Chrome", "Chromium", "Edge", "Firefox"]) {
    if (name !== family) familyChoice.add(new Option(name, name));
  }
  const field = element("input", "");
  field.setAttribute("aria-label", "Browser name");
  field.value = family + " " + crypto.randomUUID().slice(0, 5);
  const suffix = field.value.slice(family.length);
  familyChoice.onchange = () => {
    if (["Chrome", "Chromium", "Edge", "Firefox"].some((name) => field.value === name + suffix))
      field.value = (familyChoice.value || family) + suffix;
  };
  field.maxLength = 64;
  field.style.cssText =
    "box-sizing:border-box;width:100%;padding:10px;border-radius:8px;border:1px solid #abc";
  const preferred = offerDefault(modal, apps.connections, computer, app, familyChoice);
  const feedback = element(
    "p",
    "You choose which AI apps can use this browser in Connected AI Apps.",
  );
  const confirm = element("button", "Connect browser");
  confirm.style.cssText =
    "background:#08665d;color:white;border:0;border-radius:8px;padding:12px;cursor:pointer";
  const cancel = element("button", "Cancel");
  cancel.style.cssText = "border:0;background:white;color:#274155;padding:12px;cursor:pointer";
  cancel.onclick = () => modal.close();
  const setBusy = (busy) => {
    confirm.disabled = busy;
    cancel.disabled = busy;
    preferred.disabled =
      field.disabled =
      computer.disabled =
      app.disabled =
      familyChoice.disabled =
        busy || !!confirm.dataset.done;
  };
  modal.oncancel = (event) => {
    if (confirm.disabled) event.preventDefault();
  };
  confirm.onclick = async (event) => {
    if (!event.isTrusted || confirm.disabled) return;
    if (confirm.dataset.done) {
      modal.close();
      const nav = document.querySelector('[data-dashboard-tab="ai-clients"]');
      if (nav) nav.click();
      else location.reload();
      return;
    }
    const selection = {
      family: familyChoice.value || family,
      computerId: computer.value,
      connectionId: app.value,
      preferred: preferred.checked,
    };
    setBusy(true);
    try {
      const publicKey = await send("identity");
      if (!publicKey) throw Error("Open the extension to restart pairing.");
      const response = await fetch("/api/dashboard/browser-pair", {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json", "X-SSH-MCP-Dashboard": "1" },
        body: JSON.stringify({
          alias: field.value,
          family: selection.family,
          computerId: selection.computerId,
          owner: me.user.id,
          publicKey,
        }),
      });
      if (!response.ok)
        throw Error(
          response.status === 409
            ? "Choose another name."
            : "Pairing unavailable. Check your sign-in and server version.",
        );
      const paired = await response.json();
      if (!(await send("finish", paired)))
        throw Error("Pairing expired. Open the extension again.");
      feedback.textContent =
        "Paired. Grant this browser to your AI app, then use the extension on a site to allow it once.";
      confirm.dataset.done = "yes";
      confirm.textContent = "Manage AI access";
      cancel.textContent = "Done";

      if (selection.connectionId)
        feedback.textContent = await shareProfile(paired.agentId, selection);
    } catch (error) {
      await send("failed");
      feedback.textContent = error.message;
    } finally {
      setBusy(false);
    }
  };
  document.body.append(modal);
  modal.showModal();
})().catch(() => {});
