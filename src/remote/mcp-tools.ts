import type { RemoteCapability, RemotePrincipal, RemoteToolName } from "./types.js";
import { REMOTE_TOOLS, TOOL_CAPABILITY_MAP, isBrowserTool } from "./types.js";
import { BROWSER_TOOL_DESCRIPTORS } from "./mcp-tools-browser.js";
import { buildRemoteToolAnnotations, type ToolAnnotations } from "./mcp-tool-annotations.js";
import { DEVICE_OVERVIEW_RESOURCE_URI } from "./device-overview-app.js";
import { DESKTOP_VIEWER_RESOURCE_URI } from "./desktop-viewer-app.js";
import { DESKTOP_OUTPUT_SCHEMAS, DESKTOP_TOOL_DESCRIPTORS } from "./mcp-tools-desktop.js";
export { type ToolAnnotations } from "./mcp-tool-annotations.js";

interface RemoteToolDescriptor {
  name: RemoteToolName;
  title: string;
  description: string;
  capability: RemoteCapability;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  annotations?: ToolAnnotations;
  _meta?: Record<string, unknown>;
}

const agentSelector = {
  type: "string",
  description:
    "Agent ID or alias visible to the authenticated account; reviewer sandbox uses sample aliases.",
};

const limitSchema = {
  type: "integer",
  minimum: 1,
  maximum: 200,
  default: 50,
};

// Every hosted MCP tool returns structuredContent. Exposing the actual
// top-level result shape helps clients validate responses and plan follow-up
// calls without assuming an arbitrary JSON blob.
const ACTION_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: { action: { type: "object" } },
  required: ["action"],
};

const SYNTHETIC_OUTPUT_PROPERTIES = {
  sample_data: { type: "boolean" },
  source: { type: "string", enum: ["synthetic"] },
};

const REMOTE_OUTPUT_SCHEMAS: Partial<Record<RemoteToolName, Record<string, unknown>>> = {
  ...DESKTOP_OUTPUT_SCHEMAS,
  list_hosts: {
    type: "object",
    properties: {
      hosts: { type: "array", items: { type: "object" } },
      ...SYNTHETIC_OUTPUT_PROPERTIES,
    },
    required: ["hosts"],
  },
  list_agents: {
    type: "object",
    properties: {
      agents: { type: "array", items: { type: "object" } },
      ...SYNTHETIC_OUTPUT_PROPERTIES,
    },
    required: ["agents"],
  },
  get_system_status: {
    type: "object",
    properties: { action: { type: "object" }, ...SYNTHETIC_OUTPUT_PROPERTIES },
    required: ["action"],
  },
  create_enrollment_token: {
    type: "object",
    properties: {
      agent_id: { type: "string" },
      alias: { type: "string" },
      commands: { type: "object" },
      enrollment_token: { type: "string" },
    },
    required: ["agent_id", "alias", "commands", "enrollment_token"],
  },
  get_agent_install_command: {
    type: "object",
    properties: {
      agent_id: { type: "string" },
      alias: { type: "string" },
      commands: { type: "object" },
      token_recoverable: { type: "boolean" },
    },
    required: ["agent_id", "alias", "commands", "token_recoverable"],
  },
  update_agent_policy: {
    type: "object",
    properties: { agent: { type: "object" } },
    required: ["agent"],
  },
  revoke_agent: {
    type: "object",
    properties: { agent: { type: "object" } },
    required: ["agent"],
  },
  get_audit_events: {
    type: "object",
    properties: { events: { type: "array", items: { type: "object" } } },
    required: ["events"],
  },
};

const descriptors: Record<
  RemoteToolName,
  Omit<RemoteToolDescriptor, "name" | "capability" | "outputSchema" | "annotations"> & {
    title: string;
  }
