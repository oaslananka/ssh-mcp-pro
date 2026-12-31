import type { DesktopToolName } from "./types.js";

// Static samples only. No screen is captured and no input reaches any device.
const geometry = {
  screenshot_id: "sample-screenshot",
  coordinate_space: "full_screenshot",
  display: 0,
  image_width: 320,
  image_height: 200,
  screen_width: 320,
  screen_height: 200,
  mime_type: "image/png",
  captured_at: "2026-11-18T10:30:00.000Z",
};
// A flat grey rectangle.
const image = {
  mime_type: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAUAAAADICAAAAAC8b2d3AAABCklEQVR42u3QMQEAAAwCIPunMpoh9uyACKScRIFAgQIFIlCgQIEIFChQIAIFChSIQIECBSJQoECBCBQoUCACBQoUiECBAgUiUKBAgQgUKFCgQAQKFCgQgQIFCkSgQIECEShQoEAEChQoEIECBQpEoECBAhEoUKBABAoUKBCBAgUKFKhAoECBAhEoUKBABAoUKBCBAgUKRKBAgQIRKFCgQAQKFCgQgQIFCkSgQIECEShQoEAEChQoUCACBQoUiECBAgUiUKBAgQgUKFAgAgUKFIhAgQIFIlCgQIEIFChQIAIFChSIQIECBQpUIFCgQIEIFChQIAIFChSIQIECBSJQoECBCBQoUCACBX414KiK9lj6BTEAAAAASUVORK5CYII=",
};
const input = (performed: string) => ({
  performed,
  action_performed: false,
  next_step: "Simulation only. No input was sent.",
});

const samples = {
  desktop_screenshot: { screenshot: geometry, image },
  desktop_list_windows: {
    windows: [{ window_id: "sample-window", title: "Sample workspace", focused: true }],
  },
  desktop_focus_window: input("focus_window"),
  desktop_click: input("click"),
  desktop_move_mouse: input("move_mouse"),
  desktop_drag: input("drag"),
  desktop_scroll: input("scroll"),
  desktop_type_text: input("type_text"),
  desktop_press_keys: input("press_keys"),
  desktop_mouse_button: input("mouse_button"),
  desktop_window_control: input("window_control"),
  desktop_clipboard: { performed: "clipboard", detail: { text: "sample clipboard text" } },
  desktop_launch_app: input("launch_app"),
} satisfies Record<DesktopToolName, object>;

export const reviewerDesktopSamples = new Map<string, object>(Object.entries(samples));
