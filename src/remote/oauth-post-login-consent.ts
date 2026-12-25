import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { escape as escapeText } from "html-escaper";
import { readBody, safeError } from "./http-util.js";
import type { OAuthDeviceConnectionSelection } from "./store-oauth-device-grants.js";
import type { OAuthClientProfileSummary } from "./store-oauth-profiles.js";
import type { RemoteAgentRecord } from "./types.js";
import type { OAuthConnectionSummary } from "./store-oauth.js";

export interface PostLoginConsentView {
  transactionId: string;
  confirmToken: string;
  clientLabel: string;
  redirectHost: string;
  devices: readonly RemoteAgentRecord[];
  profiles: readonly OAuthClientProfileSummary[];
  reconnectCandidates?: readonly OAuthConnectionSummary[];
}

export interface ParsedDeviceConfirmation {
  transactionId: string;
  confirmToken: string;
  selection: OAuthDeviceConnectionSelection;
  replaceConnectionId?: string;
}

const VOID_TAGS = new Set(["meta", "input"]);

function formatAttrs(attrs: Record<string, string | boolean>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(attrs)) {
    if (value === false) continue;
    if (value === true) parts.push(` ${key}`);
    else parts.push(` ${key}="${escapeText(value)}"`);
  }
  return parts.join("");
}

/** Escapes attribute values. Children must be static markup or escaped text. */
export function el(
  tag: string,
  attrs: Record<string, string | boolean> = {},
  children: readonly string[] = [],
): string {
  const open = `<${tag}${formatAttrs(attrs)}>`;
  if (VOID_TAGS.has(tag)) return open;
  return `${open}${children.join("")}</${tag}>`;
}

function radioOption(
  name: string,
  value: string,
  title: string,
  description: string,
  checked = false,
  extraChildren: readonly string[] = [],
): string {
  return el("label", { class: "permission-option" }, [
    el("input", { type: "radio", name, value, checked, required: name === "confirm_mode" }),
    el("span", { class: "permission-copy" }, [
      el("strong", {}, [escapeText(title)]),
      el("small", {}, [escapeText(description)]),
      ...extraChildren,
    ]),
  ]);
}

/**
 * Consent happens before sign-in. Snapshot the signed-in account's current
 * devices by default; post-login individual selection and future enrollment
 * are separate explicit choices.
 */
export function renderConsentDeviceOptions(includeBrowserNote: boolean): string {
  return el("fieldset", { class: "permission-options" }, [
    el("legend", {}, ["Choose devices"]),
    radioOption(
      "device_access",
      "current",
      "All my current devices (recommended)",
      "Shares devices in your account when you sign in. Devices added later stay private until you select them.",
      true,
    ),
    radioOption(
      "device_access",
      "select",
      "Choose specific devices after sign-in",
      "Review your devices after signing in to pick individual machines or join a shared AI profile.",
    ),
    radioOption(
      "device_access",
      "all",
      "Current and future devices",
      "Also shares devices you add later. Each device's profile still limits the AI. Change access any time under Connected AI Apps.",
    ),
    radioOption(
      "device_access",
      "later",
      "Choose devices later",
      "The AI sees no devices until you select them under Connected AI Apps in your workspace.",
    ),
    includeBrowserNote
      ? el("p", { class: "empty-note" }, [
          el("strong", {}, ["Browser control (optional)"]),
          " — Pair a browser profile and approve sites, or enable local access and share a tab in the browser extension. Installing an extension alone does not grant access.",
        ])
      : "",
  ]);
}

export function matchingConfirmToken(expected: string | undefined, provided: string): boolean {
  if (!expected?.length || expected.length !== provided.length) return false;
  return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(provided, "utf8"));
}

function desktopCeilingLabel(capabilities: RemoteAgentRecord["policy"]["capabilities"]): string {
  if (capabilities["desktop.control"]) return "Desktop control";
  if (capabilities["desktop.view"]) return "Desktop view";
  return "Desktop off";
}

function browserCeilingLabel(capabilities: RemoteAgentRecord["policy"]["capabilities"]): string {
  if (capabilities["browser.control"]) return "Browser control";
  if (capabilities["browser.read"]) return "Browser read";
  return "Browser off";
}

function deviceCeilingSummary(device: RemoteAgentRecord): string {
  return [
    device.status === "online" ? "Online" : "Offline",
    device.profile,
    desktopCeilingLabel(device.policy.capabilities),
    browserCeilingLabel(device.policy.capabilities),
  ].join(" · ");
}

function buildDeviceItems(devices: readonly RemoteAgentRecord[]): string[] {
  if (devices.length === 0) {
    return [
      el("p", { class: "empty-note" }, [
        "No enrolled devices in this account yet. You can enroll one later in your workspace.",
      ]),
    ];
  }
  return devices.map((device) =>
    el("label", { class: "device-item" }, [
      el("input", { type: "checkbox", name: "device_id", value: device.id, checked: true }),
      el("span", { class: "permission-copy" }, [
        el("strong", {}, [escapeText(device.alias)]),
        el("small", {}, [escapeText(deviceCeilingSummary(device))]),
      ]),
    ]),
  );
}

