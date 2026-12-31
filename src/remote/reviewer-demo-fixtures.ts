import { reviewerBrowserSamples } from "./reviewer-browser.js";
import { reviewerDesktopSamples } from "./reviewer-desktop.js";
import { sanitizeAgent, safeError } from "./http-util.js";
import { createAgentPolicy } from "./policy.js";
import { REVIEWER_DEMO_USER_ID, type RemoteAgentRecord, type RemoteToolName } from "./types.js";

const SAMPLE_POLICY = createAgentPolicy("read-only");
const SAMPLE_CREATED_AT = "2026-11-01T09:00:00.000Z";
/** SHA-256 of the sample file content, "sample ready" and a line break. */
const SAMPLE_FILE_SHA256 = "49b51ab26d107f21bc0d839d063bba150b8ad903899f17d084a5a32e0d67cea1";
const SAMPLE_STATUS_AT = "2026-11-18T10:30:00.000Z";

const SAMPLE_AGENTS: readonly RemoteAgentRecord[] = [
  {
    id: "sample-agent-linux-online",
    userId: REVIEWER_DEMO_USER_ID,
    alias: "reviewer-linux-online",
    status: "online",
    profile: "read-only",
    policy: SAMPLE_POLICY,
    policyVersion: SAMPLE_POLICY.version,
    hostMetadata: {
      hostname: "reviewer-linux-online",
      os: "Ubuntu 24.04 LTS",
      arch: "x86_64",
      platform: "linux",
    },
    lastSeenAt: SAMPLE_STATUS_AT,
    createdAt: SAMPLE_CREATED_AT,
    updatedAt: SAMPLE_STATUS_AT,
  },
  {
    id: "sample-agent-linux-offline",
    userId: REVIEWER_DEMO_USER_ID,
    alias: "reviewer-linux-offline",
    status: "offline",
    profile: "read-only",
    policy: SAMPLE_POLICY,
    policyVersion: SAMPLE_POLICY.version,
    hostMetadata: {
      hostname: "reviewer-linux-offline",
      os: "Debian 12",
      arch: "x86_64",
      platform: "linux",
    },
    lastSeenAt: "2026-11-17T18:45:00.000Z",
    createdAt: "2026-11-01T09:10:00.000Z",
    updatedAt: "2026-11-17T18:45:00.000Z",
  },
];

/** Known operations only: caller text is never echoed. */
const FILE_OPERATIONS = new Map([
  ["mkdir", "folder creation"],
  ["copy", "file copy"],
  ["move", "file move"],
  ["remove", "file deletion"],
]);

