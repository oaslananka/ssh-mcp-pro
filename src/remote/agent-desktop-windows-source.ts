/**
 * C# helper compiled once per agent process by Windows PowerShell (Add-Type).
 * It uses only documented user32/gdi32 APIs: SendInput for input, CopyFromScreen
 * for capture and EnumWindows for the window list. It runs as the signed-in
 * user, so it cannot reach the secure desktop (UAC, sign-in) or elevated
 * windows (User Interface Privilege Isolation), which is intentional.
 */
export const WINDOWS_DESKTOP_CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public class SshMcpDesktopError : Exception {
  public string Code;
  public SshMcpDesktopError(string code, string message) : base(message) { Code = code; }
}

public static class SshMcpDesktop {
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }
  delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT point);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern short VkKeyScan(char ch);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int command);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hWnd, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool MoveWindow(IntPtr hWnd, int x, int y, int width, int height, bool repaint);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hWnd, int index);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hWnd, uint command);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint attach, uint attachTo, bool doAttach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll")] static extern bool ProcessIdToSessionId(uint pid, out uint session);
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hWnd, IntPtr dc);
  [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr dest, int x, int y, int w, int h, IntPtr src, int sx, int sy, uint rop);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out int value, int size);

  static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
  static readonly HashSet<ushort> Extended = new HashSet<ushort> { 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2C, 0x2D, 0x2E, 0x5B, 0x5C, 0x5D, 0x6F, 0x90, 0xA3, 0xA5 };

  public static void Init() {
    try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); }
    catch (EntryPointNotFoundException) { SetProcessDPIAware(); }
  }

  public static string Handle(string line) {
    var response = new Dictionary<string, object>();
    try {
      var request = (Dictionary<string, object>)Json.DeserializeObject(line);
      response["id"] = request["id"];
      response["ok"] = true;
      response["result"] = Dispatch(request);
    } catch (SshMcpDesktopError error) {
      response["ok"] = false; response["code"] = error.Code; response["message"] = error.Message;
    } catch (Exception error) {
      response["ok"] = false; response["code"] = "failed"; response["message"] = error.GetType().Name + ": " + error.Message;
    }
    var text = Json.Serialize(response);
    var ascii = new StringBuilder(text.Length);
    foreach (char c in text) { if (c > 126) ascii.Append("\\u").Append(((int)c).ToString("x4")); else ascii.Append(c); }
    return ascii.ToString();
  }

  static int Int(Dictionary<string, object> r, string key) { return Convert.ToInt32(r[key]); }

  static object Dispatch(Dictionary<string, object> r) {
    string op = (string)r["op"];
    if (op == "displays") return Displays();
    EnsureInteractive();
    switch (op) {
      case "capture": return Capture(Int(r, "x"), Int(r, "y"), Int(r, "w"), Int(r, "h"), Int(r, "tw"), Int(r, "th"), (string)r["format"], Int(r, "quality"));
      case "cursor": { POINT p; GetCursorPos(out p); return new Dictionary<string, object> { { "x", p.X }, { "y", p.Y } }; }
      case "move": MoveTo(Int(r, "x"), Int(r, "y")); return true;
      case "click": Click(Int(r, "x"), Int(r, "y"), (string)r["button"], Int(r, "clicks"), Vks(r["mods"])); return true;
      case "drag": Drag(Int(r, "fx"), Int(r, "fy"), Int(r, "tx"), Int(r, "ty"), (string)r["button"], Vks(r["mods"])); return true;
      case "scroll": Scroll(r.ContainsKey("x") ? (int?)Int(r, "x") : null, r.ContainsKey("y") ? (int?)Int(r, "y") : null, Int(r, "dx"), Int(r, "dy"), Vks(r["mods"])); return true;
      case "type": TypeText((string)r["text"]); return true;
      case "keys": Keys(Vks(r["mods"]), r.ContainsKey("vk") ? (ushort)Int(r, "vk") : (ushort)0, r.ContainsKey("char") ? (string)r["char"] : null, Int(r, "repeat")); return true;
      case "windows": return Windows();
      case "focus": return Focus((string)r["window"]);
      case "mousebutton": MouseButtonOp((string)r["action"], r.ContainsKey("x") ? (int?)Int(r, "x") : null, r.ContainsKey("y") ? (int?)Int(r, "y") : null, (string)r["button"]); return true;
      case "winctl": return WindowControl((string)r["window"], (string)r["action"], r);
    }
    throw new SshMcpDesktopError("failed", "Unknown desktop operation");
  }

  static void EnsureInteractive() {
    uint session;
    if (ProcessIdToSessionId((uint)Process.GetCurrentProcess().Id, out session) && session == 0) {
      throw new SshMcpDesktopError("service_session", "The agent runs in a background service session without a desktop. Run the agent in the signed-in user's session to control the desktop.");
    }
    IntPtr desktop = OpenInputDesktop(0, false, 0x0100);
    if (desktop == IntPtr.Zero) throw new SshMcpDesktopError("locked", "The desktop is locked or a secure prompt (sign-in or UAC) is showing; unlock the device first.");
    CloseDesktop(desktop);
  }

  static List<object> Displays() {
    var screens = Screen.AllScreens.OrderByDescending(s => s.Primary).ThenBy(s => s.Bounds.X).ThenBy(s => s.Bounds.Y).ToList();
    var list = new List<object>();
    for (int i = 0; i < screens.Count; i++) {
      var b = screens[i].Bounds;
      list.Add(new Dictionary<string, object> { { "index", i }, { "x", b.X }, { "y", b.Y }, { "width", b.Width }, { "height", b.Height }, { "primary", screens[i].Primary } });
    }
    return list;
  }

  static string Capture(int x, int y, int w, int h, int tw, int th, string format, int quality) {
    using (var source = new Bitmap(w, h, PixelFormat.Format24bppRgb)) {
      using (var g = Graphics.FromImage(source)) {
        // SRCCOPY | CAPTUREBLT also captures layered (translucent) windows.
        IntPtr destination = g.GetHdc();
        IntPtr screen = GetDC(IntPtr.Zero);
        try {
          if (!BitBlt(destination, 0, 0, w, h, screen, x, y, 0x00CC0020u | 0x40000000u)) {
            throw new SshMcpDesktopError("capture_failed", "Windows did not allow a screen capture in this session.");
          }
        } finally { ReleaseDC(IntPtr.Zero, screen); g.ReleaseHdc(destination); }
      }
      Bitmap output = source;
      try {
        if (tw != w || th != h) {
          output = new Bitmap(tw, th, PixelFormat.Format24bppRgb);
          using (var g = Graphics.FromImage(output)) {
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.CompositingQuality = CompositingQuality.HighQuality;
            g.DrawImage(source, new Rectangle(0, 0, tw, th));
          }
        }
        using (var stream = new MemoryStream()) {
          if (format == "png") {
            output.Save(stream, ImageFormat.Png);
          } else {
            var codec = ImageCodecInfo.GetImageEncoders().First(c => c.FormatID == ImageFormat.Jpeg.Guid);
            var parameters = new EncoderParameters(1);
            parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
            output.Save(stream, codec, parameters);
          }
          return Convert.ToBase64String(stream.ToArray());
        }
      } finally {
        if (!ReferenceEquals(output, source)) output.Dispose();
      }
    }
  }

  static void Send(params INPUT[] inputs) {
    uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
    if (sent != inputs.Length) throw new SshMcpDesktopError("input_blocked", "Windows blocked the synthetic input. The target window may run as administrator, or the desktop is locked.");
  }

  static INPUT Mouse(uint flags, uint data, int dx, int dy) {
    var input = new INPUT { type = 0 };
    input.u.mi.dwFlags = flags; input.u.mi.mouseData = data; input.u.mi.dx = dx; input.u.mi.dy = dy;
    return input;
  }

  static INPUT Key(ushort vk, ushort scan, bool up, bool unicode) {
    var input = new INPUT { type = 1 };
    uint flags = up ? 0x0002u : 0u;
    if (unicode) flags |= 0x0004u; else if (Extended.Contains(vk)) flags |= 0x0001u;
    input.u.ki.wVk = vk; input.u.ki.wScan = scan; input.u.ki.dwFlags = flags;
    return input;
  }

  static void MoveTo(int x, int y) {
    var v = SystemInformation.VirtualScreen;
    int nx = (int)Math.Round((x - v.Left) * 65535.0 / Math.Max(1, v.Width - 1));
    int ny = (int)Math.Round((y - v.Top) * 65535.0 / Math.Max(1, v.Height - 1));
    Send(Mouse(0x0001 | 0x8000 | 0x4000, 0, nx, ny));
    SetCursorPos(x, y);
  }

  static uint[] ButtonFlags(string button) {
    if (button == "right") return new uint[] { 0x0008, 0x0010 };
    if (button == "middle") return new uint[] { 0x0020, 0x0040 };
    return new uint[] { 0x0002, 0x0004 };
  }

  static List<ushort> Vks(object value) {
    var list = new List<ushort>();
    var items = value as object[];
    if (items == null) { var arrayList = value as System.Collections.ArrayList; if (arrayList != null) items = arrayList.ToArray(); }
    if (items != null) foreach (var item in items) list.Add((ushort)Convert.ToInt32(item));
    return list;
  }

  static void ModsDown(List<ushort> mods) { foreach (var vk in mods) Send(Key(vk, 0, false, false)); }
  static void ModsUp(List<ushort> mods) { for (int i = mods.Count - 1; i >= 0; i--) Send(Key(mods[i], 0, true, false)); }

  static void Click(int x, int y, string button, int clicks, List<ushort> mods) {
    var flags = ButtonFlags(button);
    MoveTo(x, y);
    ModsDown(mods);
    try {
      for (int i = 0; i < clicks; i++) { Send(Mouse(flags[0], 0, 0, 0), Mouse(flags[1], 0, 0, 0)); Thread.Sleep(35); }
    } finally { ModsUp(mods); }
  }

  static void Drag(int fx, int fy, int tx, int ty, string button, List<ushort> mods) {
    var flags = ButtonFlags(button);
    MoveTo(fx, fy);
    ModsDown(mods);
    Send(Mouse(flags[0], 0, 0, 0));
    try {
      for (int step = 1; step <= 20; step++) {
        MoveTo(fx + (tx - fx) * step / 20, fy + (ty - fy) * step / 20);
        Thread.Sleep(12);
      }
    } finally { Send(Mouse(flags[1], 0, 0, 0)); ModsUp(mods); }
  }

  static void Scroll(int? x, int? y, int dx, int dy, List<ushort> mods) {
    if (x.HasValue && y.HasValue) MoveTo(x.Value, y.Value);
    ModsDown(mods);
    try {
      for (int i = 0; i < Math.Abs(dy); i++) { Send(Mouse(0x0800, unchecked((uint)(dy > 0 ? -120 : 120)), 0, 0)); Thread.Sleep(15); }
      for (int i = 0; i < Math.Abs(dx); i++) { Send(Mouse(0x1000, unchecked((uint)(dx > 0 ? 120 : -120)), 0, 0)); Thread.Sleep(15); }
    } finally { ModsUp(mods); }
  }

  static void TypeText(string text) {
    foreach (char c in text) {
      if (c == '\r') continue;
      if (c == '\n') { Send(Key(0x0D, 0, false, false), Key(0x0D, 0, true, false)); }
      else if (c == '\t') { Send(Key(0x09, 0, false, false), Key(0x09, 0, true, false)); }
      else { Send(Key(0, c, false, true), Key(0, c, true, true)); }
      Thread.Sleep(4);
    }
  }

  static void Keys(List<ushort> mods, ushort vk, string ch, int repeat) {
    var all = new List<ushort>(mods);
    if (vk == 0) {
      if (string.IsNullOrEmpty(ch)) throw new SshMcpDesktopError("failed", "No key to press");
      short scan = VkKeyScan(ch[0]);
      if (scan == -1) throw new SshMcpDesktopError("key_unavailable", "The key is not on the device's current keyboard layout; use desktop_type_text instead.");
      vk = (ushort)(scan & 0xff);
      int shift = (scan >> 8) & 0xff;
      if ((shift & 1) != 0 && !all.Contains(0x10)) all.Add(0x10);
      if ((shift & 2) != 0 && !all.Contains(0x11)) all.Add(0x11);
      if ((shift & 4) != 0 && !all.Contains(0x12)) all.Add(0x12);
    }
    ModsDown(all);
    try {
      for (int i = 0; i < repeat; i++) { Send(Key(vk, 0, false, false), Key(vk, 0, true, false)); Thread.Sleep(25); }
    } finally { ModsUp(all); }
  }

  static List<object> Windows() {
    var list = new List<object>();
    IntPtr foreground = GetForegroundWindow();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || GetWindowTextLength(h) == 0) return true;
      int exStyle = GetWindowLong(h, -20);
      if ((exStyle & 0x80) != 0) return true;
      if (GetWindow(h, 4) != IntPtr.Zero && (exStyle & 0x40000) == 0) return true;
      try { int cloaked; if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true; } catch (DllNotFoundException) { }
      var title = new StringBuilder(512);
      GetWindowText(h, title, title.Capacity);
      RECT rect; GetWindowRect(h, out rect);
      uint pid; GetWindowThreadProcessId(h, out pid);
      string app = "";
      try { app = Process.GetProcessById((int)pid).ProcessName; } catch (Exception) { }
      list.Add(new Dictionary<string, object> {
        { "id", h.ToInt64().ToString() }, { "title", title.ToString() }, { "app", app }, { "pid", (int)pid },
        { "x", rect.Left }, { "y", rect.Top }, { "width", rect.Right - rect.Left }, { "height", rect.Bottom - rect.Top },
        { "focused", h == foreground }, { "minimized", IsIconic(h) }
      });
      return list.Count < 200;
    }, IntPtr.Zero);
    return list;
  }

  static void MouseButtonOp(string action, int? x, int? y, string button) {
    if (x.HasValue && y.HasValue) MoveTo(x.Value, y.Value);
    var flags = ButtonFlags(button);
    Send(Mouse(action == "down" ? flags[0] : flags[1], 0, 0, 0));
  }

  static bool WindowControl(string id, string action, Dictionary<string, object> r) {
    long handle;
    if (!long.TryParse(id, out handle)) throw new SshMcpDesktopError("failed", "Invalid window id");
    IntPtr h = new IntPtr(handle);
    if (!IsWindow(h)) throw new SshMcpDesktopError("failed", "The window no longer exists");
    switch (action) {
      case "minimize": return ShowWindow(h, 6) || IsIconic(h);
      case "maximize": ShowWindow(h, 3); return true;
      case "restore": ShowWindow(h, 9); return true;
      // WM_CLOSE asks the application to close, exactly like the title bar's close button.
      case "close": return PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero);
      case "set_bounds":
        if (IsIconic(h)) ShowWindow(h, 9);
        return MoveWindow(h, Int(r, "x"), Int(r, "y"), Int(r, "width"), Int(r, "height"), true);
    }
    throw new SshMcpDesktopError("failed", "Unknown window action");
  }

  static bool Focus(string id) {
    long handle;
    if (!long.TryParse(id, out handle)) throw new SshMcpDesktopError("failed", "Invalid window id");
    IntPtr h = new IntPtr(handle);
    if (!IsWindow(h)) throw new SshMcpDesktopError("failed", "The window no longer exists");
    if (IsIconic(h)) ShowWindow(h, 9);
    uint ignored;
    uint foregroundThread = GetWindowThreadProcessId(GetForegroundWindow(), out ignored);
    uint current = GetCurrentThreadId();
    // A short Alt tap lets this process take the foreground under Windows' focus-stealing rules.
    Send(Key(0x12, 0, false, false), Key(0x12, 0, true, false));
    AttachThreadInput(current, foregroundThread, true);
    try { BringWindowToTop(h); SetForegroundWindow(h); }
    finally { AttachThreadInput(current, foregroundThread, false); }
    Thread.Sleep(80);
    return GetForegroundWindow() == h;
  }
}
`;
