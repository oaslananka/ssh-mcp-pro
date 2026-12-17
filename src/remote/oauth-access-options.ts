import { escape as escapeHtml } from "html-escaper";
import { scopeList } from "./http-util.js";
import { browserConsentScope } from "./oauth-consent-scopes.js";
import { renderConsentDeviceOptions } from "./oauth-post-login-consent.js";

function browserOption(scope: string) {
  const narrowed = browserConsentScope(scope);
  if (!narrowed || scopeList(scope).length === scopeList(narrowed).length) return "";
  return [
    '<label class="permission-option"><input type="radio" name="grant_mode" value="browser">',
    '<span class="permission-copy"><strong>Browser access</strong>',
    "<small>Use approved tabs and sites, including signed-in accounts. No file access, shell commands, desktop control or device administration.</small>",
    '<small class="scope-preview">',
    escapeHtml(narrowed),
    "</small></span></label>",
  ].join("");
}

/** Shell scopes alone do not enable command tools; say so before the user grants them. */
function shellScopeNote(scope: string): string {
  const scopes = scopeList(scope);
  if (!scopes.includes("shell:exec") && !scopes.includes("sudo:exec")) return "";
  return '<small class="shell-note">Shell commands stay off until you turn on <strong>Shell commands for AI</strong> under Connected AI Apps in your workspace.</small>';
}

export function consentPermissions(
  reviewerSession: boolean,
  pendingScope: string,
  readOnlyScope: string | undefined,
  scope: string,
): string {
  if (reviewerSession) {
    return [
      '<p><span class="badge">Review sandbox — synthetic data only</span></p>',
      "<p>Only sample devices and synthetic system status are available. Real devices and actions are inaccessible.</p>",
      '<p><span class="scope-preview">',
      escapeHtml(pendingScope),
      "</span></p>",
      '<input type="hidden" name="grant_mode" value="read_only">',
    ].join("");
  }
  if (readOnlyScope && scopeList(readOnlyScope).length < scopeList(scope).length) {
    return [
      renderConsentDeviceOptions(),
      '<fieldset class="permission-options"><legend>Choose access level</legend>',
      '<label class="permission-option"><input type="radio" name="grant_mode" value="read_only" checked>',
      '<span class="permission-copy"><strong>Read-only inspection (recommended)</strong>',
      "<small>Inspect devices and system status, and read logs or files when requested. No file changes, commands, desktop control, or administrator access.</small>",
      '<small class="scope-preview">',
      escapeHtml(readOnlyScope),
      "</small></span></label>",
      browserOption(scope),
      '<label class="permission-option"><input type="radio" name="grant_mode" value="requested">',
      '<span class="permission-copy"><strong>Full access (all requested permissions)</strong>',
      "<small>Includes sensitive actions such as file changes and command execution when requested by the client and allowed by the device profile. Grant only if you trust it.</small>",
      shellScopeNote(scope),
      '<small class="scope-preview">',
      escapeHtml(scope),
      "</small></span></label></fieldset>",
    ].join("");
  }
  if (readOnlyScope) {
    return [
      renderConsentDeviceOptions(),
      '<p>Read-only access</p><p><span class="badge">',
      escapeHtml(readOnlyScope),
      "</span></p>",
      '<input type="hidden" name="grant_mode" value="read_only">',
    ].join("");
  }
  const browser = browserOption(scope);
  return [
    renderConsentDeviceOptions(),
    '<fieldset class="permission-options"><legend>Choose access level</legend>',
    "<p>This app did not request any standard read-only permissions. To continue, explicitly approve the requested permissions, or leave without connecting.</p>",
    browser,
    browser
      ? '<label class="permission-option"><input type="radio" name="grant_mode" value="requested" required>'
      : '<label class="permission-option"><input type="checkbox" name="grant_mode" value="requested" required>',
    '<span class="permission-copy"><strong>Approve requested elevated permissions</strong>',
    "<small>These permissions are not read-only. Device and account policies still apply.</small>",
    shellScopeNote(scope),
    '<small class="scope-preview">',
    escapeHtml(scope),
    "</small></span></label></fieldset>",
  ].join("");
}
