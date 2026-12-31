import type { RemoteToolName } from "./types.js";

export interface ToolAnnotations {
  title?: string;
  idempotentHint?: boolean;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
}

const READ_ONLY_REMOTE_TOOLS = new Set<RemoteToolName>([
  "list_hosts",
  "list_agents",
  "create_enrollment_token",
  "get_agent_install_command",
  "get_system_status",
  "tail_logs",
  "docker_ps",
  "docker_logs",
  "file_search",
  "file_content_search",
  "file_read",
  "file_inspect",
  "process_read",
  "get_audit_events",
  "desktop_screenshot",
  "desktop_list_windows",
  "browser_list_tabs",
  "browser_screenshot",
  "browser_read_page",
  "browser_list_windows",
]);

// These hints communicate potential impact to AI clients, not the permission
// decision. Arbitrary shell commands and administrative enrollment/policy
// changes can mutate state even when an individual invocation does not.
const DESTRUCTIVE_REMOTE_TOOLS = new Set<RemoteToolName>([
  "run_shell",
  "process_start",
  "process_input",
  "process_stop",
  "run_shell_as_root",
  "update_agent_policy",
  "revoke_agent",
  "file_write",
  "file_replace",
  "file_manage",
  "restart_service",
  "docker_restart",
  // A click, drag or keystroke can trigger any action of the focused application.
  "desktop_click",
  "desktop_drag",
  "desktop_type_text",
  "desktop_press_keys",
  "desktop_mouse_button",
  "desktop_window_control",
  "desktop_clipboard",
  "desktop_launch_app",
  "browser_navigate",
  "browser_click",
  "browser_type",
  "browser_press_keys",
  "browser_close_tab",
  "browser_api",
  "browser_cdp",
  "browser_dialog",
  "browser_evaluate",
  // Reloading or leaving a page discards unsaved input.
  "browser_reload_tab",
  "browser_go_back",
  "browser_go_forward",
]);

// Queries confined to an account's enrolled devices have a bounded destination.
const ACCOUNT_BOUND_TOOLS = new Set<RemoteToolName>([
  "get_system_status",
  "tail_logs",
  "file_search",
  "file_content_search",
  "file_read",
  "file_inspect",
  "process_read",
  "get_agent_install_command",
  "update_agent_policy",
  "revoke_agent",
  "restart_service",
  "file_write",
  "file_manage",
  "file_replace",
  "list_hosts",
  "list_agents",
  "create_enrollment_token",
  "get_audit_events",
]);

export function buildRemoteToolAnnotations(name: RemoteToolName, title: string): ToolAnnotations {
  const isReadOnly = READ_ONLY_REMOTE_TOOLS.has(name);
  const isDestructive = DESTRUCTIVE_REMOTE_TOOLS.has(name);
  return {
    title,
    readOnlyHint: isReadOnly,
    destructiveHint: isDestructive,
    idempotentHint: isReadOnly,
    openWorldHint: !ACCOUNT_BOUND_TOOLS.has(name),
  };
}
