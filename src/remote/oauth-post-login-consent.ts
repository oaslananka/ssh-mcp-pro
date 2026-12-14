import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { escape as escapeHtml } from "html-escaper";
import { readBody, safeError } from "./http-util.js";
import type { OAuthDeviceConnectionSelection } from "./store-oauth-device-grants.js";
import type { OAuthClientProfileSummary } from "./store-oauth-profiles.js";
import type { RemoteAgentRecord } from "./types.js";

export interface PostLoginConsentView {
  transactionId: string;
  confirmToken: string;
  clientLabel: string;
  redirectHost: string;
  devices: readonly RemoteAgentRecord[];
  profiles: readonly OAuthClientProfileSummary[];
}

export interface ParsedDeviceConfirmation {
  transactionId: string;
  confirmToken: string;
  selection: OAuthDeviceConnectionSelection;
}

/**
 * Consent happens before sign-in. Snapshot the signed-in account's current
 * devices by default; post-login individual selection and future enrollment
 * are separate explicit choices.
 */
export function renderConsentDeviceOptions(): string {
  return [
    '<fieldset class="permission-options"><legend>Choose devices</legend>',
    '<label class="permission-option"><input type="radio" name="device_access" value="current" checked>',
    '<span class="permission-copy"><strong>All my current devices (recommended)</strong>',
    "<small>Shares devices in your account when you sign in. Devices added later stay private until you select them.</small>",
    "</span></label>",
    '<label class="permission-option"><input type="radio" name="device_access" value="select">',
    '<span class="permission-copy"><strong>Choose specific devices after sign-in</strong>',
    "<small>Review your devices after signing in to pick individual machines or join a shared AI profile.</small>",
    "</span></label>",
    '<label class="permission-option"><input type="radio" name="device_access" value="all">',
    '<span class="permission-copy"><strong>Current and future devices</strong>',
    "<small>Also shares devices you add later. Each device's profile still limits the AI. Change access any time under AI clients.</small>",
    "</span></label>",
    '<label class="permission-option"><input type="radio" name="device_access" value="later">',
    '<span class="permission-copy"><strong>Choose devices later</strong>',
    "<small>The AI sees no devices until you select them under AI clients in your workspace.</small>",
    "</span></label>",
    '<label class="permission-option is-disabled"><input type="checkbox" disabled>',
    '<span class="permission-copy"><strong>Browser control (optional)</strong>',
    "<small>Not available yet. When released, it stays off unless you turn it on.</small>",
    "</span></label></fieldset>",
  ].join("");
}

export function matchingConfirmToken(expected: string | undefined, provided: string): boolean {
  if (!expected?.length || expected.length !== provided.length) return false;
  return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(provided, "utf8"));
}

function capabilityLabel(
  capabilities: RemoteAgentRecord["policy"]["capabilities"],
  controlKey: "desktop.control" | "browser.control",
  readKey: "desktop.view" | "browser.read",
  prefix: string,
  readVerb: string,
): string {
  if (capabilities[controlKey]) return `${prefix} control`;
  if (capabilities[readKey]) return `${prefix} ${readVerb}`;
  return `${prefix} off`;
}

function deviceCeilingSummary(device: RemoteAgentRecord): string {
  const parts = [
    device.status === "online" ? "Online" : "Offline",
    device.profile,
    capabilityLabel(
      device.policy.capabilities,
      "desktop.control",
      "desktop.view",
      "Desktop",
      "view",
    ),
    capabilityLabel(
      device.policy.capabilities,
      "browser.control",
      "browser.read",
      "Browser",
      "read",
    ),
  ];
  return parts.join(" · ");
}

function renderDeviceRows(devices: readonly RemoteAgentRecord[]): string {
  if (devices.length === 0) {
    return '<p class="empty-note">No enrolled devices in this account yet. You can enroll one later in your workspace.</p>';
  }
  return devices
    .map((device) => {
      const safeId = escapeHtml(device.id);
      return [
        '<label class="device-item">',
        '<input type="checkbox" name="device_id" value="',
        safeId,
        '" checked>',
        '<span class="permission-copy"><strong>',
        escapeHtml(device.alias),
        "</strong><small>",
        escapeHtml(deviceCeilingSummary(device)),
        "</small></span></label>",
      ].join("");
    })
    .join("");
}

