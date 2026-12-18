import type { BrowserToolName } from "./types.js";

// Static samples only. Never resolve a profile, fetch a URL or reflect user input.
const origin = "https://example.invalid";
const tab = { tab_id: 1, origin, url: origin + "/demo", title: "Sample workspace" };
const samples = {
  browser_list_tabs: { tabs: [{ ...tab, mode: "control", active: true }] },
  browser_read_page: {
    title: tab.title,
    url: tab.url,
    origin,
    documentToken: "sample-document",
    text: "Synthetic workspace. No live page loaded.",
    truncated: false,
    sensitiveFieldsHidden: 0,
    elements: [
      { ref: "r1", tag: "button", label: "Preview", disabled: false },
      { ref: "r2", tag: "input", label: "Search", disabled: false },
    ],
  },
  browser_activate_tab: { tab_id: 1, activated: true, origin },
  browser_navigate: { tab_id: 1, url: tab.url, origin },
  browser_click: { ok: true, requiresConfirmation: false, clicked: "r1", label: "Preview" },
  browser_type: { ok: true, typedLength: 6, ref: "r2" },
  browser_press_keys: { ok: true, keys: ["Tab"] },
  browser_scroll: { ok: true, scrollX: 0, scrollY: 100 },
  browser_close_tab: { tab_id: 1, closed: true },
} satisfies Partial<Record<BrowserToolName, object>>;

export const reviewerBrowserSamples = new Map<string, object>(Object.entries(samples));
