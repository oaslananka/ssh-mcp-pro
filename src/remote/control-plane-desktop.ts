import { agentSupportsDesktop } from "./desktop-support.js";
import { isRecord, safeError } from "./http-util.js";
import type {
  RemotePrincipal,
  RemoteAgentRecord,
  RemoteToolName,
  RemoteCapability,
  ActionResultEnvelope,
} from "./types.js";
/**
 * Desktop results are shaped for MCP: geometry stays structured, and the
 * screen image is returned separately so the MCP layer can emit an image
 * content block instead of embedding base64 in structured JSON.
 */
export async function callDesktopTool(
  dispatch: (
    principal: RemotePrincipal,
    agent: RemoteAgentRecord,
    tool: RemoteToolName,
    capability: RemoteCapability,
    args: Record<string, unknown>,
  ) => Promise<ActionResultEnvelope>,
  principal: RemotePrincipal,
  agent: RemoteAgentRecord,
  tool: RemoteToolName,
  capability: RemoteCapability,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!agentSupportsDesktop(agent.hostMetadata?.agentVersion)) {
    throw safeError(
      "UNSUPPORTED_PLATFORM",
      "This device's agent is too old for desktop control. Update the agent on the device, then retry.",
      409,
    );
  }
  const result = await dispatch(principal, agent, tool, capability, args);
  if (result.status !== "ok") {
    throw safeError(
      result.error_code ?? "INTERNAL_ERROR",
      result.message ?? "The desktop action did not complete",
      422,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout ?? "{}");
  } catch {
    throw safeError("INTERNAL_ERROR", "The device returned an unreadable desktop result", 502);
  }
  if (!isRecord(parsed)) {
    throw safeError("INTERNAL_ERROR", "The device returned an unreadable desktop result", 502);
  }
  return { device: agent.alias, ...parsed };
}
