import { escape as escapeAsHtml } from "html-escaper";
import type { RemoteStore } from "./store.js";
import { isMetadataClientId } from "./oauth-client-metadata.js";
import { GITHUB_MARK_HTML, GOOGLE_MARK_HTML } from "./provider-marks.js";

/** Shared modern stylesheet for OAuth consent pages (no runtime scripts). */
export const oauthAuthorizeStylesAsHtml = [
  '*{box-sizing:border-box}body{background:radial-gradient(ellipse 60% 40% at 50% 0%,rgba(0,132,255,.14),transparent 70%),#090a0d;color:#f1f5f9;color-scheme:dark;font-family:Inter,ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;}',
  ".card{background:#12151c;border:1px solid #1e2430;border-radius:16px;padding:32px;max-width:480px;width:100%;box-shadow:0 24px 64px rgba(0,0,0,.55);text-align:center;}",
  ".brand-pill{display:inline-flex;align-items:center;gap:6px;padding:5px 11px;border-radius:999px;background:rgba(0,132,255,.12);border:1px solid rgba(0,132,255,.28);color:#60a5fa;font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;margin-bottom:16px;}",
  "h1{font-size:22px;font-weight:750;letter-spacing:-.025em;margin:0 0 10px;color:#ffffff;}p{font-size:14px;color:#94a3b8;line-height:1.55;margin:0 0 22px;}",
  ".badge{background:#181f2e;border:1px solid #263145;border-radius:6px;padding:3px 8px;font-family:ui-monospace,Consolas,monospace;font-size:12px;color:#93c5fd;}",
  ".permission-options{border:0;padding:0;margin:0 0 18px;text-align:left;min-width:0;}.permission-options legend{font-size:13px;font-weight:700;color:#e2e8f0;margin-bottom:10px;letter-spacing:.01em;}",
  ".permission-option{display:flex;align-items:flex-start;gap:10px;padding:12px 13px;border:1px solid #222a3a;border-radius:10px;margin-bottom:9px;background:#0d1017;cursor:pointer;transition:border-color .15s ease,background .15s ease;}",
  ".permission-option:hover{border-color:#3b4b66;}.permission-option:focus-within,.permission-option:has(input:checked){border-color:#0084ff;background:rgba(0,132,255,.08);}",
  ".permission-option input{accent-color:#0084ff;margin-top:3px;flex:none;}.permission-copy{display:flex;flex-direction:column;gap:4px;min-width:0;color:#f1f5f9;font-size:14px;}.permission-copy small{color:#94a3b8;font-size:12px;line-height:1.5;overflow-wrap:anywhere;}.permission-copy .scope-preview{color:#60a5fa;font-family:ui-monospace,Consolas,monospace;}",
  ".shell-note{display:block;color:#fde68a !important;}.shell-note strong{color:#fde68a;}.shell-note-block{margin:-10px 0 18px;}.client-identity{margin:-10px 0 16px;color:#cbd5e1;}.permission-option.is-disabled{cursor:not-allowed;opacity:.55;}",
  ".local-warning{margin:-8px 0 18px;padding:10px 12px;border:1px solid rgba(245,158,11,.35);border-radius:10px;background:rgba(245,158,11,.1);color:#fde68a;font-size:13px;text-align:left;}",
  ".device-default{font-size:13px;text-align:left;margin:0 0 14px;}.more-options{text-align:left;margin:0 0 20px;}.more-options summary{cursor:pointer;color:#60a5fa;font-size:13px;font-weight:650;margin-bottom:12px;}",
  ".more-options .empty-note,.exact-permissions{font-size:12px;margin:0 0 14px;}.exact-permissions .scope-preview{font-family:ui-monospace,Consolas,monospace;overflow-wrap:anywhere;}",
  ".footer-note{font-size:12px;color:#94a3b8;margin:14px 0 0;}",
].join("");

/**
 * Friendly name for the app, taken from where sign-in returns. The name a client
 * registers is its own claim, so it never appears in the page heading.
 */
function consentAppName(redirectHost: string): string {
  if (["chatgpt.com", "chat.openai.com"].includes(redirectHost)) return "ChatGPT";
  if (["claude.ai", "claude.com"].includes(redirectHost)) return "Claude";
  if (["localhost", "127.0.0.1", "[::1]"].includes(redirectHost)) return "an app on this computer";
  return redirectHost;
}

export function renderConsentHeadingAsHtml(redirectHost: string): string {
  return ["<h1>Connect ", escapeAsHtml(consentAppName(redirectHost)), " to your devices</h1>"].join(
    "",
  );
}

/** Presentation-only OAuth consent HTML; never authorizes access itself. */
/** Who published the client identity, and a warning when sign-in returns to this computer. */
export function renderClientIdentityAsHtml(
  clientId: string,
  redirectHost: string,
  store: Pick<RemoteStore, "getClient">,
): string {
  const identityAsHtml = isMetadataClientId(clientId)
    ? [
        '<p class="client-identity"><strong>',
        escapeAsHtml(store.getClient(clientId)?.clientName ?? "Unnamed client"),
        "</strong> · identity published by ",
        escapeAsHtml(new URL(clientId).hostname),
        "</p>",
      ].join("")
    : "";
  const localWarningAsHtml = ["localhost", "127.0.0.1", "[::1]"].includes(redirectHost)
    ? '<p class="local-warning">Sign-in returns to an app on this computer. Continue only if you started it yourself.</p>'
    : "";
  return identityAsHtml + localWarningAsHtml;
}

export function renderConsentProviderButtonsAsHtml(
  url: URL,
  reviewerSession: boolean,
  hasGoogle: boolean,
  hasGitHub: boolean,
  reviewerEnabled: boolean,
  publicBaseUrl: string,
): string {
  const reviewerAsHtml = reviewerSession
    ? '<button type="submit" name="provider" value="reviewer_demo" style="display:flex;align-items:center;justify-content:center;width:100%;padding:12px;margin-bottom:10px;background:#3978d6;color:#ffffff;border:none;border-radius:8px;font-weight:600;font-size:15px;cursor:pointer;">Continue with reviewer sandbox</button>'
    : "";
  const googleAsHtml =
    !reviewerSession && hasGoogle
      ? `<button type="submit" name="provider" value="google" style="display:flex;align-items:center;justify-content:center;gap:10px;width:100%;padding:12px;margin-bottom:10px;background:#ffffff;color:#1f2937;border:1px solid #d1d5db;border-radius:8px;font-weight:600;font-size:15px;cursor:pointer;">
          ${GOOGLE_MARK_HTML}
          Continue with Google
        </button>`
      : "";
  const githubAsHtml =
    !reviewerSession && hasGitHub
      ? `<button type="submit" name="provider" value="github" style="display:flex;align-items:center;justify-content:center;gap:10px;width:100%;padding:12px;margin-bottom:10px;background:#24292f;color:#ffffff;border:none;border-radius:8px;font-weight:600;font-size:15px;cursor:pointer;">
          ${GITHUB_MARK_HTML}
          Continue with GitHub
        </button>`
      : "";
  const reviewerLoginUrl = new URL("/oauth/reviewer/login", publicBaseUrl);
  reviewerLoginUrl.searchParams.set("return_to", url.pathname + url.search);
  const reviewerLinkAsHtml =
    !reviewerSession && reviewerEnabled
      ? [
          '<p><a href="',
          escapeAsHtml(reviewerLoginUrl.pathname + reviewerLoginUrl.search),
          '">Sign in to the reviewer sandbox</a></p>',
        ].join("")
      : "";
  return reviewerAsHtml + googleAsHtml + githubAsHtml + reviewerLinkAsHtml;
}
