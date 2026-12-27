import type { IncomingMessage, ServerResponse } from "node:http";
import { escape as escapeText } from "html-escaper";
import { buildDashboardBrowserSetupCommands } from "./dashboard-enrollment-commands.js";
import { randomToken } from "./crypto.js";
import { startDashboardSession } from "./dashboard-session.js";
import { addNoStore, redirect, safeError, scopeList } from "./http-util.js";
import { POST_LOGIN_CSS } from "./oauth-post-login-consent.js";
import { el } from "./web-markup.js";
import { matchesTransaction } from "./oauth-transaction-cookie.js";
import { displayOAuthClientName } from "./store-oauth-device-grants.js";
import type { RemoteStore } from "./store.js";
import type { RemoteAgentRecord, RemoteConfig } from "./types.js";
import { jsonResponse } from "./util.js";

/** How long the sign-in waits while the user installs the agent. */
const DEVICE_SETUP_SECONDS = 900;

interface DeviceSetupView {
  transactionId: string;
  confirmToken: string;
  clientLabel: string;
  /** Name of the identity provider the user just signed in with. */
  signedInWith: string;
  devices: readonly RemoteAgentRecord[];
  /** The user already chose "current and future devices" on the consent screen. */
  shareAll: boolean;
  publicBaseUrl: string;
  preferWindows: boolean;
  /** The app asked for browser access, so a browser alone is useful to it. */
  offerBrowser: boolean;
}

/** A device that finished enrolling; a pending one has no agent yet. */
function isReadyDevice(device: RemoteAgentRecord): boolean {
  return device.status !== "revoked" && device.status !== "pending";
}

const SETUP_CSS = [
  ".command{margin:0 0 14px;}.command h2{font-size:12px;font-weight:700;color:#e2e8f0;margin:0 0 6px;}",
  ".command-row{display:flex;gap:8px;align-items:stretch;}",
  ".command code{flex:1;min-width:0;display:block;background:#0b0e14;border:1px solid #2b3548;border-radius:8px;padding:10px 12px;font:12px/1.5 ui-monospace,Consolas,monospace;color:#cbd5e1;overflow-wrap:anywhere;user-select:all;}",
  ".copy{background:#1b2130;color:#f1f5f9;border:1px solid #2b3548;border-radius:8px;padding:0 14px;font-size:13px;font-weight:650;cursor:pointer;}",
  ".status{display:flex;align-items:center;gap:9px;font-size:13px;color:#e2e8f0;margin:16px 0 10px;}",
  ".dot{width:9px;height:9px;border-radius:50%;background:#eab308;flex:none;animation:pulse 1.4s ease-in-out infinite;}",
  ".connected .dot{background:#22c55e;animation:none;}@keyframes pulse{50%{opacity:.3}}",
  "@media (prefers-reduced-motion:reduce){.dot{animation:none}}",
  ".note{font-size:12px;margin:14px 0 0;}.note a{color:#60a5fa;}",
  ".instead{display:block;margin:14px 0 0;padding:12px 14px;border:1px solid #2b3548;border-radius:10px;text-decoration:none;}.instead:hover{border-color:#0084ff;}.instead strong{display:block;color:#f1f5f9;font-size:14px;}.instead span{color:#94a3b8;font-size:12px;}",
  ".hint{font-size:11px;margin:6px 0 0;}",
  ".other{margin:0 0 4px;}.other summary{font-size:12px;color:#60a5fa;cursor:pointer;margin-bottom:10px;}",
  ".submit-btn.quiet{background:transparent;border-color:#2b3548;color:#cbd5e1;}.submit-btn.quiet:hover{background:#1b2130;}",
].join("");

/** Static script; page data travels in data attributes, never in script text. */
const SETUP_SCRIPT = `
const root = document.getElementById('setup');
const client = root.dataset.client;
const shareAll = root.dataset.shareAll === 'true';
const list = document.getElementById('devices');
const status = document.getElementById('status');
const known = new Set([...list.querySelectorAll('[data-device]')].map(node => node.dataset.device));
for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', () => {
    navigator.clipboard.writeText(document.getElementById(button.dataset.copy).textContent)
      .then(() => { button.textContent = 'Copied'; }, () => { button.textContent = 'Select and copy'; });
  });
}
function add(device) {
  if (known.has(device.id)) return;
  known.add(device.id);
  const row = document.createElement('label');
  row.className = 'device-item';
  row.dataset.device = device.id;
  if (!shareAll) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.name = 'device_id';
    box.value = device.id;
    box.checked = true;
    row.append(box);
  }
  const name = document.createElement('span');
  name.className = 'permission-copy';
  name.textContent = shareAll ? device.alias : 'Let ' + client + ' use ' + device.alias;
  row.append(name);
  list.append(row);
}
function connected() {
  if (!known.size) return;
  status.classList.add('connected');
  status.lastElementChild.textContent = 'Connected.';
  const go = document.getElementById('continue');
  go.textContent = 'Continue to ' + client;
  go.classList.remove('quiet');
  if (!shareAll) document.getElementById('confirmMode').value = 'selected';
}
const deadline = Date.now() + ${(DEVICE_SETUP_SECONDS - 30) * 1000};
function expired() {
  status.lastElementChild.textContent = 'This step expired. Return to ' + client + ' and connect again.';
}
async function poll() {
  if (Date.now() > deadline) return expired();
  try {
    const res = await fetch('/oauth/setup/devices?transaction=' + encodeURIComponent(root.dataset.transaction), { cache: 'no-store' });
    if (res.status === 403) return expired();
    if (res.ok) {
      (await res.json()).devices.forEach(add);
      connected();
    }
  } catch {}
  setTimeout(poll, 3000);
}
connected();
poll();
`;

