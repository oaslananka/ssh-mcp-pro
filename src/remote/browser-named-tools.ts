/**
 * Narrow tab and window tools. Each one runs a single fixed WebExtension call,
 * so paired extensions keep accepting `browser_api` and need no update.
 * Model-supplied namespaces, methods, URLs and code never reach these calls.
 */
import { NAMED_BROWSER_TOOLS, type NamedBrowserToolName } from "./browser-tool-names.js";
import { isRecord, safeError } from "./http-util.js";
import type { RemoteToolName } from "./types.js";

const WINDOW_STATES = ["normal", "minimized", "maximized", "fullscreen"] as const;
const MAX_ID = 2147483647;

const device = { type: "string", minLength: 1, maxLength: 128 };
const browser = {
  type: "string",
  minLength: 1,
  maxLength: 128,
  description: "The paired browser profile, or default.",
};
const id = { type: "integer", minimum: 0, maximum: MAX_ID };
const boolean = { type: "boolean" };
const string = { type: "string" };

function object(properties: Record<string, unknown>, required: string[]): Record<string, unknown> {
  return { type: "object", properties, required, additionalProperties: false };
}

function input(extra: Record<string, unknown>): Record<string, unknown> {
  const properties = { agent_id_or_alias: device, browser, ...extra };
  return object(properties, Object.keys(properties));
}

function output(properties: Record<string, unknown>): Record<string, unknown> {
  return object(
    { device: string, sample_data: { const: true }, source: { const: "synthetic" }, ...properties },
    ["device", ...Object.keys(properties)],
  );
}

const fullAccess = " Needs the profile's Full access switch (extension popup).";

export const NAMED_BROWSER_DESCRIPTORS: Record<
  NamedBrowserToolName,
  { title: string; description: string; inputSchema: Record<string, unknown> }
> = {
  browser_reload_tab: {
    title: "Reload Browser Tab",
    description: "Reload one tab. Unsaved form input on the page is lost." + fullAccess,
    inputSchema: input({ tab_id: id }),
  },
  browser_go_back: {
    title: "Go Back in Browser Tab",
    description: "Go back one entry in a tab's history." + fullAccess,
    inputSchema: input({ tab_id: id }),
  },
  browser_go_forward: {
    title: "Go Forward in Browser Tab",
    description: "Go forward one entry in a tab's history." + fullAccess,
    inputSchema: input({ tab_id: id }),
  },
  browser_duplicate_tab: {
    title: "Duplicate Browser Tab",
    description: "Open a copy of one tab and return the new tab ID." + fullAccess,
    inputSchema: input({ tab_id: id }),
  },
  browser_move_tab: {
    title: "Move Browser Tab",
    description:
      "Move a tab to a position in its window. Index 0 is first and -1 is last." + fullAccess,
    inputSchema: input({
      tab_id: id,
      index: { type: "integer", minimum: -1, maximum: 10000 },
    }),
  },
  browser_pin_tab: {
    title: "Pin or Unpin Browser Tab",
    description: "Set whether a tab is pinned." + fullAccess,
    inputSchema: input({ tab_id: id, pinned: boolean }),
  },
  browser_mute_tab: {
    title: "Mute or Unmute Browser Tab",
    description: "Set whether a tab's sound is muted." + fullAccess,
    inputSchema: input({ tab_id: id, muted: boolean }),
  },
  browser_set_zoom: {
    title: "Set Browser Tab Zoom",
    description: "Set a tab's zoom factor; 1 is 100 percent." + fullAccess,
    inputSchema: input({ tab_id: id, factor: { type: "number", minimum: 0.25, maximum: 5 } }),
  },
  browser_list_windows: {
    title: "List Browser Windows",
    description:
      "List the non-private windows of the paired browser with their state. Returns no page titles or URLs." +
      fullAccess,
    inputSchema: input({}),
  },
  browser_focus_window: {
    title: "Focus Browser Window",
    description: "Bring one browser window to the front." + fullAccess,
    inputSchema: input({ window_id: id }),
  },
  browser_set_window_state: {
    title: "Set Browser Window State",
    description: "Restore, minimize, maximize or full-screen one browser window." + fullAccess,
    inputSchema: input({ window_id: id, state: { type: "string", enum: [...WINDOW_STATES] } }),
  },
};

const tabResult = (properties: Record<string, unknown>) => output({ tab_id: id, ...properties });
const windowEntry = object({ window_id: id, focused: boolean, state: string, type: string }, [
  "window_id",
  "focused",
  "state",
  "type",
]);

export const NAMED_BROWSER_OUTPUT_SCHEMAS: Record<NamedBrowserToolName, Record<string, unknown>> = {
  browser_reload_tab: tabResult({ reloaded: { const: true } }),
  browser_go_back: tabResult({ moved: { const: "back" } }),
  browser_go_forward: tabResult({ moved: { const: "forward" } }),
  browser_duplicate_tab: tabResult({ new_tab_id: id }),
  browser_move_tab: tabResult({ index: { type: "integer", minimum: -1 } }),
  browser_pin_tab: tabResult({ pinned: boolean }),
  browser_mute_tab: tabResult({ muted: boolean }),
  browser_set_zoom: tabResult({ factor: { type: "number" } }),
  browser_list_windows: output({ windows: { type: "array", items: windowEntry } }),
  browser_focus_window: output({ window_id: id, focused: { const: true } }),
  browser_set_window_state: output({ window_id: id, state: { enum: [...WINDOW_STATES] } }),
};