export function reviewerDemoToolResult(
  tool: RemoteToolName,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (tool === "list_hosts") {
    return {
      hosts: SAMPLE_AGENTS.map((agent) => ({
        id: agent.id,
        alias: agent.alias,
        status: agent.status,
        host: agent.hostMetadata,
      })),
      sample_data: true,
      source: "synthetic",
    };
  }
  if (tool === "list_agents") {
    return {
      agents: SAMPLE_AGENTS.map((agent) => sanitizeAgent(agent)),
      sample_data: true,
      source: "synthetic",
    };
  }
  if (tool === "get_system_status") {
    const selector =
      typeof args.agent_id_or_alias === "string" ? args.agent_id_or_alias.trim().toLowerCase() : "";
    const agent = SAMPLE_AGENTS.find(
      (candidate) =>
        candidate.id.toLowerCase() === selector || candidate.alias.toLowerCase() === selector,
    );
    if (!agent) throw safeError("AGENT_NOT_FOUND", "Sample device not found", 404);
    if (agent.status !== "online") {
      throw safeError("AGENT_OFFLINE", "Sample device is offline", 409);
    }
    return {
      sample_data: true,
      source: "synthetic",
      action: {
        status: "ok",
        exit_code: 0,
        stdout: [
          "SYNTHETIC SAMPLE DATA — no command was executed.",
          `Hostname: ${agent.hostMetadata?.hostname ?? agent.alias}`,
          `Operating system: ${agent.hostMetadata?.os ?? "Linux"}`,
          `Architecture: ${agent.hostMetadata?.arch ?? "x86_64"}`,
          "Uptime: 12 days, 4 hours",
          "Load average: 0.08, 0.05, 0.03",
          "Disk /: 34% used (68 GB of 200 GB)",
        ].join("\n"),
        stderr: "",
        started_at: SAMPLE_STATUS_AT,
        finished_at: SAMPLE_STATUS_AT,
        truncated: false,
        synthetic: true,
      },
    };
  }
  const sample = { sample_data: true, source: "synthetic" };
  if (tool === "create_enrollment_token")
    return {
      ...sample,
      alias: "reviewer-linux-demo",
      dashboard_url: "https://example.invalid/review",
      next_step: "Simulation only. No enrollment link or token was issued.",
      requires_confirmation: true,
    };
  const selector =
    typeof args.agent_id_or_alias === "string" ? args.agent_id_or_alias.trim().toLowerCase() : "";
  const device = SAMPLE_AGENTS.find((a) => a.alias === selector || a.id === selector);
  if (tool === "get_audit_events" && args.agent_id_or_alias === undefined)
    return {
      ...sample,
      events: [
        {
          action: "sample_device_online",
          alias: "reviewer-linux-online",
          created_at: SAMPLE_STATUS_AT,
          synthetic: true,
        },
      ],
    };
  if (!device) throw safeError("AGENT_NOT_FOUND", "Sample device not found", 404);
  if (tool === "get_audit_events")
    return {
      ...sample,
      events: [
        {
          action: "sample_device_seen",
          alias: device.alias,
          created_at: device.lastSeenAt,
          synthetic: true,
        },
      ],
    };
  if (tool === "get_agent_install_command")
    return {
      ...sample,
      agent_id: device.id,
      alias: device.alias,
      commands: { notice: "Sample only. No installer or credentials issued." },
      token_recoverable: false,
    };
  if (tool === "update_agent_policy" || tool === "revoke_agent")
    return {
      ...sample,
      agent: {
        ...sanitizeAgent(device),
        synthetic: true,
        preview:
          tool === "revoke_agent" ? "Would revoke sample access" : "Would update the sample policy",
        applied: false,
      },
    };
  if (device.status !== "online") throw safeError("AGENT_OFFLINE", "Sample device is offline", 409);

  const screen = reviewerBrowserSamples.get(tool) ?? reviewerDesktopSamples.get(tool);
  if (screen) return { ...sample, device: device.alias, ...structuredClone(screen) };

  // No caller-provided command, path or content is interpreted or echoed.
  const processId = "sample-process-1";
  if (
    (tool === "process_read" || tool === "process_stop" || tool === "process_input") &&
    args.process_id !== processId
  )
    throw safeError("POLICY_DENIED", "Use sample-process-1 from the simulated process start", 403);
  const previews: Partial<Record<RemoteToolName, unknown>> = {
    tail_logs: ["09:00 sample-api started", "09:01 health check passed"],
    restart_service: { service: "sample-api", would_restart: true },
    file_search: { matches: ["/demo/report.txt", "/demo/notes.txt"] },
    file_content_search: { matches: [{ path: "/demo/report.txt", line: 1, text: "sample ready" }] },
    file_read: { path: "/demo/report.txt", content: "sample ready\n" },
    file_write: { path: "/demo/report.txt", would_write: true },
    file_replace: {
      path: "/demo/report.txt",
      would_replace: 1,
      before: "sample ready",
      after: "sample updated",
      before_sha256: SAMPLE_FILE_SHA256,
    },
    file_inspect:
      args.operation === "list"
        ? { entries: ["notes.txt", "report.txt"] }
        : { type: "file", size: 13 },
    file_manage: {
      path: "/demo/report.txt",
      preview: `Sample ${FILE_OPERATIONS.get(String(args.operation)) ?? "file operation"}`,
      would_change: 1,
    },
    run_shell: { stdout: "reviewer-linux-online", executed: false },
    run_shell_as_root: { stdout: "sample service healthy", executed: false, elevated: false },
    process_start: { process_id: processId, state: "running" },
    process_read: { process_id: processId, output: "sample job 50% complete", cursor: 1 },
    process_input: { process_id: processId, would_accept: true },
    process_stop: { process_id: processId, state: "stopped" },
  };
  const preview = new Map(Object.entries(previews)).get(tool);
  if (!preview) throw safeError("INVALID_SCOPE", "Unknown sample tool", 403);
  return {
    ...sample,
    action: {
      synthetic: true,
      status: "ok",
      executed: false,
      applied: false,
      exit_code: 0,
      stdout:
        "SYNTHETIC SAMPLE DATA: no command was executed or change applied.\n" +
        JSON.stringify(preview),
      stderr: "",
      started_at: SAMPLE_STATUS_AT,
      finished_at: SAMPLE_STATUS_AT,
      truncated: false,
      preview,
    },
  };
}
