/** Platform-neutral key vocabulary for desktop_press_keys and modifier-held mouse actions. */

export const MODIFIER_KEYS = ["ctrl", "alt", "shift", "meta"] as const;
export type ModifierKey = (typeof MODIFIER_KEYS)[number];

export const NAMED_KEYS = [
  "enter",
  "tab",
  "escape",
  "backspace",
  "delete",
  "insert",
  "home",
  "end",
  "pageup",
  "pagedown",
  "up",
  "down",
  "left",
  "right",
  "space",
  "capslock",
  "printscreen",
  "menu",
] as const;

const ALIASES: ReadonlyMap<string, string> = new Map<string, string>(
  Object.entries({
    return: "enter",
    esc: "escape",
    del: "delete",
    ins: "insert",
    pgup: "pageup",
    page_up: "pageup",
    pgdn: "pagedown",
    page_down: "pagedown",
    arrowup: "up",
    arrowdown: "down",
    arrowleft: "left",
    arrowright: "right",
    spacebar: "space",
    prtsc: "printscreen",
    print: "printscreen",
    bksp: "backspace",
    control: "ctrl",
    option: "alt",
    opt: "alt",
    cmd: "meta",
    command: "meta",
    super: "meta",
    win: "meta",
    windows: "meta",
    apps: "menu",
  }),
);

export interface KeyChord {
  modifiers: ModifierKey[];
  /** Canonical key: a named key, f1-f24, a single character, or a modifier pressed alone. */
  key: string;
}

function invalid(message: string): Error {
  return Object.assign(new Error(message), { code: "POLICY_DENIED" as const });
}

function canonicalToken(raw: string): string {
  if (raw.length === 1) return raw.toLowerCase();
  const lower = raw.toLowerCase();
  const resolved = ALIASES.get(lower) ?? lower;
  if ((MODIFIER_KEYS as readonly string[]).includes(resolved)) return resolved;
  if ((NAMED_KEYS as readonly string[]).includes(resolved)) return resolved;
  if (/^f(?:[1-9]|1\d|2[0-4])$/u.test(resolved)) return resolved;
  throw invalid(
    `Unknown key '${raw}'. Use names such as enter, tab, escape, ctrl, alt, shift, meta, f5 or a single character.`,
  );
}

export function isModifier(token: string): token is ModifierKey {
  return (MODIFIER_KEYS as readonly string[]).includes(token);
}

/** Parse "ctrl+shift+t", "enter", "+" or "ctrl++" into modifiers and one final key. */
export function parseKeyChord(value: unknown): KeyChord {
  if (typeof value !== "string" || value.length === 0 || value.length > 64 || /\s/u.test(value)) {
    throw invalid("keys must be a non-empty shortcut such as ctrl+s");
  }
  // A literal '+' key is written as the trailing token of "ctrl++" or as "+" alone.
  let tokens = value.split("+");
  if (value === "+") tokens = ["+"];
  else if (value.endsWith("++")) tokens = [...value.slice(0, -2).split("+"), "+"];
  if (tokens.some((token) => token.length === 0) || tokens.length > 5) {
    throw invalid("keys must be tokens joined with '+', for example ctrl+shift+t");
  }
  const canonical = tokens.map(canonicalToken);
  const key = canonical.at(-1) ?? "";
  const modifiers: ModifierKey[] = [];
  for (const token of canonical.slice(0, -1)) {
    if (!isModifier(token))
      throw invalid(`Only ctrl, alt, shift and meta can precede the final key; got '${token}'`);
    if (!modifiers.includes(token)) modifiers.push(token);
  }
  return { modifiers, key };
}

export function parseModifiers(value: unknown): ModifierKey[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 4) throw invalid("modifiers must be an array");
  const result: ModifierKey[] = [];
  for (const item of value) {
    const token = typeof item === "string" ? canonicalToken(item) : "";
    if (!isModifier(token)) throw invalid("modifiers accept ctrl, alt, shift and meta");
    if (!result.includes(token)) result.push(token);
  }
  return result;
}
