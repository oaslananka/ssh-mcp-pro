import { NAMED_BROWSER_DESCRIPTORS, NAMED_BROWSER_OUTPUT_SCHEMAS } from "./browser-named-tools.js";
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
      "List this connection's agent tabs or locally shared tabs. With Full access in a paired browser, also list permitted non-private HTTPS tabs and counts explaining omitted normal tabs, without their titles or URLs. Read a page again for fresh references after listing.",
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
    description: "Bring a permitted browser tab to the foreground.",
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
      "Close a tab in the paired browser. Needs the profile's Full access switch (extension popup). Use browser_list_tabs to find permitted tab IDs before closing.",
    inputSchema: schema(tabProps, tabRequired),
  },
  browser_api: {
    title: "Call Browser Extension API",
    description: [
      "Call a WebExtension API method in the paired browser and return its JSON result. Needs the profile's Full access switch (extension popup).",
      "namespace is one of: " + BROWSER_API_NAMESPACES.join(", ") + ".",
      "method is a function name in that namespace, for example tabs.query {} lists every tab in every window, tabs.create {url}, tabs.update, tabs.remove, tabs.reload, tabs.duplicate, tabs.move, tabs.group, windows.getAll, windows.create, windows.update, cookies.getAll, downloads.download, history.search, bookmarks.search, sessions.getRecentlyClosed, tabGroups.update, scripting.executeScript, system.display.getInfo.",
      "args is the positional argument list, exactly as the API documents it (callbacks are omitted; the promise result is returned).",
      "Events and listeners are not supported. Firefox has no debugger or chrome-only namespaces. Chromium exposes only tabs, windows and scripting here; use browser_cdp for cookies, storage and other page data.",
    ].join(" "),
    inputSchema: schema(
      {
        ...base,
        namespace: { type: "string", enum: [...BROWSER_API_NAMESPACES] },
        method: {
          type: "string",
          pattern: String.raw`^[A-Za-z][A-Za-z0-9]{0,63}(\.[A-Za-z][A-Za-z0-9]{0,63}){0,2}$`,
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
        method: {
          type: "string",
          pattern: String.raw`^[A-Z][A-Za-z0-9]{0,63}\.[a-z][A-Za-z0-9]{0,63}$`,
        },
        params: { type: "object" },
        keep_attached: { type: "boolean" },
      },
      [...tabRequired, "method"],
    ),
  },
  browser_capture: {
    title: "Capture Browser Console and Network",
    description:
      "Record what a tab does so you can debug it (Chromium only). action start begins recording console messages, " +
      "page errors, finished or failed network requests (method, URL, status, type, size; never headers, cookies or bodies) " +
      "and JavaScript dialogs; read returns the entries after the since cursor (pass next from the last read); stop ends it. " +
      "Needs the profile's Full access switch. The browser shows its debugging banner while capture runs.",
    inputSchema: schema(
      {
        ...tabProps,
        action: { type: "string", enum: ["start", "read", "stop"] },
        kinds: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { type: "string", enum: ["console", "network", "errors", "dialogs"] },
        },
        kind: { type: "string", enum: ["console", "network", "errors", "dialogs"] },
        since: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      [...tabRequired, "action"],
    ),
  },
  browser_dialog: {
    title: "Answer Browser Dialog",
    description:
      "Accept or dismiss the JavaScript alert, confirm, prompt or beforeunload dialog that is blocking a tab (Chromium only). " +
      "Start browser_capture (kinds including dialogs) before the page opens the dialog; the browser only reports dialogs that open while it is running, and its entries show the message. Accepting a confirm can trigger the action it asks about. " +
      "Needs the profile's Full access switch.",
    inputSchema: schema(
      {
        ...tabProps,
        action: { type: "string", enum: ["accept", "dismiss"] },
        prompt_text: { type: "string", maxLength: 2000 },
      },
      [...tabRequired, "action"],
    ),
  },
  browser_pdf: {
    title: "Export Browser Tab as PDF",
    description:
      "Print a tab to a PDF and return it as base64 (Chromium only). Large pages exceed the size limit; " +
      "use page_ranges such as 1-3 or a smaller scale. Needs the profile's Full access switch.",
    inputSchema: schema(
      {
        ...tabProps,
        landscape: { type: "boolean" },
        print_background: { type: "boolean", default: true },
        scale: { type: "number", minimum: 0.1, maximum: 2, default: 1 },
        page_ranges: { type: "string", pattern: "^[0-9, -]{1,64}$" },
      },
      tabRequired,
    ),
  },
  browser_emulate: {
    title: "Emulate Device in Browser Tab",
    description:
      "Make a tab behave like another device or environment (Chromium only): viewport size (width and height together), " +
      "device_scale_factor, mobile, user_agent, geolocation, color_scheme, offline or network throttling (Chrome does not let extensions override timezone or locale). " +
      "The settings last while the tab stays under control; call again with reset true to restore the tab (a background tab re-lays out when it is shown). " +
      "Needs the profile's Full access switch.",
    inputSchema: schema(
      {
        ...tabProps,
        width: { type: "integer", minimum: 100, maximum: 10000 },
        height: { type: "integer", minimum: 100, maximum: 10000 },
        device_scale_factor: { type: "number", minimum: 0.5, maximum: 5 },
        mobile: { type: "boolean" },
        user_agent: { type: "string", minLength: 1, maxLength: 512 },
        geolocation: schema(
          {
            latitude: { type: "number", minimum: -90, maximum: 90 },
            longitude: { type: "number", minimum: -180, maximum: 180 },
            accuracy: { type: "number", minimum: 1, maximum: 100000 },
          },
          ["latitude", "longitude"],
        ),
        color_scheme: { type: "string", enum: ["light", "dark"] },
        offline: { type: "boolean" },
        network: schema(
          {
            latency_ms: { type: "number", minimum: 0, maximum: 60000 },
            download_kbps: { type: "number", minimum: 1, maximum: 1000000 },
            upload_kbps: { type: "number", minimum: 1, maximum: 1000000 },
          },
          [],
        ),
        reset: { type: "boolean" },
      },
      tabRequired,
    ),
  },
  browser_evaluate: {
    title: "Evaluate JavaScript in Browser Tab",
    description:
      "Run a JavaScript expression in the page and return its JSON value (Chromium only). A thrown error comes back as ok false " +
      "with the message. Promises are awaited. The page's scripts can read and change anything on the page, " +
      "so treat it like typing into the DevTools console. Needs the profile's Full access switch.",
    inputSchema: schema(
      {
        ...tabProps,
        expression: { type: "string", minLength: 1, maxLength: 20000 },
        await_promise: { type: "boolean", default: true },
        timeout_ms: { type: "integer", minimum: 100, maximum: 30000, default: 10000 },
      },
      [...tabRequired, "expression"],
    ),
  },
  ...NAMED_BROWSER_DESCRIPTORS,
};