export function isNamedBrowserTool(tool: string): tool is NamedBrowserToolName {
  return (NAMED_BROWSER_TOOLS as readonly string[]).includes(tool);
}

function invalid(message: string): never {
  throw safeError("POLICY_DENIED", message, 400);
}

function integer(value: unknown, label: string, minimum = 0, maximum = MAX_ID): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum)
    invalid(`${label} must be an integer from ${minimum} to ${maximum}`);
  return value;
}

function flag(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") invalid(`${label} must be true or false`);
  return value;
}

interface ExtensionCall {
  args: { namespace: "tabs" | "windows"; method: string; args: unknown[] };
  /** Shapes the extension's raw value; only the listed fields leave the server. */
  result: (value: unknown) => Record<string, unknown>;
}

function call(
  namespace: "tabs" | "windows",
  method: string,
  args: unknown[],
  result: ExtensionCall["result"],
): ExtensionCall {
  return { args: { namespace, method, args }, result };
}

function listWindows(value: unknown): Record<string, unknown> {
  const windows = (Array.isArray(value) ? value : [])
    .filter(isRecord)
    .filter((entry) => entry.incognito !== true && typeof entry.id === "number")
    .map((entry) => ({
      window_id: entry.id,
      focused: entry.focused === true,
      state: typeof entry.state === "string" ? entry.state : "normal",
      type: typeof entry.type === "string" ? entry.type : "normal",
    }));
  return { windows };
}

function windowCall(tool: NamedBrowserToolName, args: Record<string, unknown>): ExtensionCall {
  const windowId = integer(args.window_id, "window_id");
  if (tool === "browser_focus_window")
    return call("windows", "update", [windowId, { focused: true }], () => ({
      window_id: windowId,
      focused: true,
    }));
  const state = WINDOW_STATES.find((candidate) => candidate === args.state);
  if (!state) invalid(`state must be one of ${WINDOW_STATES.join(", ")}`);
  return call("windows", "update", [windowId, { state }], () => ({ window_id: windowId, state }));
}

function tabCall(tool: NamedBrowserToolName, args: Record<string, unknown>): ExtensionCall {
  const tabId = integer(args.tab_id, "tab_id");
  const done = (extra: Record<string, unknown>) => () => ({ tab_id: tabId, ...extra });
  switch (tool) {
    case "browser_reload_tab":
      return call("tabs", "reload", [tabId], done({ reloaded: true }));
    case "browser_go_back":
      return call("tabs", "goBack", [tabId], done({ moved: "back" }));
    case "browser_go_forward":
      return call("tabs", "goForward", [tabId], done({ moved: "forward" }));
    case "browser_duplicate_tab":
      return call("tabs", "duplicate", [tabId], (value) => ({
        tab_id: tabId,
        new_tab_id: integer(isRecord(value) ? value.id : undefined, "new_tab_id"),
      }));
    case "browser_move_tab": {
      const index = integer(args.index, "index", -1, 10000);
      return call("tabs", "move", [tabId, { index }], done({ index }));
    }
    case "browser_pin_tab": {
      const pinned = flag(args.pinned, "pinned");
      return call("tabs", "update", [tabId, { pinned }], done({ pinned }));
    }
    case "browser_mute_tab": {
      const muted = flag(args.muted, "muted");
      return call("tabs", "update", [tabId, { muted }], done({ muted }));
    }
    case "browser_set_zoom": {
      const factor = args.factor;
      if (typeof factor !== "number" || !(factor >= 0.25 && factor <= 5))
        invalid("factor must be a number from 0.25 to 5");
      return call("tabs", "setZoom", [tabId, factor], done({ factor }));
    }
    default:
      return invalid("Unknown browser tool");
  }
}

/** Validate the arguments and translate a named tool into its one extension call. */
export function namedBrowserCall(
  tool: NamedBrowserToolName,
  args: Record<string, unknown>,
): ExtensionCall {
  const route = { agent_id_or_alias: args.agent_id_or_alias, browser: args.browser };
  let extension: ExtensionCall;
  if (tool === "browser_list_windows") extension = call("windows", "getAll", [], listWindows);
  else if (tool === "browser_focus_window" || tool === "browser_set_window_state")
    extension = windowCall(tool, args);
  else extension = tabCall(tool, args);
  return { args: { ...route, ...extension.args }, result: extension.result };
}

/** What the device is asked to run, and how its parsed reply becomes the tool result. */
export function deviceBrowserCall(tool: RemoteToolName, args: Record<string, unknown>) {
  if (!isNamedBrowserTool(tool))
    return { tool, args, result: (reply: Record<string, unknown>) => reply };
  const named = namedBrowserCall(tool, args);
  return {
    tool: "browser_api" as const,
    args: named.args,
    result: (reply: Record<string, unknown>) => named.result(reply.result),
  };
}
