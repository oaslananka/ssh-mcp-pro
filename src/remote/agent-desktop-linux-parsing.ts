/** Key tables and command-output parsers for the Linux desktop backend. */
import type { DesktopWindow } from "./agent-desktop.js";

const X_KEYSYM: Readonly<Record<string, string>> = {
  enter: "Return",
  tab: "Tab",
  escape: "Escape",
  backspace: "BackSpace",
  delete: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "Page_Up",
  pagedown: "Page_Down",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  space: "space",
  capslock: "Caps_Lock",
  printscreen: "Print",
  menu: "Menu",
  ctrl: "ctrl",
  alt: "alt",
  shift: "shift",
  meta: "super",
  "+": "plus",
  "-": "minus",
  "=": "equal",
  ",": "comma",
  ".": "period",
  "/": "slash",
  "\\": "backslash",
  ";": "semicolon",
  "'": "apostrophe",
  "[": "bracketleft",
  "]": "bracketright",
  "`": "grave",
};

export const EVDEV: Readonly<Record<string, number>> = {
  escape: 1,
  "1": 2,
  "2": 3,
  "3": 4,
  "4": 5,
  "5": 6,
  "6": 7,
  "7": 8,
  "8": 9,
  "9": 10,
  "0": 11,
  "-": 12,
  "=": 13,
  backspace: 14,
  tab: 15,
  q: 16,
  w: 17,
  e: 18,
  r: 19,
  t: 20,
  y: 21,
  u: 22,
  i: 23,
  o: 24,
  p: 25,
  "[": 26,
  "]": 27,
  enter: 28,
  ctrl: 29,
  a: 30,
  s: 31,
  d: 32,
  f: 33,
  g: 34,
  h: 35,
  j: 36,
  k: 37,
  l: 38,
  ";": 39,
  "'": 40,
  "`": 41,
  shift: 42,
  "\\": 43,
  z: 44,
  x: 45,
  c: 46,
  v: 47,
  b: 48,
  n: 49,
  m: 50,
  ",": 51,
  ".": 52,
  "/": 53,
  alt: 56,
  space: 57,
  capslock: 58,
  f1: 59,
  f2: 60,
  f3: 61,
  f4: 62,
  f5: 63,
  f6: 64,
  f7: 65,
  f8: 66,
  f9: 67,
  f10: 68,
  f11: 87,
  f12: 88,
  printscreen: 99,
  home: 102,
  up: 103,
  pageup: 104,
  left: 105,
  right: 106,
  end: 107,
  down: 108,
  pagedown: 109,
  insert: 110,
  delete: 111,
  meta: 125,
  menu: 127,
};

/** Parse one `xrandr --listmonitors` line, e.g. " 0: +*eDP-1 1920/344x1080/193+0+0  eDP-1". */
export function parseXrandrMonitor(
  line: string,
): { primary: boolean; width: number; height: number; x: number; y: number } | undefined {
  const fields = line.trim().split(/\s+/u);
  if (fields.length < 3 || !/^\d+:$/u.test(fields[0] ?? "") || !fields[1]?.startsWith("+")) {
    return undefined;
  }
  const m = /^(\d+)\/\d+x(\d+)\/\d+\+(-?\d+)\+(-?\d+)$/u.exec(fields[2] ?? "");
  if (!m) return undefined;
  return {
    primary: fields[1].startsWith("+*"),
    width: Number(m[1]),
    height: Number(m[2]),
    x: Number(m[3]),
    y: Number(m[4]),
  };
}

/** Parse one `wmctrl -lpG` line: id, desktop, pid, x, y, width, height, host, title. */
export function parseWmctrlWindow(line: string, active: string): DesktopWindow | undefined {
  const fields: string[] = [];
  let rest = line;
  for (let index = 0; index < 8; index++) {
    rest = rest.trimStart();
    const end = rest.search(/\s/u);
    if (end <= 0) return undefined;
    fields.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  const [hex, desktop, pid, x, y, width, height] = fields;
  if (!/^0x[0-9a-f]+$/iu.test(hex ?? "") || desktop === "-1") return undefined;
  const numbers = [pid, x, y, width, height].map(Number);
  if (numbers.some((value) => !Number.isInteger(value))) return undefined;
  const id = String(Number.parseInt(hex ?? "0", 16));
  return {
    id,
    title: rest.trimStart().replace(/\r$/u, ""),
    app: "",
    pid: numbers[0],
    bounds: {
      x: numbers[1] ?? 0,
      y: numbers[2] ?? 0,
      width: numbers[3] ?? 0,
      height: numbers[4] ?? 0,
    },
    focused: id === active,
    minimized: false,
  };
}

export function xKeysym(key: string): string {
  return X_KEYSYM[key] ?? (/^f\d{1,2}$/u.test(key) ? key.toUpperCase() : key);
}
