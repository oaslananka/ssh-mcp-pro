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
  browser_capture: {
    tab_id: 1,
    entries: [],
    next: 0,
    more: false,
    dropped: 0,
    pending_requests: 0,
    open_dialog: null,
  },
  browser_dialog: { tab_id: 1, handled: "dismiss" },
  browser_pdf: { tab_id: 1, mime_type: "application/pdf", bytes: 15, data: "JVBERi0xLjQKJSVFT0YK" },
  browser_emulate: { tab_id: 1, applied: ["viewport"], active: true },
  browser_evaluate: { tab_id: 1, ok: true, type: "string", value: "sample" },
  browser_reload_tab: { tab_id: 1, reloaded: true },
  browser_go_back: { tab_id: 1, moved: "back" },
  browser_go_forward: { tab_id: 1, moved: "forward" },
  browser_duplicate_tab: { tab_id: 1, new_tab_id: 2 },
  browser_move_tab: { tab_id: 1, index: 0 },
  browser_pin_tab: { tab_id: 1, pinned: true },
  browser_mute_tab: { tab_id: 1, muted: true },
  browser_set_zoom: { tab_id: 1, factor: 1 },
  browser_list_windows: {
    windows: [{ window_id: 1, focused: true, state: "normal", type: "normal" }],
  },
  browser_focus_window: { window_id: 1, focused: true },
  browser_set_window_state: { window_id: 1, state: "maximized" },
} satisfies Partial<Record<BrowserToolName, object>>;

export const reviewerBrowserSamples = new Map<string, object>(Object.entries(samples));
