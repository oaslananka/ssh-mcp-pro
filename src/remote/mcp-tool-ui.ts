import type { RemoteToolName } from "./types.js";
import { DEVICE_OVERVIEW_RESOURCE_URI } from "./device-overview-app.js";
import { DESKTOP_VIEWER_RESOURCE_URI } from "./desktop-viewer-app.js";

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

export function toolMeta(name: RemoteToolName): Record<string, unknown> {
  const resourceUri = TOOL_UI_RESOURCES.get(name);
  const labels = TOOL_INVOCATION_LABELS.get(name);
  return {
    ...(resourceUri ? { ui: { resourceUri, visibility: ["model", "app"] } } : {}),
    ...(labels
      ? { "openai/toolInvocation/invoking": labels[0], "openai/toolInvocation/invoked": labels[1] }
      : {}),
  };
}
