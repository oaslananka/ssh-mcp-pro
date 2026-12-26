import { escape } from "html-escaper";

/** Small HTML builder: attributes and text are always escaped, children are markup. */
const VOID_ELEMENTS = new Set(["img", "path"]);

export function element(
  tag: string,
  attributes: Readonly<Record<string, string>> = {},
  ...children: string[]
): string {
  const open = Object.entries(attributes)
    .map(([name, value]) => " " + name + '="' + escape(value) + '"')
    .join("");
  const start = "<" + tag + open + ">";
  return VOID_ELEMENTS.has(tag) ? start : start + children.join("") + "</" + tag + ">";
}

/** Plain text as a child of an element. */
export function text(value: string): string {
  return escape(value);
}