function buildProfileSelector(profiles: readonly OAuthClientProfileSummary[]): string[] {
  if (profiles.length === 0) return [];
  const options = profiles.map((profile) => {
    const scopeText = profile.allDevices ? "all devices" : `${profile.deviceIds.length} device(s)`;
    return el("option", { value: profile.id }, [escapeText(`${profile.name} (${scopeText})`)]);
  });
  return [
    radioOption(
      "confirm_mode",
      "profile",
      "Join a shared AI profile",
      "Reuses the profile's device list. Credentials, scopes and disconnection stay independent for this connection.",
      false,
      [
        el(
          "select",
          { class: "profile-select", name: "profile_id", "aria-label": "Shared AI profile" },
          options,
        ),
      ],
    ),
  ];
}

export const POST_LOGIN_CSS = [
  '*{box-sizing:border-box}body{background:radial-gradient(ellipse 60% 40% at 50% 0%,rgba(0,132,255,.14),transparent 70%),#090a0d;color:#f1f5f9;color-scheme:dark;font-family:Inter,ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;}',
  ".card{background:#12151c;border:1px solid #1e2430;border-radius:16px;padding:30px;max-width:520px;width:100%;box-shadow:0 24px 64px rgba(0,0,0,.55);}",
  "h1{font-size:21px;font-weight:750;letter-spacing:-.025em;margin:0 0 8px;color:#ffffff;}p{font-size:14px;color:#94a3b8;line-height:1.55;margin:0 0 18px;}",
  ".permission-options{border:0;padding:0;margin:0 0 16px;}.permission-options legend{font-size:13px;font-weight:700;color:#e2e8f0;margin-bottom:10px;}",
  ".permission-option,.device-item{display:flex;align-items:flex-start;gap:10px;padding:11px 13px;border:1px solid #222a3a;border-radius:10px;margin-bottom:8px;background:#0d1017;cursor:pointer;transition:border-color .15s ease,background .15s ease;}",
  ".permission-option:hover,.device-item:hover{border-color:#3b4b66;}.permission-option:focus-within,.device-item:focus-within,.permission-option:has(input:checked),.device-item:has(input:checked){border-color:#0084ff;background:rgba(0,132,255,.08);}",
  ".permission-option input,.device-item input{accent-color:#0084ff;margin-top:3px;flex:none;}",
  ".device-list{margin:8px 0 14px 20px;max-height:240px;overflow-y:auto;}",
  ".permission-copy{display:flex;flex-direction:column;gap:3px;min-width:0;color:#f1f5f9;font-size:14px;}.permission-copy small{color:#94a3b8;font-size:12px;}",
  ".profile-select{margin-top:8px;background:#0b0e14;color:#f8fafc;border:1px solid #2b3548;border-radius:8px;padding:8px 10px;font-size:13px;width:100%;}",
  ".submit-btn{display:block;width:100%;background:#0084ff;color:#fff;border:1px solid #2596ff;border-radius:9px;padding:12px 16px;font-size:14px;font-weight:700;cursor:pointer;margin-top:12px;}",
  ".submit-btn:hover{background:#0070d9;}.empty-note{font-size:13px;color:#94a3b8;margin:6px 0 12px 20px;}",
].join("");

/**
 * Render the authenticated post-login device and profile picker. Only owned,
 * non-revoked devices of the signed-in account are displayed.
 */
