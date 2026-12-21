function addConnections(app, apps) {
  const inherited = [];
  const eligible = [];
  for (const c of apps.connections.filter((c) => c.status === "active")) {
    if (c.allDevices) inherited.push(c.clientName);
    else if (!c.profileId) {
      const scopes = Array.isArray(c.scopes) ? c.scopes : [];
      const hasBrowserScope =
        scopes.length === 0 ||
        scopes.includes("browser:read") ||
        scopes.includes("browser:control");
      const scopeHint = hasBrowserScope ? "" : " · missing browser scope";
      app.add(new Option(c.clientName + " · " + c.id.slice(-6) + scopeHint, c.id));
      eligible.push(c);
    }
  }
  if (eligible.length > 1) {
    app.add(new Option(`All active AI connections (${eligible.length})`, "__all__"));
  }
  return { inherited, eligible };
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
  const response = await fetch("/api/dashboard/browser-profile", {
    method: "PUT",
    redirect: "error",
    headers: { "Content-Type": "application/json", "X-SSH-MCP-Dashboard": "1" },
    body: JSON.stringify(args),
  }).catch(() => null);
  if (!response?.ok) return false;
  const result = await response.json().catch(() => null);
  if (result?.browserId !== args.browserId) return false;
  if (args.action === "share") return result.shared === true;
  return result.computerId === args.computerId && result.family === args.family;
}

const SHARE_UNCONFIRMED = "Paired. App sharing was not confirmed. Check Connected AI Apps.";

async function shareWithAll(browserId, selection, eligible) {
  const { computerId, family, preferred } = selection;
  let okCount = 0;
  for (const connection of eligible) {
    if (!(await updateProfile({ action: "share", browserId, connectionId: connection.id })))
      continue;
    okCount++;
    if (preferred && computerId && connection.deviceIds?.includes(computerId)) {
      await updateProfile({
        action: "default",
        browserId,
        connectionId: connection.id,
        computerId,
        family,
      });
    }
  }
  if (okCount === 0) return SHARE_UNCONFIRMED;
  return okCount === eligible.length
    ? "Paired and shared with all active AI connections."
    : `Paired and shared with ${okCount} of ${eligible.length} AI connections. Check Connected AI Apps.`;
}

async function shareProfile(browserId, selection, eligible = []) {
  const { connectionId, computerId, family, preferred } = selection;
  if (connectionId === "__all__") return shareWithAll(browserId, selection, eligible);
  if (!(await updateProfile({ action: "share", browserId, connectionId })))
    return SHARE_UNCONFIRMED;
  if (!preferred)
    return "Paired and shared. Your AI can use this browser now; the extension asks you only if a site needs approval.";
  if (!(await updateProfile({ action: "default", browserId, connectionId, computerId, family })))
    return "Paired and shared. Check the default profile in Devices. The change was not confirmed.";
  return "Paired and shared. Default profile saved. Your AI can use this browser now; the extension asks you only if a site needs approval.";
}

function platformLabel() {
  const hint = navigator.userAgentData?.platform || navigator.platform || "";
  const agent = navigator.userAgent || "";
  if (/android/i.test(agent)) return "Android";
  if (/cros/i.test(agent)) return "ChromeOS";
  if (/mac/i.test(hint)) return "macOS";
  if (/win/i.test(hint)) return "Windows";
  if (/linux|x11/i.test(hint) || /linux|x11/i.test(agent)) return "Linux";
  return "";
}

/** "Firefox on Linux", with a number added only when that name is already taken
 * in this account. Names may only contain letters, numbers, spaces and . _ - */
