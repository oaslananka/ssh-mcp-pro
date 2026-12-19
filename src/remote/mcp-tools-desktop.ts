import type { DesktopToolName } from "./types.js";

/**
 * Hosted MCP descriptors for desktop control. Every operation is a separate,
 * narrowly typed tool so hosts and reviewers can see exactly what each call
 * can change. Coordinates always use the pixel space of the most recent
 * `desktop_screenshot` (origin top-left); the agent maps them to the real
 * display, including high-DPI scaling.
 */

const agentSelector = {
  type: "string",
  description: "Device ID or alias visible to the authenticated account.",
};

const coordinate = (axis: "x" | "y", purpose: string) => ({
  type: "integer",
  minimum: 0,
  maximum: 20000,
  description: `${purpose} ${axis} in pixels of the latest FULL desktop_screenshot image (zoomed region screenshots do not change click coordinates).`,
});

const idempotencyKey = {
  type: "string",
  minLength: 1,
  maxLength: 128,
  description:
    "Optional caller-supplied deduplication key so retrying an uncertain call does not trigger a second input side effect.",
};

const screenshotIdRef = {
  type: "string",
  minLength: 1,
  maxLength: 128,
  description:
    "Optional screenshot_id from the latest full desktop_screenshot; stale IDs are rejected before clicking.",
};

const screenshotAfter = {
  type: "boolean",
  default: false,
  description:
    "Capture and return a fresh screenshot after the action settles, saving a separate desktop_screenshot call.",
};

const settleMs = {
  type: "integer",
  minimum: 0,
  maximum: 5000,
  default: 350,
  description: "Milliseconds to wait after the input before the optional screenshot.",
};

const modifiers = {
  type: "array",
  maxItems: 4,
  uniqueItems: true,
  items: { type: "string", enum: ["ctrl", "alt", "shift", "meta"] },
  description: "Modifier keys held during the action. meta is Windows key or Command on macOS.",
};

const GEOMETRY_SCHEMA = {
  type: "object",
  properties: {
    screenshot_id: { type: "string" },
    coordinate_space: { type: "string", enum: ["full_screenshot"] },
    display: { type: "integer" },
    image_width: { type: "integer" },
    image_height: { type: "integer" },
    screen_width: { type: "integer" },
    screen_height: { type: "integer" },
    mime_type: { type: "string" },
    cursor: { type: "object" },
    captured_at: { type: "string" },
  },
};

const INPUT_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    device: { type: "string" },
    performed: { type: "string" },
    action_performed: { type: "boolean" },
    verification: { type: "string", enum: ["verified", "failed", "unknown"] },
    retry_action: { type: "boolean" },
    deduplicated: { type: "boolean" },
    verification_error: {
      type: "object",
      properties: { code: { type: "string" }, message: { type: "string" } },
    },
    next_step: { type: "string" },
    detail: { type: "object" },
    screenshot: GEOMETRY_SCHEMA,
  },
  required: ["device", "performed"],
};

export const DESKTOP_OUTPUT_SCHEMAS: Record<DesktopToolName, Record<string, unknown>> = {
  desktop_screenshot: {
    type: "object",
    properties: { device: { type: "string" }, screenshot: GEOMETRY_SCHEMA },
    required: ["device", "screenshot"],
  },
  desktop_list_windows: {
    type: "object",
    properties: {
      device: { type: "string" },
      windows: { type: "array", items: { type: "object" } },
    },
    required: ["device", "windows"],
  },
  desktop_focus_window: INPUT_OUTPUT_SCHEMA,
  desktop_click: INPUT_OUTPUT_SCHEMA,
  desktop_move_mouse: INPUT_OUTPUT_SCHEMA,
  desktop_drag: INPUT_OUTPUT_SCHEMA,
  desktop_scroll: INPUT_OUTPUT_SCHEMA,
  desktop_type_text: INPUT_OUTPUT_SCHEMA,
  desktop_press_keys: INPUT_OUTPUT_SCHEMA,
  desktop_mouse_button: INPUT_OUTPUT_SCHEMA,
  desktop_window_control: INPUT_OUTPUT_SCHEMA,
  desktop_clipboard: INPUT_OUTPUT_SCHEMA,
  desktop_launch_app: INPUT_OUTPUT_SCHEMA,
};