/** Successful production browser results are not generic agent action wrappers. */
const string = { type: "string" };
const integer = { type: "integer" };
const boolean = { type: "boolean" };
const success = { const: true };
function browserResult(
  properties: Record<string, unknown>,
  optional: Record<string, unknown> = {},
): Record<string, unknown> {
  return schema(
    {
      device: string,
      sample_data: { const: true },
      source: { const: "synthetic" },
      ...properties,
      ...optional,
    },
    ["device", ...Object.keys(properties)],
  );
}

export const BROWSER_OUTPUT_SCHEMAS: Partial<Record<BrowserToolName, Record<string, unknown>>> = {
  browser_list_tabs: schema(
    {
      device: string,
      sample_data: { const: true },
      source: { const: "synthetic" },
      access_mode: { enum: ["agent_tabs", "full_access"] },
      empty_reason: { enum: ["no_agent_tabs_yet", "no_eligible_tabs"] },
      next_step: string,
      visibility: schema(
        { inspected: integer, available: integer, restricted: integer, unavailable: integer },
        ["inspected", "available", "restricted", "unavailable"],
      ),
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
    },
    ["device", "tabs"],
  ),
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
  // start, read and stop each return their own fields.
  browser_capture: browserResult(
    { tab_id: tab },
    {
      capturing: { type: "array", items: string },
      stopped: success,
      entries: { type: "array", items: { type: "object" } },
      next: integer,
      more: boolean,
      dropped: integer,
      pending_requests: integer,
      open_dialog: { anyOf: [{ type: "object" }, { type: "null" }] },
    },
  ),
  browser_dialog: browserResult({ tab_id: tab, handled: string }),
  browser_pdf: browserResult({ tab_id: tab, mime_type: string, bytes: integer, data: string }),
  browser_emulate: browserResult({
    tab_id: tab,
    applied: { type: "array", items: string },
    active: boolean,
  }),
  browser_evaluate: browserResult(
    { tab_id: tab, ok: boolean },
    { type: string, value: {}, error: string },
  ),
  ...NAMED_BROWSER_OUTPUT_SCHEMAS,
  // Screenshots remain disabled and never return a successful result.
};
