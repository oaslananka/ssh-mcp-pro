import { escape } from "html-escaper";

const VOID_TAGS = new Set(["meta", "input", "img", "path"]);

function formatAttrs(attrs: Record<string, string | boolean>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(attrs)) {
    if (value === false) continue;
    parts.push(value === true ? " " + key : " " + key + '="' + escape(value) + '"');
  }
  return parts.join("");
}

/** Escapes attribute values. Children must be static markup or escaped text. */
export function el(
  tag: string,
  attrs: Record<string, string | boolean> = {},
  children: readonly string[] = [],
): string {
  const open = "<" + tag + formatAttrs(attrs) + ">";
  return VOID_TAGS.has(tag) ? open : open + children.join("") + "</" + tag + ">";
}

/** Escaped text, for use as a child of an element. */
export function text(value: string): string {
  return escape(value);
}
