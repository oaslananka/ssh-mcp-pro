import { z } from "zod";
import {
  OPT_IN_CAPABILITIES,
  REMOTE_CAPABILITIES,
  REMOTE_ERROR_CODES,
  REMOTE_TOOLS,
  isBrowserTool,
  type ActionRequestEnvelope,
  type ActionResultEnvelope,
  type AgentHelloEnvelope,
  type AgentHostMetadata,
  type AgentPolicy,
  type PolicyUpdateEnvelope,
} from "./types.js";

const capabilitySchema = z.enum(REMOTE_CAPABILITIES);
const toolSchema = z.enum(REMOTE_TOOLS);
const errorCodeSchema = z.enum(REMOTE_ERROR_CODES);

const agentRuntimeHealthSchema = z
  .object({
    launchMode: z.enum(["supervised", "standalone"]).optional(),
    automaticUpdates: z.boolean().optional(),
    updateChannel: z.literal("stable").optional(),
    startupState: z
      .enum(["verified", "configured_unverified", "disabled", "recovery_required", "unknown"])
      .optional(),
    migrationPhase: z.string().min(1).max(64).optional(),
    recoveryFrom: z.string().min(1).max(64).optional(),
    nextAction: z.string().min(1).max(64).optional(),
    windowsTaskEnabled: z.boolean().optional(),
    updatePendingReason: z.enum(["busy_deferred", "check_pending"]).optional(),
  })
  .strict();

export const agentHostMetadataSchema = z
  .object({
    hostname: z.string().min(1).max(255),
    os: z.string().min(1).max(128),
    arch: z.string().min(1).max(64),
    platform: z.string().min(1).max(128),
    runtime_health: agentRuntimeHealthSchema.optional(),
  })
  .strict();

const optInCapabilities = new Set<string>(OPT_IN_CAPABILITIES);

// Opt-in capabilities stay optional: an absent key means disabled, and policies
// stored before the capability existed keep parsing and hashing unchanged.
const capabilityPolicyShape = Object.fromEntries(
  REMOTE_CAPABILITIES.map((capability) => [
    capability,
    optInCapabilities.has(capability) ? z.boolean().optional() : z.boolean(),
  ]),
) as Record<(typeof REMOTE_CAPABILITIES)[number], z.ZodBoolean>;

export const capabilityPolicySchema = z.object(capabilityPolicyShape).strict();

export const agentPolicySchema = z
  .object({
    profile: z.enum(["read-only", "operations", "full-admin", "custom"]),
    capabilities: capabilityPolicySchema,
    allowPaths: z.array(z.string()),
    denyPaths: z.array(z.string()),
    allowServices: z.array(z.string()),
    allowContainers: z.array(z.string()),
    maxOutputBytes: z.number().int().positive().max(10_000_000),
    maxActionTimeoutSeconds: z.number().int().positive().max(3600),
    version: z.number().int().positive(),
    allowBrowserOrigins: z.array(z.string().max(260)).max(50).optional(),
  })
  .strict();

export const agentHelloEnvelopeSchema = z
  .object({
    type: z.literal("agent.hello"),
    agent_id: z.string().min(1),
    timestamp: z.iso.datetime(),
    nonce: z.string().min(16),
    capabilities: z.array(capabilitySchema),
    agent_version: z.string().min(1).max(128),
    host: agentHostMetadataSchema,
    signature: z.string().min(1),
  })
  .strict();

export const actionRequestEnvelopeSchema = z
  .object({
    type: z.literal("action.request"),
    action_id: z.string().min(1),
    agent_id: z.string().min(1),
    user_id: z.string().min(1),
    connection_id: z
      .string()
      .regex(/^con_[0-9a-f]{32}$/u)
      .optional(),
    grant_revision: z.number().int().nonnegative().optional(),
    site_client: z.string().min(1).max(100).optional(),
    tool: toolSchema,
    capability: capabilitySchema,
    args: z.record(z.string(), z.unknown()),
    policy_version: z.number().int().positive(),
    issued_at: z.iso.datetime(),
    deadline: z.iso.datetime(),
    nonce: z.string().min(16),
    signature: z.string().min(1),
  })
  .strict()
  .refine(
    (action) =>
      action.site_client === undefined ||
      (action.agent_id.startsWith("agt_browser_") &&
        action.tool === "browser_navigate" &&
        action.args.tab_id === 0),
  )
  .refine(
    (action) =>
      isBrowserTool(action.tool)
        ? action.connection_id !== undefined &&
          !Object.hasOwn(action.args, "connection_id") &&
          !Object.hasOwn(action.args, "grant_revision")
        : action.connection_id === undefined && action.grant_revision === undefined,
    {
      message: "Browser actions require a separate signed connection identity",
      path: ["connection_id"],
    },
  );

export const actionResultEnvelopeSchema = z
  .object({
    type: z.literal("action.result"),
    action_id: z.string().min(1),
    agent_id: z.string().min(1),
    nonce: z.string().min(16),
    status: z.enum(["ok", "error"]),
    exit_code: z.number().int().optional(),
    stdout: z.string().optional(),
    stderr: z.string().optional(),
    started_at: z.iso.datetime(),
    finished_at: z.iso.datetime(),
    truncated: z.boolean(),
    next_offset_bytes: z.number().int().nonnegative().optional(),
    error_code: errorCodeSchema.optional(),
    message: z.string().optional(),
    signature: z.string().min(1),
  })
  .strict();

export const policyUpdateEnvelopeSchema = z
  .object({
    type: z.literal("policy.update"),
    agent_id: z.string().min(1),
    policy: agentPolicySchema,
    policy_version: z.number().int().positive(),
    issued_at: z.iso.datetime(),
    nonce: z.string().min(16),
    signature: z.string().min(1),
  })
  .strict();

export const controlPlaneEnvelopeSchema = z.discriminatedUnion("type", [
  actionRequestEnvelopeSchema,
  policyUpdateEnvelopeSchema,
]);

export function parseAgentHostMetadata(value: unknown): AgentHostMetadata {
  return agentHostMetadataSchema.parse(value);
}

export function parseAgentPolicy(value: unknown): AgentPolicy {
  return agentPolicySchema.parse(value);
}

export function parseAgentHelloEnvelope(value: unknown): AgentHelloEnvelope {
  return agentHelloEnvelopeSchema.parse(value);
}

export function parseActionRequestEnvelope(value: unknown): ActionRequestEnvelope {
  return actionRequestEnvelopeSchema.parse(value);
}

export function parseActionResultEnvelope(value: unknown): ActionResultEnvelope {
  return actionResultEnvelopeSchema.parse(value);
}

export function parsePolicyUpdateEnvelope(value: unknown): PolicyUpdateEnvelope {
  return policyUpdateEnvelopeSchema.parse(value);
}

export function parseControlPlaneEnvelope(
  value: unknown,
): ActionRequestEnvelope | PolicyUpdateEnvelope {
  return controlPlaneEnvelopeSchema.parse(value);
}
