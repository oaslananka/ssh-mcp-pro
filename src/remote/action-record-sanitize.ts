import type { ActionResultEnvelope, RemoteToolName } from "./types.js";
import { isBrowserTool, isDesktopTool } from "./types.js";

/** Keep managed process command and stdin payloads out of durable action metadata. */
export function safeStoredActionArgs(
  tool: RemoteToolName,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (isBrowserTool(tool)) return { redacted: true };
  if (tool === "process_start") return { ...args, command: "[redacted]" };
  if (tool === "process_input") return { ...args, input: "[redacted]" };
  if (tool === "file_content_search") return { ...args, query: "[redacted]" };
  if (tool === "file_write" && "content" in args) return { ...args, content: "[redacted]" };
  if (tool === "desktop_type_text" && "text" in args) return { ...args, text: "[redacted]" };
  if (tool === "desktop_clipboard" && "text" in args) return { ...args, text: "[redacted]" };
  // The launched program stays visible for audit; its arguments may carry secrets.
  if (tool === "desktop_launch_app" && "args" in args) return { ...args, args: "[redacted]" };
  return args;
}

/** Screen images and typed text never enter durable action records. */
export function safeStoredActionResult(
  tool: RemoteToolName,
  result: ActionResultEnvelope,
): ActionResultEnvelope {
  if (isBrowserTool(tool)) {
    const stored = { ...result, stdout: "[browser result omitted]" };
    delete stored.stderr;
    delete stored.message;
    return stored;
  }
  if (!isDesktopTool(tool) || result.stdout === undefined) return result;
  let summary = "[desktop result omitted]";
  try {
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    delete parsed.image;
    // Clipboard contents never enter durable action records.
    if (tool === "desktop_clipboard") delete parsed.text;
    summary = JSON.stringify(parsed);
  } catch {
    // Keep the generic placeholder.
  }
  return { ...result, stdout: summary };
}