export function renderPostLoginDeviceSelectionPage(
  res: ServerResponse,
  view: PostLoginConsentView,
): void {
  const activeDevices = view.devices.filter((device) => device.status !== "revoked");
  const reconnectCandidates = view.reconnectCandidates ?? [];
  const single = reconnectCandidates.length === 1 ? reconnectCandidates[0] : undefined;
  const reconnectOptions = reconnectCandidates.map((connection) =>
    el("option", { value: connection.id }, [
      escapeText(
        connection.clientName +
          " · " +
          connection.id.slice(-8) +
          " · " +
          (connection.lastTokenAt
            ? "Last token " + connection.lastTokenAt
            : "Created " + connection.createdAt),
      ),
    ]),
  );
  const transactionFields = [
    el("input", { type: "hidden", name: "transaction", value: view.transactionId }),
    el("input", { type: "hidden", name: "confirm_token", value: view.confirmToken }),
  ];
  const form = { method: "post", action: "/oauth/confirm-devices" };
  const devices = single?.allDevices
    ? "All current and future devices"
    : activeDevices
        .filter((device) => single?.deviceIds.includes(device.id))
        .map((device) => device.alias)
        .join(", ") || "No devices shared";
  const reconnect = single
    ? el("form", form, [
        ...transactionFields,
        el("input", { type: "hidden", name: "confirm_mode", value: "renew" }),
        el("input", { type: "hidden", name: "replace_connection_id", value: single.id }),
        el("strong", {}, [escapeText(single.clientName)]),
        el("p", {}, [escapeText(devices), single.profileId ? " (shared profile)" : ""]),
        el("p", {}, [
          "Keep this device selection and use the permissions you just approved. The previous connection will be replaced after authorization succeeds.",
        ]),
        el("button", { type: "submit", class: "submit-btn" }, ["Reconnect"]),
      ])
    : "";
  const documentBody = [
    "<!doctype html>",
    el("html", { lang: "en" }, [
      el("head", {}, [
        el("meta", { charset: "utf-8" }),
        el("title", {}, ["Select devices · SSH MCP Pro"]),
        el("meta", { name: "viewport", content: "width=device-width, initial-scale=1" }),
        el("style", {}, [POST_LOGIN_CSS]),
      ]),
      el("body", {}, [
        el("main", { class: "card" }, [
          el("h1", {}, [
            escapeText((single ? "Reconnect " : "Choose devices for ") + view.clientLabel),
          ]),
          el("p", {}, [
            escapeText(view.redirectHost),
            " can only use permissions allowed by each device.",
          ]),
          reconnect,
          el(single ? "details" : "div", {}, [
            ...(single
              ? [
                  el("summary", { style: "cursor:pointer;margin:18px 0" }, [
                    "New independent connection",
                  ]),
                ]
              : []),
            el("form", form, [
              ...transactionFields,
              el("fieldset", { class: "permission-options" }, [
                el("legend", {}, ["Connection and device access"]),
                ...(reconnectOptions.length > 1
                  ? [
                      radioOption(
                        "confirm_mode",
                        "renew",
                        "Reconnect",
                        "Choose the connection to replace. Its device selection and shared profile will be kept.",
                        false,
                        [
                          el(
                            "select",
                            {
                              class: "profile-select",
                              name: "replace_connection_id",
                              "aria-label": "Connection to renew",
                            },
                            [
                              el("option", { value: "" }, ["Choose connection"]),
                              ...reconnectOptions,
                            ],
                          ),
                        ],
                      ),
                    ]
                  : []),
                radioOption(
                  "confirm_mode",
                  "selected",
                  reconnectOptions.length
                    ? "New independent connection · selected devices"
                    : "Selected devices below",
                  "Only checked devices are shared. Future devices stay private until you allow them.",
                  reconnectOptions.length <= 1,
                ),
                el("div", { class: "device-list" }, buildDeviceItems(activeDevices)),
                radioOption(
                  "confirm_mode",
                  "all",
                  reconnectOptions.length
                    ? "New independent connection · current and future devices"
                    : "Current and future devices",
                  "Includes devices you add later. Change or revoke any time in your workspace.",
                ),
                ...buildProfileSelector(view.profiles),
                radioOption(
                  "confirm_mode",
                  "later",
                  reconnectOptions.length
                    ? "New independent connection · choose devices later"
                    : "Choose devices later",
                  "Start with no shared devices until you pick them under Connected AI Apps.",
                ),
              ]),
              el("button", { type: "submit", class: "submit-btn" }, [
                escapeText(`Continue to ${view.clientLabel}`),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]),
  ].join("");

  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(Buffer.from(documentBody, "utf8"));
}

export async function parsePostLoginDeviceSelection(
  req: IncomingMessage,
): Promise<ParsedDeviceConfirmation> {
  const raw = await readBody(req, 64_000);
  const params = new URLSearchParams(raw);
  const transactionId = params.get("transaction") ?? "";
  const confirmToken = params.get("confirm_token") ?? "";
  const mode = params.get("confirm_mode") ?? "";
  if (mode === "renew") {
    const replaceConnectionId = params.get("replace_connection_id") ?? "";
    if (!/^con_[a-f0-9]{32}$/u.test(replaceConnectionId)) {
      throw safeError("FORBIDDEN", "Select a valid connection to renew", 400);
    }
    return { transactionId, confirmToken, selection: false, replaceConnectionId };
  }
  if (mode === "all") return { transactionId, confirmToken, selection: true };
  if (mode === "later") return { transactionId, confirmToken, selection: false };
  if (mode === "profile") {
    const profileId = params.get("profile_id") ?? "";
    if (!/^prf_[a-f0-9]{32}$/u.test(profileId)) {
      throw safeError("FORBIDDEN", "Select a valid shared AI profile", 400);
    }
    return { transactionId, confirmToken, selection: { profileId } };
  }
  if (mode === "selected") {
    const unique = [...new Set(params.getAll("device_id").filter(Boolean))];
    return { transactionId, confirmToken, selection: { deviceIds: unique } };
  }
  throw safeError("INVALID_SCOPE", "Invalid device selection mode", 400);
}