function renderProfileOption(profiles: readonly OAuthClientProfileSummary[]): string {
  if (profiles.length === 0) return "";
  const options = profiles
    .map(
      (profile) =>
        `<option value="${escapeHtml(profile.id)}">${escapeHtml(profile.name)} (${
          profile.allDevices ? "all devices" : `${profile.deviceIds.length} device(s)`
        })</option>`,
    )
    .join("");
  return [
    '<label class="permission-option"><input type="radio" name="confirm_mode" value="profile">',
    '<span class="permission-copy"><strong>Join a shared AI profile</strong>',
    "<small>Reuses the profile's device list. Credentials, scopes and disconnection stay independent for this connection.</small>",
    '<select class="profile-select" name="profile_id" aria-label="Shared AI profile">',
    options,
    "</select></span></label>",
  ].join("");
}

/**
 * Render the authenticated post-login device and profile picker. Only owned,
 * non-revoked devices of the signed-in account are displayed.
 */
export function renderPostLoginDeviceSelectionPage(
  res: ServerResponse,
  view: PostLoginConsentView,
): void {
  const activeDevices = view.devices.filter((device) => device.status !== "revoked");
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(
    [
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Select devices · ssh-mcp-pro</title>',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      '<style>body{background:#0d1117;color:#e6edf3;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px;}',
      ".card{background:#161b22;border:1px solid #30363d;border-radius:12px;padding:28px;max-width:500px;width:100%;box-shadow:0 10px 30px rgba(0,0,0,0.5);}",
      "h1{font-size:21px;margin:0 0 8px;color:#f0f6fc;}p{font-size:14px;color:#8b949e;line-height:1.5;margin:0 0 18px;}",
      ".permission-options{border:0;padding:0;margin:0 0 16px;}.permission-options legend{font-size:14px;font-weight:600;color:#f0f6fc;margin-bottom:10px;}",
      ".permission-option,.device-item{display:flex;align-items:flex-start;gap:10px;padding:11px 12px;border:1px solid #30363d;border-radius:8px;margin-bottom:8px;cursor:pointer;}",
      ".permission-option:focus-within,.device-item:focus-within{border-color:#58a6ff;}",
      ".device-list{margin:8px 0 14px 24px;max-height:240px;overflow-y:auto;}",
      ".permission-copy{display:flex;flex-direction:column;gap:3px;min-width:0;color:#e6edf3;font-size:14px;}.permission-copy small{color:#a8b4c2;font-size:12px;}",
      ".profile-select{margin-top:8px;background:#0d1117;color:#f0f6fc;border:1px solid #30363d;border-radius:6px;padding:8px 10px;font-size:13px;width:100%;}",
      ".submit-btn{display:block;width:100%;background:#1f6feb;color:#fff;border:0;border-radius:8px;padding:12px 16px;font-size:15px;font-weight:600;cursor:pointer;margin-top:12px;}",
      ".submit-btn:hover{background:#388bfd;}.empty-note{font-size:13px;color:#a8b4c2;margin:6px 0 12px 24px;}</style></head><body>",
      '<main class="card"><h1>Choose devices for ',
      escapeHtml(view.clientLabel),
      "</h1><p>Signed in. Select which of your devices <strong>",
      escapeHtml(view.redirectHost),
      "</strong> may access. Each device's own permission profile remains an upper bound.</p>",
      '<form method="post" action="/oauth/confirm-devices">',
      '<input type="hidden" name="transaction" value="',
      escapeHtml(view.transactionId),
      '"><input type="hidden" name="confirm_token" value="',
      escapeHtml(view.confirmToken),
      '"><fieldset class="permission-options"><legend>Device access</legend>',
      '<label class="permission-option"><input type="radio" name="confirm_mode" value="selected" checked>',
      '<span class="permission-copy"><strong>Selected devices below</strong>',
      "<small>Only checked devices are shared. Future devices stay private until you allow them.</small></span></label>",
      '<div class="device-list">',
      renderDeviceRows(activeDevices),
      "</div>",
      '<label class="permission-option"><input type="radio" name="confirm_mode" value="all">',
      '<span class="permission-copy"><strong>Current and future devices</strong>',
      "<small>Includes devices you add later. Change or revoke any time in your workspace.</small></span></label>",
      renderProfileOption(view.profiles),
      '<label class="permission-option"><input type="radio" name="confirm_mode" value="later">',
      '<span class="permission-copy"><strong>Choose devices later</strong>',
      "<small>Start with no shared devices until you pick them under AI clients.</small></span></label>",
      '</fieldset><button type="submit" class="submit-btn">Continue to ',
      escapeHtml(view.clientLabel),
      "</button></form></main></body></html>",
    ].join(""),
  );
}

export async function parsePostLoginDeviceSelection(
  req: IncomingMessage,
): Promise<ParsedDeviceConfirmation> {
  const raw = await readBody(req, 64_000);
  const params = new URLSearchParams(raw);
  const transactionId = params.get("transaction") ?? "";
  const confirmToken = params.get("confirm_token") ?? "";
  const mode = params.get("confirm_mode") ?? "selected";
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