> = {
  list_hosts: {
    title: "List Hosts",
    description:
      "List host aliases visible to the authenticated account; reviewer sandbox returns synthetic sample hosts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  list_agents: {
    title: "List Devices",
    description:
      "List agents visible to the authenticated account; reviewer sandbox returns synthetic sample devices.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  create_enrollment_token: {
    title: "Create Enrollment Token",
    description: "Create a one-time token and install command for enrolling a new outbound agent.",
    inputSchema: {
      type: "object",
      required: ["alias"],
      properties: {
        alias: { type: "string", minLength: 1, maxLength: 80 },
        labels: { type: "array", items: { type: "string" }, default: [] },
        requested_profile: {
          type: "string",
          enum: ["read-only", "operations", "full-admin"],
          default: "read-only",
        },
      },
      additionalProperties: false,
    },
  },
  get_agent_install_command: {
    title: "Get Device Install Command",
    description: "Return npm-based install/run commands for a pending or enrolled agent.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias"],
      properties: { agent_id_or_alias: agentSelector },
      additionalProperties: false,
    },
  },
  get_system_status: {
    title: "Get System Status",
    description:
      "Collect basic OS, uptime, load, and disk status from an online agent; reviewer sandbox returns synthetic sample status.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias"],
      properties: { agent_id_or_alias: agentSelector, timeout_seconds: limitSchema },
      additionalProperties: false,
    },
  },
  tail_logs: {
    title: "Read Recent Logs",
    description: "Tail a configured system service unit or allowed log file through the agent.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "unit_or_file"],
      properties: {
        agent_id_or_alias: agentSelector,
        unit_or_file: { type: "string", minLength: 1 },
        lines: { type: "integer", minimum: 1, maximum: 500, default: 100 },
      },
      additionalProperties: false,
    },
  },
  restart_service: {
    title: "Restart Service",
    description: "Restart an allowlisted service through the agent local policy.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "service"],
      properties: { agent_id_or_alias: agentSelector, service: { type: "string", minLength: 1 } },
      additionalProperties: false,
    },
  },
  docker_ps: {
    title: "List Docker Containers",
    description: "List Docker containers on an agent host when Docker is available.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias"],
      properties: { agent_id_or_alias: agentSelector },
      additionalProperties: false,
    },
  },
  docker_logs: {
    title: "Read Docker Logs",
    description: "Read bounded Docker logs for an allowlisted container.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "container"],
      properties: {
        agent_id_or_alias: agentSelector,
        container: { type: "string", minLength: 1 },
        lines: { type: "integer", minimum: 1, maximum: 500, default: 100 },
      },
      additionalProperties: false,
    },
  },
  docker_restart: {
    title: "Restart Docker Container",
    description: "Restart an allowlisted Docker container through the agent local policy.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "container"],
      properties: { agent_id_or_alias: agentSelector, container: { type: "string", minLength: 1 } },
      additionalProperties: false,
    },
  },
  file_search: {
    title: "Find Files",
    description:
      "Find file names in locally allowed folders without reading file contents. Optional root_path narrows the search; results and scan depth are bounded.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "name_pattern"],
      properties: {
        agent_id_or_alias: agentSelector,
        name_pattern: {
          type: "string",
          minLength: 1,
          maxLength: 100,
          description:
            "Case-insensitive name fragment or * / ? wildcard pattern; cannot contain directory separators.",
        },
        root_path: {
          type: "string",
          minLength: 1,
          description: "Optional allowed folder. Omit to search all policy-allowed roots.",
        },
        max_depth: { type: "integer", minimum: 0, maximum: 5, default: 3 },
        max_results: { type: "integer", minimum: 1, maximum: 50, default: 20 },
        include_hidden: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
  },
  file_content_search: {
    title: "Search File Contents",
    description:
      "Find which allowed text files contain a literal phrase, with the first matching line and short snippet. " +
      "Defaults to all names; optional name_pattern narrows files. Case-insensitive by default. " +
      "Only scans up to 128 text files (128 KiB each); returns truncated when scan/output limits apply.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "query"],
      properties: {
        agent_id_or_alias: agentSelector,
        query: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Single-line literal text to find (not a regex).",
        },
        name_pattern: {
          type: "string",
          minLength: 1,
          maxLength: 100,
          description: "Optional filename fragment or * / ? wildcard; defaults to *.",
        },
        root_path: {
          type: "string",
          minLength: 1,
          description: "Optional allowed folder. Omit to search all locally approved roots.",
        },
        max_depth: { type: "integer", minimum: 0, maximum: 5, default: 3 },
        max_results: { type: "integer", minimum: 1, maximum: 50, default: 20 },
        include_hidden: { type: "boolean", default: false },
        case_sensitive: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
  },
  file_inspect: {
    title: "Inspect File or Folder",
    description:
      "Inspect an existing file/directory (stat) or list its immediate children (list). " +
      "Works on Linux, macOS, and Windows through the owner's enrolled agent.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "operation", "path"],
      properties: {
        agent_id_or_alias: agentSelector,
        operation: { type: "string", enum: ["stat", "list"] },
        path: {
          type: "string",
          minLength: 1,
          description: "Absolute path on the selected device.",
        },
        max_entries: { type: "integer", minimum: 1, maximum: 100, default: 50 },
      },
      additionalProperties: false,
    },
  },
  file_manage: {
    title: "Manage Files and Folders",
    description:
      "Create directories, copy/move files, or remove files/directories on an owned device. " +
      "Use run_shell for arbitrary installed applications; this generic file tool needs no app-specific connector.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "operation", "path"],
      properties: {
        agent_id_or_alias: agentSelector,
        operation: { type: "string", enum: ["mkdir", "copy", "move", "remove"] },
        path: {
          type: "string",
          minLength: 1,
          description: "Absolute source or target path on the selected device.",
        },
        destination_path: {
          type: "string",
          minLength: 1,
          description: "Required for copy and move.",
        },
        recursive: {
          type: "boolean",
          default: false,
          description: "Create parents or remove a directory tree when explicitly true.",
        },
        overwrite: {
          type: "boolean",
          default: false,
          description: "Overwrite an existing file/destination only if true.",
        },
      },
      additionalProperties: false,
    },
  },
  file_read: {
    title: "Read File",
    description: "Read an allowed text file; optional byte offsets and limits page large files.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "path"],
      properties: {
        agent_id_or_alias: agentSelector,
        path: { type: "string", minLength: 1 },
        offset_bytes: { type: "integer", minimum: 0, maximum: 2147483647 },
        max_bytes: { type: "integer", minimum: 4, maximum: 1048576 },
      },
      additionalProperties: false,
    },
  },
  file_write: {
    title: "Write File",
    description: "Write text content to an allowed path when files.write is enabled.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "path", "content"],
      properties: {
        agent_id_or_alias: agentSelector,
        path: { type: "string", minLength: 1 },
        content: { type: "string" },
        mode: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  file_replace: {
    title: "Replace File Content",
    description:
      "Preview or apply one exact text replacement in an allowed existing file. Preview first (default); apply requires expected_sha256 from preview. Both files.read and files.write must be granted.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "path", "old_text", "new_text"],
      properties: {
        agent_id_or_alias: agentSelector,
        path: { type: "string", minLength: 1 },
        old_text: { type: "string", minLength: 1, maxLength: 20000 },
        new_text: { type: "string", maxLength: 20000 },
        dry_run: { type: "boolean", default: true },
        expected_sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
      },
      additionalProperties: false,
    },
  },
  run_shell: {
    title: "Run Shell Command",
    description: "Run a bounded shell command. Disabled unless shell.exec is explicitly granted.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "command"],
      properties: {
        agent_id_or_alias: agentSelector,
        command: { type: "string", minLength: 1 },
        cwd: { type: "string" },
        timeout_seconds: { type: "integer", minimum: 1, maximum: 120 },
      },
      additionalProperties: false,
    },
  },
  process_start: {
    title: "Start Process",
    description:
      "Start a bounded interactive shell process on an enrolled agent. Use process_read to view output and process_stop to cancel. Requires shell.exec.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "command"],
      properties: {
        agent_id_or_alias: agentSelector,
        command: { type: "string", minLength: 1, maxLength: 4096 },
        cwd: { type: "string", minLength: 1 },
        max_runtime_seconds: { type: "integer", minimum: 1, maximum: 600, default: 300 },
      },
      additionalProperties: false,
    },
  },
  process_read: {
    title: "Read Process Output",
    description:
      "Read cursor-paged output and status for a managed shell process owned by the current user.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "process_id"],
      properties: {
        agent_id_or_alias: agentSelector,
        process_id: { type: "string", minLength: 1 },
        cursor: { type: "integer", minimum: 0, default: 0 },
        max_bytes: { type: "integer", minimum: 1024, maximum: 32768, default: 8192 },
      },
      additionalProperties: false,
    },
  },
  process_input: {
    title: "Send Process Input",
    description: "Send limited text to stdin of a running shell process owned by the current user.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "process_id", "input"],
      properties: {
        agent_id_or_alias: agentSelector,
        process_id: { type: "string", minLength: 1 },
        input: { type: "string", maxLength: 4096 },
        close_stdin: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
  },
  process_stop: {
    title: "Stop Process",
    description: "Terminate a managed shell process owned by the current user.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "process_id"],
      properties: {
        agent_id_or_alias: agentSelector,
        process_id: { type: "string", minLength: 1 },
      },
      additionalProperties: false,
    },
  },
  run_shell_as_root: {
    title: "Run Privileged Shell Command",
    description:
      "Run a bounded privileged command. Disabled unless sudo.exec is explicitly granted.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "command"],
      properties: {
        agent_id_or_alias: agentSelector,
        command: { type: "string", minLength: 1 },
        cwd: { type: "string" },
        timeout_seconds: { type: "integer", minimum: 1, maximum: 120 },
      },
      additionalProperties: false,
    },
  },
  update_agent_policy: {
    title: "Update Device Permissions",
    description: "Update an agent capability profile and local policy.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "policy"],
      properties: {
        agent_id_or_alias: agentSelector,
        policy: { type: "object" },
      },
      additionalProperties: false,
    },
  },
  revoke_agent: {
    title: "Revoke Device Access",
    description: "Revoke an agent so no new actions can be dispatched.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias"],
      properties: { agent_id_or_alias: agentSelector },
      additionalProperties: false,
    },
  },
  get_audit_events: {
    title: "Read Audit Events",
    description: "Read recent control-plane audit events for the authenticated user.",
    inputSchema: {
      type: "object",
      properties: {
        agent_id_or_alias: agentSelector,
        limit: limitSchema,
      },
      additionalProperties: false,
    },
  },
  ...DESKTOP_TOOL_DESCRIPTORS,
  ...BROWSER_TOOL_DESCRIPTORS,
};

