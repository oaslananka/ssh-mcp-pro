import type { BrowserToolName } from "./types.js";

type BrowserDescriptor = {
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

const device = { type: "string", minLength: 1, maxLength: 128 };
const browser = {
  description:
    "Use default with a paired browser ID. For a computer shared alongside its browser use paired:Chrome, paired:Edge, paired:Firefox or paired:Chromium. Specify the profile directly if ambiguous.",
  type: "string",
  minLength: 1,
  maxLength: 128,
};
const tab = { type: "integer", minimum: 0, maximum: 2147483647 };
const ref = { type: "string", minLength: 1, maxLength: 128 };
const base = { agent_id_or_alias: device, browser };
const tabProps = { ...base, tab_id: tab };

function schema(properties: Record<string, unknown>, required: string[]): Record<string, unknown> {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
}

/** Namespaces reachable through browser_api. Own-extension, identity and debugger APIs stay out. */
export const BROWSER_API_NAMESPACES = [
  "tabs",
  "windows",
  "tabGroups",
  "cookies",
  "downloads",
  "history",
  "bookmarks",
  "sessions",
  "readingList",
  "webNavigation",
  "scripting",
  "search",
  "topSites",
  "browsingData",
  "contentSettings",
  "notifications",
  "idle",
  "system",
  "management",
  "contextualIdentities",
  "find",
  "i18n",
] as const;

const tabRequired = ["agent_id_or_alias", "browser", "tab_id"];
const referenceRequired = [...tabRequired, "ref"];

/**
 * Draft contracts. They are not discoverable or executable until the local
 * consent, native bridge and actual browser enforcement are implemented.
 * Do not accept model-supplied approval flags or arbitrary code.
 */
export const BROWSER_TOOL_DESCRIPTORS: Record<BrowserToolName, BrowserDescriptor> = {
  browser_list_tabs: {
    title: "List Approved Browser Tabs",
    description:
      "List tabs opened by this AI connection in a paired browser, or locally shared tabs on a native device.",
    inputSchema: schema(base, ["agent_id_or_alias"]),
  },
  browser_screenshot: {
    title: "View Approved Browser Tab",
    description:
      "Temporarily unavailable pending safe exact-tab capture. Use browser_read_page for approved page text.",
    inputSchema: schema(tabProps, tabRequired),
  },
  browser_read_page: {
    title: "Read Approved Browser Page",
    description:
      "Read bounded, visible page content and approved element references; exclude sensitive fields.",
    inputSchema: schema(tabProps, tabRequired),
  },
  browser_activate_tab: {
    title: "Activate Approved Browser Tab",
    description: "Bring an approved agent tab or a locally shared tab to the foreground.",
    inputSchema: schema(tabProps, tabRequired),
  },
  browser_navigate: {
    title: "Navigate Approved Browser Tab",
    description:
      "Navigate an approved tab. For a paired browser profile, set tab_id to 0 to open a new agent tab on a permitted HTTPS site. Use browser='default' for that profile.",
    inputSchema: schema({ ...tabProps, url: { type: "string", minLength: 1, maxLength: 2048 } }, [
      ...tabRequired,
      "url",
    ]),
  },
  browser_click: {
    title: "Click Approved Page Element",
    description:
      "Click a current element reference. Consequential actions require separate local user approval.",
    inputSchema: schema({ ...tabProps, ref }, referenceRequired),
  },
  browser_type: {
    title: "Type Into Approved Page Field",
    description:
      "Enter text in a current, non-sensitive field. Never enter credentials, verification codes or payment details.",
    inputSchema: schema({ ...tabProps, ref, text: { type: "string", maxLength: 4096 } }, [
      ...referenceRequired,
      "text",
    ]),
  },
  browser_press_keys: {
    title: "Use Approved Page Navigation Key",
    description: "Use a limited page navigation key. No browser shortcuts or form submission keys.",
    inputSchema: schema(
      {
        ...tabProps,
        key: {
          type: "string",
          enum: [
            "Tab",
            "Escape",
            "ArrowUp",
            "ArrowDown",
            "ArrowLeft",
            "ArrowRight",
            "PageUp",
            "PageDown",
          ],
        },
      },
      [...tabRequired, "key"],
    ),
  },
  browser_scroll: {
    title: "Scroll Approved Browser Page",
    description: "Scroll a locally approved page by a bounded amount.",
    inputSchema: schema(
      { ...tabProps, delta_y: { type: "integer", minimum: -2000, maximum: 2000 } },
      [...tabRequired, "delta_y"],
    ),
  },
  browser_close_tab: {
    title: "Close Browser Tab",
    description:
      "Close a tab in the paired browser. Needs the profile's Full access switch (extension popup). Use browser_api with namespace tabs and method query to find tab ids.",
    inputSchema: schema(tabProps, tabRequired),
  },
  browser_api: {
    title: "Call Browser Extension API",
    description: [
      "Call a WebExtension API method in the paired browser and return its JSON result. Needs the profile's Full access switch (extension popup).",
      "namespace is one of: " + BROWSER_API_NAMESPACES.join(", ") + ".",
      "method is a function name in that namespace, for example tabs.query {} lists every tab in every window, tabs.create {url}, tabs.update, tabs.remove, tabs.reload, tabs.duplicate, tabs.move, tabs.group, windows.getAll, windows.create, windows.update, cookies.getAll, downloads.download, history.search, bookmarks.search, sessions.getRecentlyClosed, tabGroups.update, scripting.executeScript, system.display.getInfo.",
      "args is the positional argument list, exactly as the API documents it (callbacks are omitted; the promise result is returned).",
      "Events and listeners are not supported. Firefox has no debugger or chrome-only namespaces.",
    ].join(" "),
    inputSchema: schema(
      {
        ...base,
        namespace: { type: "string", enum: [...BROWSER_API_NAMESPACES] },
        method: {
          type: "string",
          pattern: "^[A-Za-z][A-Za-z0-9]{0,63}(\\.[A-Za-z][A-Za-z0-9]{0,63}){0,2}$",
        },
        args: { type: "array", maxItems: 8 },
      },
      ["agent_id_or_alias", "browser", "namespace", "method"],
    ),
  },
  browser_cdp: {
    title: "Send Chrome DevTools Protocol Command",
    description:
      "Send any Chrome DevTools Protocol command to a tab (Chromium only), for example Page.captureScreenshot, Runtime.evaluate, Input.dispatchMouseEvent, Input.dispatchKeyEvent, DOM.getDocument, Network.enable, Emulation.setDeviceMetricsOverride, Page.printToPDF. Needs the profile's Full access switch (extension popup). The debugger stays attached while the call runs and detaches afterwards unless keep_attached is true.",
    inputSchema: schema(
      {
        ...tabProps,
        method: { type: "string", pattern: "^[A-Z][A-Za-z0-9]{0,63}\\.[a-z][A-Za-z0-9]{0,63}$" },
        params: { type: "object" },
        keep_attached: { type: "boolean" },
      },
      [...tabRequired, "method"],
    ),
  },
};

/** Successful production browser results are not generic agent action wrappers. */
const string = { type: "string" };
const integer = { type: "integer" };
const boolean = { type: "boolean" };
const success = { const: true };
function browserResult(properties: Record<string, unknown>): Record<string, unknown> {
  return schema({ device: string, ...properties }, ["device", ...Object.keys(properties)]);
}

export const BROWSER_OUTPUT_SCHEMAS: Partial<Record<BrowserToolName, Record<string, unknown>>> = {
  browser_list_tabs: browserResult({
    tabs: {
      type: "array",
      items: schema(
        {
          tab_id: tab,
          title: string,
          url: string,
          origin: string,
          mode: { enum: ["read", "control"] },
          active: boolean,
        },
        ["tab_id", "title", "url", "origin", "mode", "active"],
      ),
    },
  }),
  browser_read_page: browserResult({
    title: string,
    url: string,
    origin: string,
    documentToken: string,
    text: string,
    truncated: boolean,
    sensitiveFieldsHidden: integer,
    elements: {
      type: "array",
      items: schema(
        { ref: string, tag: string, role: string, type: string, label: string, disabled: boolean },
        ["ref", "tag", "label", "disabled"],
      ),
    },
  }),
  browser_activate_tab: browserResult({ tab_id: tab, activated: success, origin: string }),
  browser_navigate: browserResult({ tab_id: tab, url: string, origin: string }),
  browser_click: browserResult({
    ok: success,
    requiresConfirmation: { const: false },
    clicked: string,
    label: string,
  }),
  browser_type: browserResult({ ok: success, typedLength: integer, ref: string }),
  browser_press_keys: browserResult({ ok: success, keys: { type: "array", items: string } }),
  browser_scroll: browserResult({ ok: success, scrollX: integer, scrollY: integer }),
  browser_close_tab: browserResult({ tab_id: tab, closed: success }),
  browser_api: browserResult({ namespace: string, method: string, result: {} }),
  browser_cdp: browserResult({ method: string, result: {} }),
  // Screenshots remain disabled and never return a successful result.
};
