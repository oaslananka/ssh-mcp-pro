import { isDeepStrictEqual } from "node:util";

// Installed tool names observed on 2026-12-17. Never accept a smaller grant
// as the baseline for an update of this existing listing.
const installed = [
  "create_enrollment_token",
  "file_content_search",
  "file_inspect",
  "file_manage",
  "file_read",
  "file_replace",
  "file_search",
  "file_write",
  "get_agent_install_command",
  "get_audit_events",
  "get_system_status",
  "list_agents",
  "list_hosts",
  "process_input",
  "process_read",
  "process_start",
  "process_stop",
  "restart_service",
  "revoke_agent",
  "run_shell",
  "run_shell_as_root",
  "tail_logs",
  "update_agent_policy",
];

export const plannedBrowserTools = [
  "browser_activate_tab",
  "browser_click",
  "browser_close_tab",
  "browser_list_tabs",
  "browser_navigate",
  "browser_press_keys",
  "browser_read_page",
  "browser_scroll",
  "browser_type",
];

// Added after the 32-tool listing, so every desktop and named browser tool is reviewed.
export const plannedFullTools = [
  "browser_capture",
  "browser_dialog",
  "browser_duplicate_tab",
  "browser_emulate",
  "browser_evaluate",
  "browser_focus_window",
  "browser_go_back",
  "browser_go_forward",
  "browser_list_windows",
  "browser_move_tab",
  "browser_mute_tab",
  "browser_pdf",
  "browser_pin_tab",
  "browser_reload_tab",
  "browser_set_window_state",
  "browser_set_zoom",
  "desktop_click",
  "desktop_clipboard",
  "desktop_drag",
  "desktop_focus_window",
  "desktop_launch_app",
  "desktop_list_windows",
  "desktop_mouse_button",
  "desktop_move_mouse",
  "desktop_press_keys",
  "desktop_screenshot",
  "desktop_scroll",
  "desktop_type_text",
  "desktop_window_control",
];

const installedBaselines = [
  installed,
  [...installed, ...plannedBrowserTools],
  [...installed, ...plannedBrowserTools, ...plannedFullTools],
];

/** Whether a comparison added only a whole reviewed group of tools, or nothing. */
export function isPlannedAddition(added) {
  const expected = [
    plannedBrowserTools,
    plannedFullTools,
    [...plannedBrowserTools, ...plannedFullTools],
  ];
  return (
    added.length === 0 ||
    expected.some((group) =>
      isDeepStrictEqual(
        added,
        [...group].sort((left, right) => left.localeCompare(right, "en")),
      ),
    )
  );
}

function indexInventory(snapshot) {
  const page = snapshot?.result ?? snapshot;
  if (snapshot?.error || page?.nextCursor != null || !Array.isArray(page?.tools)) {
    throw new Error("Supply one complete, successful tools/list result with all pages combined.");
  }
  const tools = new Map();
  for (const tool of page.tools) {
    if (
      typeof tool?.name !== "string" ||
      !/^[a-zA-Z0-9_.-]{1,128}$/u.test(tool.name) ||
      tools.has(tool.name) ||
      tool.inputSchema?.type !== "object"
    ) {
      throw new Error("Invalid or duplicate tool descriptor in tools/list.");
    }
    tools.set(tool.name, tool);
  }
  return tools;
}

export function compareOpenAIInventory(baseline, candidate) {
  const before = indexInventory(baseline);
  const after = indexInventory(candidate);
  if (
    !installedBaselines.some(
      (names) => before.size === names.length && names.every((name) => before.has(name)),
    )
  ) {
    throw new Error("Expected a complete installed SSH MCP Pro inventory.");
  }
  const changed = [];
  for (const [name, oldTool] of before) {
    const newTool = after.get(name);
    if (!newTool) continue;
    const fields = [...new Set([...Object.keys(oldTool), ...Object.keys(newTool)])]
      .filter((field) => !isDeepStrictEqual(oldTool[field], newTool[field]))
      .sort((left, right) => left.localeCompare(right, "en"));
    if (fields.length) changed.push({ name, fields });
  }
  return {
    missing: [...before.keys()].filter((name) => !after.has(name)),
    added: [...after.keys()]
      .filter((name) => !before.has(name))
      .sort((left, right) => left.localeCompare(right, "en")),
    changed,
  };
}