function friendlyBrowserName(family, devices = []) {
  const os = platformLabel();
  const base = os ? `${family} on ${os}` : family;
  const taken = new Set(devices.map((device) => String(device.alias).toLowerCase()));
  let name = base;
  for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${base} ${n}`;
  return name;
}

function pairingFailure(status) {
  const reasons = new Map([
    [
      400,
      "Check the browser name and computer selection. If they look correct, restart pairing from the extension.",
    ],
    [401, "Sign in to SSH MCP Pro again, then restart pairing from the extension."],
    [403, "Pairing was denied. Check your signed-in account and device management permissions."],
    [
      404,
      "Pairing is missing on this server. Ask your admin to check the server version and deployment.",
    ],
    [405, "This server does not accept pairing requests. Check the server version and routing."],
    [409, "This name is already in use. Choose another browser name."],
    [429, "Too many requests. Wait a moment before trying again."],
    [
      503,
      "The pairing service is unavailable. Try again later or ask the administrator to check the service configuration.",
    ],
  ]);
  return (
    (reasons.get(status) || "The server could not pair this browser. Try again later.") +
    " (HTTP " +
    status +
    ")"
  );
}

function createPairingDialog() {
  const modal = document.createElement("dialog");
  modal.id = "ssh-mcp-pair";
  modal.setAttribute("aria-labelledby", "ssh-mcp-pair-title");
  const style = document.createElement("style");
  style.textContent = `
    dialog#ssh-mcp-pair {
      position: fixed; inset: 0; margin: auto; padding: 0; box-sizing: border-box;
      width: min(512px, 100vw - 28px); max-width: none; max-height: calc(100dvh - 28px);
      border: 1px solid #263145; border-radius: 16px; background: #121722;
      color: #f1f5f9; color-scheme: dark; box-shadow: 0 28px 84px rgba(0,0,0,.65);
      text-align: left; font: 14px/1.45 Inter, system-ui, sans-serif; overflow: auto;
      overflow-wrap: anywhere; overscroll-behavior: contain;
      &::backdrop { background: rgba(5,8,14,.76); backdrop-filter: blur(6px) }
      & * { box-sizing: border-box; min-width: 0; margin: 0; font: inherit; color: inherit }
      & [hidden], & [role=status]:empty { display: none }
      & header, & section, & footer { display: grid; gap: 12px; padding: 18px 24px; background: none; position: static; width: auto; height: auto; border: 0; text-align: left }
      & header { gap: 4px; border-bottom: 1px solid #1e2738; background: #0f131d }
      & header small { color: #60a5fa; font-size: 11px; font-weight: 700; letter-spacing: .12em; text-transform: uppercase }
      & h2 { font-size: 21px; font-weight: 700; letter-spacing: -.025em }
      & p, & small { display: block; color: #94a3b8; font-size: 13px }
      & label { display: grid; gap: 6px; font-size: 13px; font-weight: 600; color: #e2e8f0 }
      & label small { font-weight: 400; font-size: 12px; color: #94a3b8 }
      & select, & input[type=text] {
        display: block; width: 100%; height: 40px; padding: 0 11px; color: #f8fafc;
        background: #0b0e14; border: 1px solid #2b3548; border-radius: 9px;
        font-size: 14px; font-weight: 400; appearance: auto; text-overflow: ellipsis;
      }
      & select:focus-visible, & input[type=text]:focus-visible { border-color: #3b82f6; outline: 2px solid rgba(59,130,246,.45); outline-offset: 1px }
      & .profile { display: grid; grid-template-columns: 2fr 3fr; gap: 12px }
      & details { border: 1px solid #1e2738; border-radius: 10px; padding: 10px 12px; background: #0d1119 }
      & summary { cursor: pointer; font-weight: 600; color: #93c5fd; font-size: 13px }
      & details[open] > summary { margin-bottom: 10px }
      & .quick-card { background: rgba(59,130,246,.1); border: 1px solid rgba(59,130,246,.32); border-radius: 10px; padding: 10px 12px; color: #dbeafe }
      & label:not([hidden]):has(input[type=checkbox]) { display: flex; align-items: start; font-weight: 400; gap: 9px }
      & input[type=checkbox] { accent-color: #3b82f6; width: 16px; height: 16px; flex: none; margin-top: 2px }
      & .grants { color: #bfdbfe; background: rgba(59,130,246,.12); border: 1px solid rgba(59,130,246,.25); padding: 10px 12px; border-radius: 9px }
      & footer { border-top: 1px solid #1e2738; background: #0f131d; gap: 12px; padding-block: 16px }
      & [role=status] { border-radius: 9px; padding: 10px 12px; background: rgba(16,185,129,.14); border: 1px solid rgba(16,185,129,.32); color: #6ee7b7 }
      & [role=status][data-error=true] { background: rgba(244,63,94,.14); border-color: rgba(244,63,94,.34); color: #fecdd3 }
      & .actions { display: flex; justify-content: end; gap: 10px; flex-wrap: wrap }
      & button { border: 1px solid #2b3548; border-radius: 9px; padding: 10px 16px; color: #e2e8f0; background: #181f2e; font-size: 14px; font-weight: 600; cursor: pointer }
      & button:last-child { border-color: #3b82f6; background: #2563eb; color: #ffffff }
      & button:hover:enabled { filter: brightness(1.1) }
      & :focus-visible { outline: 2px solid #3b82f6; outline-offset: 2px }
      & :disabled { opacity: .65; cursor: wait }
      @media (max-width: 420px) {
        & header, & section, & footer { padding: 14px 16px }
        & .profile { grid-template-columns: 1fr }
        & button { padding-inline: 12px }
      }
    }
  `;
  modal.append(style);
  modal.onclose = () => modal.remove();
  return modal;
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
  const modal = createPairingDialog();
  function element(parent, tag, text = "") {
    const el = document.createElement(tag);
    el.textContent = text;
    parent.append(el);
    return el;
  }
  const header = element(modal, "header");
  element(header, "small", "SSH MCP Pro  /  Browser companion");
  element(header, "h2", "Connect this browser").id = "ssh-mcp-pair-title";
  element(header, "p", "Signed in as " + (me.user.displayName || me.user.email));
  const body = element(modal, "section");
  const family = detectBrowser(api);
  function choose(parent, label, first) {
    const caption = element(parent, "label", label);
    const select = element(caption, "select");
    select.setAttribute("aria-label", label);
    select.add(new Option(first, ""));
    return select;
  }
  const computers = devices.devices.filter(
    (device) =>
      !device.id.startsWith("agt_browser_") && ["online", "offline"].includes(device.status),
  );
  const computer = choose(body, "Link with computer", "Independent browser");
  for (const device of computers) {
    computer.add(new Option(device.alias, device.id));
  }
  element(
    computer.parentElement,
    "small",
    "Optional label that lets your AI reach this browser through the computer name.",
  );
  const app = choose(body, "Share with AI connection", "No additional access");
  const { inherited, eligible } = addConnections(app, apps);
  if (eligible.length === 1 && !inherited.length) {
    const single = eligible[0];
    app.value = single.id;
    const quick = element(
      body,
      "p",
      `Selected ${single.clientName} automatically so it can use this browser right away.`,
    );
    quick.className = "quick-card";
  }
  if (inherited.length)
    element(
      body,
      "p",
      "Already included through all-device access (new profiles inherit this): " +
        inherited.join(", "),
    ).className = "grants";
  const advanced = element(body, "details");
  element(advanced, "summary", "Browser name & type");
  // The name shows up in the dashboard and in AI tools, so make it visible
  // instead of tucking it away behind a customization toggle.
  advanced.open = true;
  const profileRow = element(advanced, "div");
  profileRow.className = "profile";
  const familyChoice = choose(profileRow, "Browser family", family);
  for (const name of ["Chrome", "Chromium", "Edge", "Firefox"]) {
    if (name !== family) familyChoice.add(new Option(name, name));
  }
  const field = element(element(profileRow, "label", "Browser name"), "input");
  field.type = "text";
  field.setAttribute("aria-label", "Browser name");
  field.value = friendlyBrowserName(family, devices.devices);
  const suffix = field.value.slice(family.length).replace(/ \d+$/u, "");
  familyChoice.onchange = () => {
    if (["Chrome", "Chromium", "Edge", "Firefox"].some((name) => field.value === name + suffix))
      field.value = (familyChoice.value || family) + suffix;
  };
  field.maxLength = 64;
  const preferred = offerDefault(body, apps.connections, computer, app, familyChoice);
  const onlineComputers = computers.filter((device) => device.status === "online");
  if (
    eligible.length === 1 &&
    !inherited.length &&
    onlineComputers.length === 1 &&
    eligible[0].deviceIds?.includes(onlineComputers[0].id)
  ) {
    computer.value = onlineComputers[0].id;
    computer.change?.();
    preferred.checked = true;
  }
  element(
    body,
    "p",
    "On approved sites, AI apps can use signed-in accounts in new tabs and receive page text, links and actions via SSH MCP Pro. Use a separate profile to isolate accounts.",
  );
  element(body, "small", "Pause in the extension or manage access in Connected AI Apps.");
  const footer = element(modal, "footer");
  const feedback = element(footer, "p");
  feedback.setAttribute("role", "status");
  function showError(message) {
    feedback.dataset.error = "true";
    feedback.textContent = message;
    footer.scrollIntoView({ block: "nearest" });
  }
  const actions = element(footer, "div");
  actions.className = "actions";
  const cancel = element(actions, "button", "Cancel");
  const confirm = element(actions, "button", "Connect browser");
  cancel.onclick = () => modal.close();
  const setBusy = (busy) => {
    confirm.disabled = busy;
    if (!confirm.dataset.done) confirm.textContent = busy ? "Connecting…" : "Connect browser";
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
    feedback.textContent = "";
    feedback.dataset.error = "false";
    if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(field.value.trim())) {
      field.focus();
      showError(
        "Start the browser name with a letter or number. Use letters, numbers, spaces, dots, underscores or hyphens.",
      );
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
          alias: field.value.trim(),
          family: selection.family,
          computerId: selection.computerId,
          owner: me.user.id,
          publicKey,
        }),
      }).catch(() => null);
      if (!response)
        throw Error(
          "Could not reach the pairing service. Check your connection and sign-in, then try again.",
        );
      if (!response.ok) throw Error(pairingFailure(response.status));
      const paired = await response.json().catch(() => null);
      if (!paired)
        throw Error(
          "Unexpected pairing response. Check that this server supports browser pairing.",
        );
      if (!(await send("finish", paired)))
        throw Error("Pairing expired. Open the extension again.");
      feedback.textContent =
        "Paired. Review access in Connected AI Apps; the extension asks you only if a site needs approval.";
      confirm.dataset.done = "yes";
      confirm.textContent = "Manage AI access";
      cancel.textContent = "Done";

      if (selection.connectionId)
        feedback.textContent = await shareProfile(paired.agentId, selection, eligible);
    } catch (error) {
      await send("failed").catch(() => {});
      showError(error.message || "Restart pairing from the extension.");
    } finally {
      setBusy(false);
    }
  };
  document.body.append(modal);
  modal.showModal();
})().catch(() => {});
