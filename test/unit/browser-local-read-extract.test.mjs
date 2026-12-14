import { afterEach, describe, expect, test } from "vitest";
import { extractLocalPageSummary } from "../../apps/browser-extension/local-read-extract.js";

function element(text, { hidden = false, blocked = false } = {}) {
  return {
    innerText: text,
    getClientRects: () => (hidden ? [] : [{}]),
    closest: () => (blocked ? {} : null),
    matches: () => false,
    getAttribute: () => null,
  };
}

function fixture({
  url = "http://127.0.0.1:5321/demo",
  title = "Research fixture",
  sensitive = false,
  items = [element("Public heading"), element("Visible public paragraph")],
} = {}) {
  globalThis.location = new URL(url);
  globalThis.document = {
    title,
    querySelector: () => (sensitive ? {} : null),
    querySelectorAll: () => items,
  };
}

afterEach(() => {
  delete globalThis.document;
  delete globalThis.location;
});

describe("one-shot, locally displayed browser read", () => {
  test("reads only bounded text from a synthetic main article", () => {
    fixture();
    const result = extractLocalPageSummary();
    expect(result).toEqual({
      ok: true,
      origin: "http://127.0.0.1:5321",
      title: "Research fixture",
      entries: ["Public heading", "Visible public paragraph"],
      truncated: false,
    });
    expect(result).not.toHaveProperty("url");
    expect(result).not.toHaveProperty("cookies");
  });

  test("rejects pages with credentials/forms and unsafe URL schemes", () => {
    fixture({ sensitive: true });
    expect(extractLocalPageSummary()).toEqual({ ok: false, reason: "SENSITIVE_PAGE" });
    for (const url of [
      "file:///secret",
      "chrome://settings",
      "http://example.org/private",
      "data:text/html,example",
    ]) {
      fixture({ url });
      expect(extractLocalPageSummary().ok).toBe(false);
    }
  });

  test("excludes hidden and editable elements, and does not emit secrets", () => {
    fixture({
      items: [
        element("Visible public statement"),
        element("hidden private content", { hidden: true }),
        element("Editable secret token", { blocked: true }),
        element("One-time code: 123456"),
        element("Second public statement"),
      ],
    });
    const result = extractLocalPageSummary();
    expect(result.ok).toBe(true);
    expect(result.entries).toEqual(["Visible public statement", "Second public statement"]);
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(JSON.stringify(result)).not.toContain("123456");
  });

  test("refuses a paragraph containing an editable or sensitive descendant", () => {
    fixture({
      items: [
        element("Public section"),
        {
          ...element("Public label and NESTED PRIVATE CONTENT"),
          querySelector: () => ({}),
        },
        element("Second public section"),
      ],
    });
    const result = extractLocalPageSummary();
    expect(result.ok).toBe(true);
    expect(result.entries).toEqual(["Public section", "Second public section"]);
    expect(JSON.stringify(result)).not.toContain("NESTED PRIVATE CONTENT");
  });

  test("never traverses more than 128 candidate nodes from an oversized document", () => {
    let examined = 0;
    const items = Array.from({ length: 350 }, () => ({
      ...element("hidden"),
      getClientRects() {
        if (++examined > 128) throw new Error("Unbounded DOM traversal");
        return [];
      },
    }));
    fixture({ items });
    const result = extractLocalPageSummary();
    expect(result.ok).toBe(true);
    expect(result.entries).toEqual([]);
    expect(result.truncated).toBe(true);
    expect(examined).toBeLessThanOrEqual(128);
  });

  test("caps the number and length of rendered entries", () => {
    fixture({
      title: "T".repeat(400),
      items: Array.from({ length: 80 }, (_, i) =>
        element("Paragraph " + i + " " + "A".repeat(600)),
      ),
    });
    const result = extractLocalPageSummary();
    expect(result.ok).toBe(true);
    expect(result.title.length).toBeLessThanOrEqual(160);
    expect(result.entries.length).toBeLessThanOrEqual(12);
    expect(result.entries.every((text) => text.length <= 280)).toBe(true);
    expect(JSON.stringify(result).length).toBeLessThan(4800);
    expect(result.truncated).toBe(true);
  });
});
