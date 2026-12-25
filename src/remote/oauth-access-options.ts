import { escape as escapeText } from "html-escaper";
import { scopeList } from "./http-util.js";
import { browserConsentScope } from "./oauth-consent-scopes.js";
import { el, renderConsentDeviceOptions } from "./oauth-post-login-consent.js";

function shellScopeNote(scope: string): string {
  const scopes = scopeList(scope);
  if (!scopes.includes("shell:exec") && !scopes.includes("sudo:exec")) return "";
  return el("small", { class: "shell-note" }, [
    "Shell commands stay off until you turn on ",
    el("strong", {}, ["Shell commands for AI"]),
    " under Connected AI Apps in your workspace.",
  ]);
}

function option(
  value: "browser" | "read_only" | "requested",
  title: string,
  description: string,
  scope: string,
  required = false,
  type = "radio",
) {
  return el("label", { class: "permission-option" }, [
    el("input", { type, name: "grant_mode", value, checked: value === "read_only", required }),
    el("span", { class: "permission-copy" }, [
      el("strong", {}, [escapeText(title)]),
      el("small", {}, [escapeText(description)]),
      value === "requested" ? shellScopeNote(scope) : "",
      el("small", { class: "scope-preview" }, [escapeText(scope)]),
    ]),
  ]);
}

function choices(scope: string, readOnlyScope?: string) {
  const browser = browserConsentScope(scope);
  const narrower = browser && scopeList(browser).length < scopeList(scope).length;
  return el("fieldset", { class: "permission-options" }, [
    el("legend", {}, ["Choose access level"]),
    readOnlyScope
      ? option(
          "read_only",
          "Read-only inspection (recommended)",
          "Inspect devices and system status, and read logs or files when requested. No file changes, commands, desktop control, or administrator access.",
          readOnlyScope,
        )
      : el("p", {}, [
          "This app did not request any standard read-only permissions. To continue, explicitly approve the requested permissions, or leave without connecting.",
        ]),
    narrower
      ? option(
          "browser",
          "Browser access",
          "Use approved tabs and sites, including signed-in accounts. No file access, shell commands, desktop control or device administration.",
          browser,
        )
      : "",
    readOnlyScope
      ? option(
          "requested",
          "Full access (all requested permissions)",
          "Includes sensitive actions such as file changes and command execution when requested by the client and allowed by the device profile. Grant only if you trust it.",
          scope,
        )
      : option(
          "requested",
          "Approve requested elevated permissions",
          "These permissions are not read-only. Device and account policies still apply.",
          scope,
          true,
          narrower ? "radio" : "checkbox",
        ),
  ]);
}

export function consentPermissions(
  reviewerSession: boolean,
  pendingScope: string,
  readOnlyScope: string | undefined,
  scope: string,
): string {
  const readOnly = el("input", { type: "hidden", name: "grant_mode", value: "read_only" });
  if (reviewerSession) {
    return [
      el("p", {}, [el("span", { class: "badge" }, ["Review sandbox — synthetic data only"])]),
      el("p", {}, [
        "All review tools use synthetic data. Changes and commands are simulated only. Real devices and actions are inaccessible.",
      ]),
      el("p", {}, [el("span", { class: "scope-preview" }, [escapeText(pendingScope)])]),
      readOnly,
    ].join("");
  }
  const devices = renderConsentDeviceOptions(
    scopeList(scope).some((entry) => entry.startsWith("browser:")),
  );
  if (readOnlyScope && scopeList(readOnlyScope).length === scopeList(scope).length) {
    return [
      devices,
      el("p", {}, ["Read-only access"]),
      el("p", {}, [el("span", { class: "badge" }, [escapeText(readOnlyScope)])]),
      readOnly,
    ].join("");
  }
  return devices + choices(scope, readOnlyScope);
}
