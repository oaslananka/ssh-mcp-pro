import { escape as escapeText } from "html-escaper";
import { scopeList } from "./http-util.js";
import { browserConsentScope } from "./oauth-consent-scopes.js";
import { renderConsentDeviceOptions } from "./oauth-post-login-consent.js";
import { el } from "./web-markup.js";

function canRunCommands(scope: string): boolean {
  const scopes = scopeList(scope);
  return scopes.includes("shell:exec") || scopes.includes("sudo:exec");
}

function shellScopeNote(scope: string): string {
  if (!canRunCommands(scope)) return "";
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
    ]),
  ]);
}

/** The one question everybody answers: look only, or act as well. */
function accessChoice(scope: string, readOnlyScope: string | undefined, hasBrowser: boolean) {
  const elevatedInput = hasBrowser ? "radio" : "checkbox";
  const changes = canRunCommands(scope)
    ? "change files, manage services and run commands"
    : "change files and restart services";
  return el("fieldset", { class: "permission-options" }, [
    el("legend", {}, ["What may this app do?"]),
    readOnlyScope
      ? option(
          "read_only",
          "View only (recommended)",
          "See device status and read logs or files. It cannot change files, run commands or control the desktop.",
          readOnlyScope,
        )
      : el("p", {}, [
          "This app did not request any standard read-only permissions. To continue, explicitly approve the requested permissions, or leave without connecting.",
        ]),
    readOnlyScope
      ? option(
          "requested",
          "Full access",
          `Also ${changes}, within what each device allows. Choose this only for an app you trust.`,
          scope,
        )
      : option(
          "requested",
          "Approve requested elevated permissions",
          "These permissions are not read-only. Device and account policies still apply.",
          scope,
          true,
          elevatedInput,
        ),
  ]);
}

function exactPermissions(scope: string): string {
  return el("p", { class: "exact-permissions" }, [
    "Permissions this app asked for: ",
    el("span", { class: "scope-preview" }, [escapeText(scope)]),
  ]);
}

/** Choices most people never need; the defaults apply while this stays closed. */
function moreOptions(scope: string, browserScope: string | undefined): string {
  return el("details", { class: "more-options" }, [
    el("summary", {}, ["More options"]),
    browserScope
      ? el("fieldset", { class: "permission-options" }, [
          el("legend", {}, ["Browser only"]),
          option(
            "browser",
            "Browser access",
            "Use approved tabs and sites, including signed-in accounts. No file access, shell commands, desktop control or device administration.",
            browserScope,
          ),
        ])
      : "",
    renderConsentDeviceOptions(scopeList(scope).some((entry) => entry.startsWith("browser:"))),
    exactPermissions(scope),
  ]);
}

const DEVICE_DEFAULT_NOTE = el("p", { class: "device-default" }, [
  "It can use the devices in your account now, not ones you add later. To choose differently, open More options.",
]);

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
  if (readOnlyScope && scopeList(readOnlyScope).length === scopeList(scope).length) {
    return [
      el("p", {}, ["View only: it can see your devices but not change anything."]),
      DEVICE_DEFAULT_NOTE,
      moreOptions(scope, undefined),
      readOnly,
    ].join("");
  }
  const browser = browserConsentScope(scope);
  const narrower =
    browser && scopeList(browser).length < scopeList(scope).length ? browser : undefined;
  return [
    accessChoice(scope, readOnlyScope, narrower !== undefined),
    DEVICE_DEFAULT_NOTE,
    moreOptions(scope, narrower),
  ].join("");
}