function commandBlock(id: string, title: string, command: string, hint?: string): string {
  return el("section", { class: "command" }, [
    el("h2", {}, [title]),
    el("div", { class: "command-row" }, [
      el("code", { id }, [escapeText(command)]),
      el("button", { type: "button", class: "copy", "data-copy": id }, ["Copy"]),
    ]),
    ...(hint ? [el("p", { class: "hint" }, [hint])] : []),
  ]);
}

function deviceRow(device: RemoteAgentRecord, view: DeviceSetupView): string {
  const label = view.shareAll ? device.alias : `Let ${view.clientLabel} use ${device.alias}`;
  return el("label", { class: "device-item", "data-device": device.id }, [
    ...(view.shareAll
      ? []
      : [el("input", { type: "checkbox", name: "device_id", value: device.id, checked: true })]),
    el("span", { class: "permission-copy" }, [escapeText(label)]),
  ]);
}

/**
 * The last step for an account without a computer: install the agent, watch it
 * connect and return to the AI app. Submits to the device confirmation form.
 */
function renderDeviceSetupPage(res: ServerResponse, view: DeviceSetupView): void {
  const nonce = randomToken(16);
  const commands = buildDashboardBrowserSetupCommands(view.publicBaseUrl);
  const windows = commandBlock("cmdWindows", "Windows · PowerShell", commands.windows);
  const unix = commandBlock(
    "cmdUnix",
    "Linux or macOS · Terminal",
    commands.unix,
    "On macOS, install Node.js 24 first.",
  );
  const [primary, other] = view.preferWindows ? [windows, unix] : [unix, windows];
  const otherLabel = view.preferWindows ? "Linux or macOS instead?" : "Windows instead?";
  const ready = view.devices.filter(isReadyDevice);
  let mode = ready.length > 0 ? "selected" : "later";
  if (view.shareAll) mode = "all";
  const body = [
    "<!doctype html>",
    el("html", { lang: "en" }, [
      el("head", {}, [
        el("meta", { charset: "utf-8" }),
        el("title", {}, ["Add your computer · SSH MCP Pro"]),
        el("meta", { name: "viewport", content: "width=device-width, initial-scale=1" }),
        el("style", {}, [POST_LOGIN_CSS, SETUP_CSS]),
      ]),
      el("body", {}, [
        el(
          "main",
          {
            class: "card",
            id: "setup",
            "data-transaction": view.transactionId,
            "data-client": view.clientLabel,
            "data-share-all": String(view.shareAll),
          },
          [
            el("h1", {}, ["One last step: add your computer"]),
            el("p", {}, [
              escapeText(
                `Run this on the computer you want ${view.clientLabel} to use, then approve it on the page that opens. If that page asks you to sign in, choose ${view.signedInWith} again.`,
              ),
            ]),
            primary,
            el("details", { class: "other" }, [el("summary", {}, [otherLabel]), other]),
            ...(view.offerBrowser
              ? [
                  el(
                    "a",
                    {
                      class: "instead",
                      href: new URL("/browser-setup", view.publicBaseUrl).href,
                      target: "_blank",
                      rel: "noopener",
                    },
                    [
                      el("strong", {}, ["Use my browser instead"]),
                      el("span", {}, ["Add an extension. Nothing to install on the computer."]),
                    ],
                  ),
                ]
              : []),
            el("div", { class: "status", id: "status", role: "status" }, [
              el("span", { class: "dot" }),
              el("span", {}, ["Waiting for it to connect…"]),
            ]),
            el("form", { method: "post", action: "/oauth/confirm-devices" }, [
              el("input", { type: "hidden", name: "transaction", value: view.transactionId }),
              el("input", { type: "hidden", name: "confirm_token", value: view.confirmToken }),
              el("input", { type: "hidden", name: "confirm_mode", value: mode, id: "confirmMode" }),
              el(
                "div",
                { id: "devices" },
                ready.map((device) => deviceRow(device, view)),
              ),
              el(
                "button",
                {
                  type: "submit",
                  class: ready.length > 0 ? "submit-btn" : "submit-btn quiet",
                  id: "continue",
                },
                [escapeText(ready.length > 0 ? `Continue to ${view.clientLabel}` : "Skip for now")],
              ),
            ]),
            el("p", { class: "note" }, [
              "The agent keeps itself up to date when a recent GitHub CLI is installed. For a server without a browser, skip this step and add it with a one-time token from ",
              el(
                "a",
                {
                  href: new URL("/dashboard?setup=device", view.publicBaseUrl).href,
                  target: "_blank",
                  rel: "noopener",
                },
                ["your workspace"],
              ),
              ".",
            ]),
          ],
        ),
        // Cloudflare Rocket Loader would otherwise load this through its own script,
        // which the nonce policy below blocks.
        el("script", { "data-cfasync": "false", nonce }, [SETUP_SCRIPT]),
      ]),
    ]),
  ].join("");

  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(Buffer.from(body, "utf8"));
}

