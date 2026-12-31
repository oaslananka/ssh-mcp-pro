import { reviewerBrowserSamples } from "./reviewer-browser.js";
import { reviewerDesktopSamples } from "./reviewer-desktop.js";
import { requireKnownToolCapability } from "./mcp-tool-auth.js";
import type { RemoteCapability, RemoteToolName } from "./types.js";
// Keep the signed-in production contract intact. These extra names are
// simulations only, never capabilities for production dispatch.
const reviewerNames = new Set<RemoteToolName>([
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
]);
export function canInspectSample(
  name: RemoteToolName,
  grants: readonly RemoteCapability[],
): boolean {
  const sampled = reviewerBrowserSamples.has(name) || reviewerDesktopSamples.has(name);
  if (!sampled && !reviewerNames.has(name)) return false;
  if (name === "list_hosts" || name === "list_agents" || name === "get_system_status")
    return grants.includes(requireKnownToolCapability(name));
  return (
    grants.includes("agents.read") &&
    grants.includes("hosts.read") &&
    grants.includes("system.read")
  );
}