/** MCP Apps views rendered by hosts that support the io.modelcontextprotocol/ui extension. */
const TOOL_UI_RESOURCES: ReadonlyMap<RemoteToolName, string> = new Map(
  Object.entries({
    list_agents: DEVICE_OVERVIEW_RESOURCE_URI,
    desktop_screenshot: DESKTOP_VIEWER_RESOURCE_URI,
  }) as Array<[RemoteToolName, string]>,
);

/** Short host progress labels (ChatGPT shows them while a call runs; others ignore them). */
const TOOL_INVOCATION_LABELS: ReadonlyMap<RemoteToolName, [string, string]> = new Map(
  Object.entries({
    list_agents: ["Checking your devices…", "Devices checked"],
    desktop_screenshot: ["Capturing the screen…", "Screen captured"],
    desktop_click: ["Clicking…", "Clicked"],
    desktop_type_text: ["Typing…", "Typed"],
    desktop_press_keys: ["Pressing keys…", "Keys pressed"],
  }) as Array<[RemoteToolName, [string, string]]>,
);

function toolMeta(name: RemoteToolName): Record<string, unknown> | undefined {
  const resourceUri = TOOL_UI_RESOURCES.get(name);
  const labels = TOOL_INVOCATION_LABELS.get(name);
  if (!resourceUri && !labels) return undefined;
  return {
    ...(resourceUri ? { ui: { resourceUri, visibility: ["model", "app"] } } : {}),
    ...(labels
      ? { "openai/toolInvocation/invoking": labels[0], "openai/toolInvocation/invoked": labels[1] }
      : {}),
  };
}

