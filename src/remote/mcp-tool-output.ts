import { BROWSER_OUTPUT_SCHEMAS } from "./mcp-tools-browser.js";
import { DESKTOP_OUTPUT_SCHEMAS } from "./mcp-tools-desktop.js";
import type { RemoteToolName } from "./types.js";

// Every hosted MCP tool returns structuredContent. Exposing the actual
// top-level result shape helps clients validate responses and plan follow-up
// calls without assuming an arbitrary JSON blob.
export const ACTION_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: { action: { type: "object" } },
  required: ["action"],
};

const SYNTHETIC_OUTPUT_PROPERTIES = {
  sample_data: { type: "boolean" },
  source: { type: "string", enum: ["synthetic"] },
};

// Enrollment returns only the confirmation link and its display fields.
const enrollmentHandoff = {
  type: "object",
  properties: {
    ...SYNTHETIC_OUTPUT_PROPERTIES,
    alias: { type: "string" },
    dashboard_url: { type: "string" },
    next_step: { type: "string" },
    requires_confirmation: { type: "boolean", const: true },
  },
  required: ["alias", "dashboard_url", "next_step", "requires_confirmation"],
  additionalProperties: false,
};

/** Present only when the connection sees no device. */
const DEVICE_SETUP_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    state: { type: "string", enum: ["no_devices", "no_shared_devices"] },
    message: { type: "string" },
    url: { type: "string" },
  },
};

export const REMOTE_OUTPUT_SCHEMAS: Partial<Record<RemoteToolName, Record<string, unknown>>> = {
  ...DESKTOP_OUTPUT_SCHEMAS,
  ...BROWSER_OUTPUT_SCHEMAS,
  list_hosts: {
    type: "object",
    properties: {
      hosts: { type: "array", items: { type: "object" } },
      setup: DEVICE_SETUP_OUTPUT_SCHEMA,
      ...SYNTHETIC_OUTPUT_PROPERTIES,
    },
    required: ["hosts"],
  },
  list_agents: {
    type: "object",
    properties: {
      agents: { type: "array", items: { type: "object" } },
      setup: DEVICE_SETUP_OUTPUT_SCHEMA,
      ...SYNTHETIC_OUTPUT_PROPERTIES,
    },
    required: ["agents"],
  },
  get_system_status: {
    type: "object",
    properties: { action: { type: "object" }, ...SYNTHETIC_OUTPUT_PROPERTIES },
    required: ["action"],
  },
  ["create_enrollment_token"]: enrollmentHandoff,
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
