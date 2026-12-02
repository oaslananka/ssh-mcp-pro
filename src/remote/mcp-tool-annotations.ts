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
]);

// These hints communicate potential impact to AI clients, not the permission
// decision. Arbitrary shell commands and administrative enrollment/policy
// changes can mutate state even when an individual invocation does not.
const DESTRUCTIVE_REMOTE_TOOLS = new Set<RemoteToolName>([
  "create_enrollment_token",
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
]);

// Only control-plane inventory and audit reads are confined to the server's
// own records. Reading a remote device still crosses an external boundary.
const INTERNAL_REMOTE_READS = new Set<RemoteToolName>([
  "list_hosts",
  "list_agents",
  "get_agent_install_command",
  "get_audit_events",
]);

const REMOTE_TOOL_TITLES: Record<RemoteToolName, string> = {
  list_hosts: "List Hosts",
  list_agents: "List Devices",
  create_enrollment_token: "Create Enrollment Token",
  get_agent_install_command: "Get Device Install Command",
  get_system_status: "Get System Status",
  tail_logs: "Read Recent Logs",
  restart_service: "Restart Service",
  docker_ps: "List Docker Containers",
  docker_logs: "Read Docker Logs",
  docker_restart: "Restart Docker Container",
  file_search: "Find Files",
  file_content_search: "Search File Contents",
  file_read: "Read File",
  file_write: "Write File",
  file_replace: "Replace File Content",
  file_inspect: "Inspect File or Folder",
  file_manage: "Manage Files and Folders",
  run_shell: "Run Shell Command",
  process_start: "Start Process",
  process_read: "Read Process Output",
  process_input: "Send Process Input",
  process_stop: "Stop Process",
  run_shell_as_root: "Run Privileged Shell Command",
  update_agent_policy: "Update Device Permissions",
  revoke_agent: "Revoke Device Access",
  get_audit_events: "Read Audit Events",
};

export function remoteToolAnnotations(name: RemoteToolName): ToolAnnotations {
  const isReadOnly = READ_ONLY_REMOTE_TOOLS.has(name);
  const isDestructive = DESTRUCTIVE_REMOTE_TOOLS.has(name);
  return {
    title: REMOTE_TOOL_TITLES[name],
    readOnlyHint: isReadOnly,
    destructiveHint: isDestructive,
    idempotentHint: isReadOnly,
    openWorldHint: !INTERNAL_REMOTE_READS.has(name),
  };
}
