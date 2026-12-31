// Tool names only, so the shared type list can include them without an import cycle.
export const NAMED_BROWSER_TOOLS = [
  "browser_reload_tab",
  "browser_go_back",
  "browser_go_forward",
  "browser_duplicate_tab",
  "browser_move_tab",
  "browser_pin_tab",
  "browser_mute_tab",
  "browser_set_zoom",
  "browser_list_windows",
  "browser_focus_window",
  "browser_set_window_state",
] as const;

export type NamedBrowserToolName = (typeof NAMED_BROWSER_TOOLS)[number];

/** Every named tool changes or inspects the live browser, so all need control. */
export const NAMED_BROWSER_CAPABILITIES = Object.fromEntries(
  NAMED_BROWSER_TOOLS.map((name) => [name, "browser.control"]),
) as Record<NamedBrowserToolName, "browser.control">;