type DesktopDescriptor = {
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export const DESKTOP_TOOL_DESCRIPTORS: Record<DesktopToolName, DesktopDescriptor> = {
  desktop_screenshot: {
    title: "Take Desktop Screenshot",
    description:
      "Capture the signed-in user's screen on an owned device and return it as an image. " +
      "Requires the device owner to enable desktop viewing. Use region to zoom into part of the latest screenshot. " +
      "Coordinates for desktop input tools refer to the pixels of the latest full screenshot.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias"],
      properties: {
        agent_id_or_alias: agentSelector,
        display: { type: "integer", minimum: 0, maximum: 15, default: 0 },
        max_width: { type: "integer", minimum: 320, maximum: 2560, default: 1280 },
        max_height: { type: "integer", minimum: 240, maximum: 1600, default: 800 },
        format: { type: "string", enum: ["jpeg", "png"], default: "jpeg" },
        quality: { type: "integer", minimum: 30, maximum: 95, default: 75 },
        region: {
          type: "array",
          minItems: 4,
          maxItems: 4,
          items: { type: "integer", minimum: 0, maximum: 20000 },
          description:
            "Optional zoom rectangle [x0, y0, x1, y1] in pixels of the latest full screenshot.",
        },
      },
      additionalProperties: false,
    },
  },
  desktop_list_windows: {
    title: "List Desktop Windows",
    description:
      "List visible top-level windows (title, application, bounds, focus) on an owned device's desktop. Bounds use screenshot pixels.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias"],
      properties: { agent_id_or_alias: agentSelector },
      additionalProperties: false,
    },
  },
  desktop_focus_window: {
    title: "Focus Desktop Window",
    description:
      "Bring a window to the foreground (restoring it if minimized) by window_id from desktop_list_windows or a title fragment.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias"],
      properties: {
        agent_id_or_alias: agentSelector,
        window_id: { type: "string", minLength: 1, maxLength: 64 },
        title_contains: { type: "string", minLength: 1, maxLength: 200 },
        screenshot_after: screenshotAfter,
        settle_ms: settleMs,
      },
      additionalProperties: false,
    },
  },
  desktop_click: {
    title: "Click on Desktop",
    description:
      "Click a mouse button at a screen position on an owned device, like a person would. " +
      "A click can trigger any action of the clicked application, so confirm consequential clicks with the user.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "x", "y"],
      properties: {
        agent_id_or_alias: agentSelector,
        x: coordinate("x", "Click"),
        y: coordinate("y", "Click"),
        button: { type: "string", enum: ["left", "right", "middle"], default: "left" },
        clicks: { type: "integer", minimum: 1, maximum: 3, default: 1 },
        modifiers,
        screenshot_id: screenshotIdRef,
        idempotency_key: idempotencyKey,
        screenshot_after: screenshotAfter,
        settle_ms: settleMs,
      },
      additionalProperties: false,
    },
  },
  desktop_move_mouse: {
    title: "Move Mouse Pointer",
    description:
      "Move the mouse pointer to a screen position without clicking (e.g. to reveal hover menus).",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "x", "y"],
      properties: {
        agent_id_or_alias: agentSelector,
        x: coordinate("x", "Pointer"),
        y: coordinate("y", "Pointer"),
        screenshot_after: screenshotAfter,
        settle_ms: settleMs,
      },
      additionalProperties: false,
    },
  },
  desktop_drag: {
    title: "Drag on Desktop",
    description:
      "Press a mouse button at one position, move to another and release (drag and drop, selecting text, moving windows).",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "from_x", "from_y", "to_x", "to_y"],
      properties: {
        agent_id_or_alias: agentSelector,
        from_x: coordinate("x", "Drag start"),
        from_y: coordinate("y", "Drag start"),
        to_x: coordinate("x", "Drag end"),
        to_y: coordinate("y", "Drag end"),
        button: { type: "string", enum: ["left", "right", "middle"], default: "left" },
        modifiers,
        screenshot_after: screenshotAfter,
        settle_ms: settleMs,
      },
      additionalProperties: false,
    },
  },
  desktop_scroll: {
    title: "Scroll on Desktop",
    description:
      "Scroll the mouse wheel at a screen position (or the current pointer position) in a direction by a number of notches.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "direction"],
      properties: {
        agent_id_or_alias: agentSelector,
        x: coordinate("x", "Scroll"),
        y: coordinate("y", "Scroll"),
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        amount: { type: "integer", minimum: 1, maximum: 50, default: 3 },
        modifiers,
        screenshot_after: screenshotAfter,
        settle_ms: settleMs,
      },
      additionalProperties: false,
    },
  },
  desktop_type_text: {
    title: "Type Text on Desktop",
    description:
      "Type Unicode text into the focused application on an owned device as keyboard input. " +
      "The text is not stored in audit records. Use desktop_press_keys for shortcuts such as Enter.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "text"],
      properties: {
        agent_id_or_alias: agentSelector,
        text: { type: "string", minLength: 1, maxLength: 4000 },
        idempotency_key: idempotencyKey,
        screenshot_after: screenshotAfter,
        settle_ms: settleMs,
      },
      additionalProperties: false,
    },
  },
  desktop_press_keys: {
    title: "Press Keyboard Keys",
    description:
      "Press a key or shortcut on an owned device, e.g. 'enter', 'ctrl+s', 'alt+tab', 'meta+r', 'ctrl+shift+esc'. " +
      "Keys are joined with '+'; modifiers are held while the final key is pressed.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "keys"],
      properties: {
        agent_id_or_alias: agentSelector,
        keys: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          pattern: String.raw`^\S+$`,
        },
        repeat: { type: "integer", minimum: 1, maximum: 50, default: 1 },
        idempotency_key: idempotencyKey,
        screenshot_after: screenshotAfter,
        settle_ms: settleMs,
      },
      additionalProperties: false,
    },
  },
  desktop_mouse_button: {
    title: "Press or Release Mouse Button",
    description:
      "Press (down) or release (up) a mouse button at the current pointer position, or at x/y when given. " +
      "Use it for gestures desktop_drag cannot express: hold a button, move with desktop_move_mouse, then release. " +
      "Always release a pressed button.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "action"],
      properties: {
        agent_id_or_alias: agentSelector,
        action: { type: "string", enum: ["down", "up"] },
        button: { type: "string", enum: ["left", "right", "middle"], default: "left" },
        x: coordinate("x", "Pointer"),
        y: coordinate("y", "Pointer"),
        screenshot_after: screenshotAfter,
        settle_ms: settleMs,
      },
      additionalProperties: false,
    },
  },
  desktop_window_control: {
    title: "Control Desktop Window",
    description:
      "Minimize, maximize, restore, close, move or resize a window by window_id from desktop_list_windows. " +
      "close asks the application to close (it may prompt to save). move and resize use screenshot pixels; " +
      "set_bounds takes x, y, width and height together.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "window_id", "action"],
      properties: {
        agent_id_or_alias: agentSelector,
        window_id: { type: "string", minLength: 1, maxLength: 64 },
        action: {
          type: "string",
          enum: ["minimize", "maximize", "restore", "close", "move", "resize", "set_bounds"],
        },
        x: coordinate("x", "Window left edge"),
        y: coordinate("y", "Window top edge"),
        width: {
          type: "integer",
          minimum: 50,
          maximum: 20000,
          description: "Window width in screenshot pixels.",
        },
        height: {
          type: "integer",
          minimum: 50,
          maximum: 20000,
          description: "Window height in screenshot pixels.",
        },
        screenshot_after: screenshotAfter,
        settle_ms: settleMs,
      },
      additionalProperties: false,
    },
  },
  desktop_clipboard: {
    title: "Read or Write Clipboard",
    description:
      "Read the text on the device's clipboard, or replace it. Clipboard text can hold secrets; it is returned to you " +
      "but never stored in audit records. Use write then desktop_press_keys 'ctrl+v' to paste large text quickly.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "action"],
      properties: {
        agent_id_or_alias: agentSelector,
        action: { type: "string", enum: ["read", "write"] },
        text: {
          type: "string",
          maxLength: 100000,
          description: "Text to place on the clipboard (write only).",
        },
      },
      additionalProperties: false,
    },
  },
  desktop_launch_app: {
    title: "Launch Application",
    description:
      "Start an application, open a file or open a URL on the signed-in desktop. target is an application name or " +
      "path, a document path or an http(s) URL. args are passed as separate arguments, never through a shell.",
    inputSchema: {
      type: "object",
      required: ["agent_id_or_alias", "target"],
      properties: {
        agent_id_or_alias: agentSelector,
        target: { type: "string", minLength: 1, maxLength: 1024 },
        args: { type: "array", maxItems: 32, items: { type: "string", maxLength: 1024 } },
        screenshot_after: screenshotAfter,
        settle_ms: { ...settleMs, default: 1500 },
      },
      additionalProperties: false,
    },
  },
};