/** The parts of a pending authorization that this step reads and writes. */
interface DeviceSetupTransaction {
  clientId: string;
  redirectUri: string;
  scope: string;
  expiresAt: number;
  deviceSelection?: string;
  authenticatedUserId?: string;
  confirmToken?: string;
  /** The transaction is waiting on the add-your-computer step. */
  deviceSetup?: boolean;
}

/** An account without a computer adds one before returning to the AI app. */
export class OAuthDeviceSetupStep {
  constructor(
    private readonly config: RemoteConfig,
    private readonly store: RemoteStore,
    private readonly transactions: Map<string, DeviceSetupTransaction>,
  ) {}

  isNeeded(userId: string): boolean {
    return !this.store.listAgents(userId).some(isReadyDevice);
  }

  /**
   * The computer is approved in the workspace, usually in this same browser.
   * The person has just signed in, so do not ask them to sign in there again.
   */
  start(
    res: ServerResponse,
    transactionId: string,
    pending: DeviceSetupTransaction,
    userId: string,
  ): void {
    pending.authenticatedUserId = userId;
    pending.confirmToken = randomToken(24);
    pending.deviceSetup = true;
    pending.expiresAt = Date.now() + DEVICE_SETUP_SECONDS * 1000;
    res.setHeader("Set-Cookie", startDashboardSession(this.config, this.store, userId));
    this.store.setupCounts.add("step_shown");
    this.show(res, transactionId, pending);
  }

  /** The person left this step, with or without a computer. */
  finish(pending: DeviceSetupTransaction, userId: string): void {
    if (!pending.deviceSetup) return;
    this.store.setupCounts.add(this.isNeeded(userId) ? "step_skipped" : "step_connected");
  }

  /** Send the browser to the waiting step, keeping what it already holds. */
  show(res: ServerResponse, transactionId: string, pending: DeviceSetupTransaction): void {
    this.transactions.set(transactionId, pending);
    const page = new URL("/oauth/setup", this.config.publicBaseUrl);
    page.searchParams.set("transaction", transactionId);
    redirect(res, page.toString());
  }

  /** GET /oauth/setup */
  async page(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { transactionId, pending, confirmToken, userId, devices } = this.require(req);
    const provider = this.store.getUserById(userId)?.provider;
    const redirectHost = new URL(pending.redirectUri).hostname;
    const clientName = this.store.getClient(pending.clientId)?.clientName.trim() ?? "";
    renderDeviceSetupPage(res, {
      transactionId,
      confirmToken,
      clientLabel: displayOAuthClientName(clientName, redirectHost),
      devices,
      signedInWith: provider === "google" ? "Google" : "GitHub",
      shareAll: pending.deviceSelection === "all",
      publicBaseUrl: this.config.publicBaseUrl,
      offerBrowser: scopeList(pending.scope).some((scope) => scope.startsWith("browser:")),
      preferWindows: (req.headers["user-agent"] ?? "").includes("Windows"),
    });
  }

  /** GET /oauth/setup/devices, polled by the setup page. */
  async status(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { devices } = this.require(req);
    jsonResponse(
      res,
      200,
      { devices: devices.map(({ id, alias }) => ({ id, alias })) },
      addNoStore(),
    );
  }

  private require(req: IncomingMessage) {
    const url = new URL(req.url ?? "/oauth/setup", this.config.publicBaseUrl);
    const transactionId = url.searchParams.get("transaction") ?? "";
    const pending = this.transactions.get(transactionId);
    if (
      !pending?.deviceSetup ||
      !pending.authenticatedUserId ||
      !pending.confirmToken ||
      pending.expiresAt < Date.now() ||
      !matchesTransaction(req, transactionId)
    ) {
      throw safeError("INVALID_TOKEN", "Device setup is missing or expired", 403);
    }
    const userId = pending.authenticatedUserId;
    const devices = this.store.listAgents(userId).filter(isReadyDevice);
    return { transactionId, pending, confirmToken: pending.confirmToken, userId, devices };
  }
}