// Existing signed Docker actions remain dispatchable for v1.x clients. New clients
// discover generic shell/process operations instead of product-specific shortcuts.
const LEGACY_APP_SPECIFIC_TOOL_NAMES = new Set<RemoteToolName>([
  "docker_ps",
  "docker_logs",
  "docker_restart",
]);

export const REVIEWER_DEMO_TOOL_NAMES: ReadonlySet<RemoteToolName> = new Set([
  "list_hosts",
  "list_agents",
  "get_system_status",
]);

export function remoteToolAnnotations(name: RemoteToolName): ToolAnnotations {
  return buildRemoteToolAnnotations(name, descriptors[name].title);
}

export function listRemoteToolDescriptors(
  capabilities: readonly RemoteCapability[],
  provider?: RemotePrincipal["provider"],
): RemoteToolDescriptor[] {
  const allowed = new Set(capabilities);
  const reviewerOnly = provider === "demo";
  return REMOTE_TOOLS.filter(
    (name) =>
      (!reviewerOnly || REVIEWER_DEMO_TOOL_NAMES.has(name)) &&
      // Browser contracts remain private until the local consent and transport gates exist.
      !isBrowserTool(name) &&
      !LEGACY_APP_SPECIFIC_TOOL_NAMES.has(name) &&
      allowed.has(TOOL_CAPABILITY_MAP[name]) &&
      (name !== "file_replace" || allowed.has("files.read")),
  ).map((name) => {
    const { title, ...descriptor } = descriptors[name];
    const meta = toolMeta(name);
    return {
      name,
      title,
      capability: TOOL_CAPABILITY_MAP[name],
      outputSchema: REMOTE_OUTPUT_SCHEMAS[name] ?? ACTION_OUTPUT_SCHEMA,
      annotations: buildRemoteToolAnnotations(name, title),
      ...(meta ? { _meta: meta } : {}),
      ...descriptor,
    };
  });
}
