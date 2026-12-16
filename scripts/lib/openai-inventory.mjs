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
  if (before.size !== installed.length || installed.some((name) => !before.has(name))) {
    throw new Error("Baseline must contain all 23 installed SSH Device Inspector tools.");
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
    missing: installed.filter((name) => !after.has(name)),
    added: [...after.keys()]
      .filter((name) => !before.has(name))
      .sort((left, right) => left.localeCompare(right, "en")),
    changed,
  };
}
