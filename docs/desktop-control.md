# Desktop control

Desktop control lets an AI connection see a connected computer's screen and,
when you allow it, use the mouse and keyboard the way a person sitting at the
machine would. It runs inside the outbound device agent, so no inbound port,
VNC server or remote-desktop service is needed.

Desktop access is **off by default** for every device and every permission
profile, including `full-admin`. You turn it on per device.

## Turn it on

1. Open the dashboard and choose **Manage device** on the device.
2. Under **Desktop access**, pick one level:
   - **Off**: no screen access.
   - **View screen**: screenshots and the window list.
   - **View and control**: the above plus mouse, keyboard and window focus.
3. The new policy is signed and pushed to the agent right away. The device row
   shows a **Desktop view** or **Desktop control** badge.

The AI connection must also be granted the device (see
[AI device access](ai-device-access.md)) and the OAuth scopes
`desktop:view` and, for input, `desktop:control`.

The device owner can turn the feature off locally, whatever the dashboard
says, by starting the agent with:

```sh
SSH_MCP_AGENT_DESKTOP=off ssh-mcp-pro-agent run
```

Desktop control needs agent version 1.24.0 or newer. Older agents keep
working; the dashboard disables the setting for them.

## Tools

| Tool | Access | What it does |
| --- | --- | --- |
| `desktop_screenshot` | view | Captures one display, or a zoomed region of it. Returns an image block. |
| `desktop_list_windows` | view | Lists visible top-level windows with title, app and bounds. |
| `desktop_focus_window` | control | Brings a window to the front. |
| `desktop_click` | control | Clicks with the left, right or middle button (one to three clicks) at a point. |
| `desktop_move_mouse` | control | Moves the pointer, for hover menus and tooltips. |
| `desktop_drag` | control | Presses, moves and releases between two points. |
| `desktop_scroll` | control | Scrolls vertically or horizontally at a point. |
| `desktop_type_text` | control | Types Unicode text into the focused control. |
| `desktop_press_keys` | control | Presses a key or chord such as `ctrl+c`, `alt+tab` or `enter`. |
| `desktop_mouse_button` | control | Presses or releases one mouse button, for gestures `desktop_drag` cannot express. |
| `desktop_window_control` | control | Minimizes, maximizes, restores, closes, moves or resizes a window. |
| `desktop_clipboard` | control | Reads or replaces the clipboard text. |
| `desktop_launch_app` | control | Starts a program, opens a document or opens a URL with separate arguments, never through a shell. |

Coordinates are pixels of the **latest screenshot** of that display. The agent
maps them to real screen pixels, so DPI scaling and image downsizing do not
matter to the caller. Input tools accept `screenshot_after: true` to return a
fresh screenshot after the action settles.

Screenshots are JPEG at up to 1280×800 by default and are capped at about
600 KB. Use `region` to zoom into small text instead of raising the size.

## Supported platforms

| Platform | Capture | Input | Windows | Notes |
| --- | --- | --- | --- | --- |
| Windows 10/11 | GDI | `SendInput` | `EnumWindows` | Built in. Uses Windows PowerShell, no extra install. |
| macOS 13+ | `screencapture` | CoreGraphics events | System Events | Grant **Screen Recording** and **Accessibility** to the agent's terminal or service. |
| Linux X11 | ImageMagick `import` or `ffmpeg` | `xdotool` | `wmctrl` or `xdotool` | `apt install xdotool imagemagick wmctrl` |
| Linux Wayland | `grim`, `gnome-screenshot` or `spectacle` | `ydotool` (needs `ydotoold`) | not available | Compositors restrict input; X11 sessions work best. |

Helper programs are only looked up in fixed system directories
(`/usr/bin`, `/bin`, `/usr/local/bin`, `/usr/sbin`, `/opt/homebrew/bin`), never
from `PATH`.

### Limits

- **Windows services**: the standard installer starts the agent at sign-in in
  the user's own session, which has desktop access. An agent run as a service
  (session 0, for example under NSSM) cannot see the user desktop and reports
  a clear error.
- **Locked screen**: input and capture fail with a clear error while the
  workstation is locked or on the secure desktop (UAC prompts).
- **Elevated windows**: Windows blocks input from a normal process into an
  elevated (administrator) window.
- **Window control on Linux**: maximize and close need `wmctrl`; Wayland does
  not let programs control other windows. Clipboard needs `xclip` or `xsel` on
  X11 and `wl-clipboard` on Wayland.
- **macOS permissions**: the first call fails with a permission message until
  both privacy permissions are granted.

## Privacy and audit

- Screenshots are returned to the AI client only. They are not written to the
  action history; the stored record keeps size and display metadata.
- Text sent with `desktop_type_text` or written with `desktop_clipboard` is
  stored as `[redacted]` in the action history, and clipboard text read back to
  you is dropped from the stored result. The program named in
  `desktop_launch_app` is recorded for audit; its arguments are redacted.
- Every call is still recorded with tool name, device, time and outcome.
- All input tools are annotated as non-read-only, and click, drag, typing and
  key presses as destructive, so AI clients ask for confirmation according to
  their own approval settings.

## In-chat viewer

Hosts that support MCP Apps render `desktop_screenshot` results in an
interactive viewer (`ui://ssh-mcp-pro/desktop-viewer.html`). It shows the
screen with the pointer position, can refresh, can switch to full screen, and
in **Control** mode turns clicks on the image into `desktop_click` calls and
offers a text box and common keys. Control mode only works when the
connection has the `desktop:control` scope and the device allows control.
