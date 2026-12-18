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
export function renderConsentDeviceOptions(): string {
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
    el("p", { class: "empty-note" }, [
      el("strong", {}, ["Browser control (optional)"]),
      " — Pair a browser profile and approve sites, or enable local access and share a tab in the browser extension. Installing an extension alone does not grant access.",
    ]),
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

const POST_LOGIN_CSS = [
  'body{background:#0d1117;color:#e6edf3;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px;}',
  ".card{background:#161b22;border:1px solid #30363d;border-radius:12px;padding:28px;max-width:500px;width:100%;box-shadow:0 10px 30px rgba(0,0,0,0.5);}",
  "h1{font-size:21px;margin:0 0 8px;color:#f0f6fc;}p{font-size:14px;color:#8b949e;line-height:1.5;margin:0 0 18px;}",
  ".permission-options{border:0;padding:0;margin:0 0 16px;}.permission-options legend{font-size:14px;font-weight:600;color:#f0f6fc;margin-bottom:10px;}",
  ".permission-option,.device-item{display:flex;align-items:flex-start;gap:10px;padding:11px 12px;border:1px solid #30363d;border-radius:8px;margin-bottom:8px;cursor:pointer;}",
  ".permission-option:focus-within,.device-item:focus-within{border-color:#58a6ff;}",
  ".device-list{margin:8px 0 14px 24px;max-height:240px;overflow-y:auto;}",
  ".permission-copy{display:flex;flex-direction:column;gap:3px;min-width:0;color:#e6edf3;font-size:14px;}.permission-copy small{color:#a8b4c2;font-size:12px;}",
  ".profile-select{margin-top:8px;background:#0d1117;color:#f0f6fc;border:1px solid #30363d;border-radius:6px;padding:8px 10px;font-size:13px;width:100%;}",
  ".submit-btn{display:block;width:100%;background:#1f6feb;color:#fff;border:0;border-radius:8px;padding:12px 16px;font-size:15px;font-weight:600;cursor:pointer;margin-top:12px;}",
  ".submit-btn:hover{background:#388bfd;}.empty-note{font-size:13px;color:#a8b4c2;margin:6px 0 12px 24px;}",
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
        el("title", {}, ["Select devices · ssh-mcp-pro"]),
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
