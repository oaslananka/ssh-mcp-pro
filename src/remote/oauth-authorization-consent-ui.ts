import { escape as escapeAsHtml } from "html-escaper";
import type { RemoteStore } from "./store.js";
import { isMetadataClientId } from "./oauth-client-metadata.js";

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
          <svg width="18" height="18" viewBox="0 0 24 24"><path fill="#EA4335" d="M12 5c1.7 0 3 .7 3.9 1.5l2.9-2.9C17 2 14.7 1 12 1 7.5 1 3.7 3.6 1.9 7.3l3.7 2.9C6.5 7.4 9 5 12 5z"/><path fill="#4285F4" d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5c-.3 1.5-1.1 2.8-2.4 3.7l3.7 2.9c2.2-2 3.7-5 3.7-8.8z"/><path fill="#FBBC05" d="M5.6 14.8c-.2-.7-.4-1.5-.4-2.3s.2-1.6.4-2.3L1.9 7.3C.7 9.7 0 12.3 0 15.2c0 2.8.7 5.5 1.9 7.8l3.7-2.9z"/><path fill="#34A853" d="M12 23.5c3.2 0 6-1.1 8-3l-3.7-2.9c-1.1.7-2.5 1.2-4.3 1.2-3 0-5.5-2.4-6.4-5.2L1.9 16.5C3.7 20.3 7.5 23.5 12 23.5z"/></svg>
          Continue with Google
        </button>`
      : "";
  const githubAsHtml =
    !reviewerSession && hasGitHub
      ? `<button type="submit" name="provider" value="github" style="display:flex;align-items:center;justify-content:center;gap:10px;width:100%;padding:12px;margin-bottom:10px;background:#24292f;color:#ffffff;border:none;border-radius:8px;font-weight:600;font-size:15px;cursor:pointer;">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"/></svg>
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
          '">Sign in to the OpenAI reviewer sandbox</a></p>',
        ].join("")
      : "";
  return reviewerAsHtml + googleAsHtml + githubAsHtml + reviewerLinkAsHtml;
}
