import { describe, expect, test } from "vitest";
import {
  authorizeReadRequest,
  parseBrowserReadRequest,
} from "../../src/remote/browser-read-request.js";
import { BrowserReadSession } from "../../src/remote/browser-read-session.js";

const document = {
  tabId: 7,
  documentId: "doc-a",
  url: "https://example.test/page?private=fixture",
  incognito: false,
};
const binding = {
  connectionId: "conn-a",
  grantRevision: 1,
  policyVersion: 1,
  transportId: "fixture-transport",
};
const policy = { ...binding, canRead: true, allowedOrigins: ["https://example.test"] };
const list = { type: "request", protocol: 1, id: "req-a", op: "tabs.list", args: {} };
const read = { ...list, op: "page.read", args: { tab_id: 7 } };

function fixture() {
  const session = new BrowserReadSession(() => 0);
  session.share({ document, ...binding, ttlMs: 60_000 });
  return session;
}

describe("read-only browser message boundary", () => {
  test("accepts only explicit list and selected-tab read requests", () => {
    expect(parseBrowserReadRequest(list)).toEqual(list);
    expect(parseBrowserReadRequest(read)).toEqual(read);
  });

  test("rejects missing, unknown or malformed fields without coercion", () => {
    for (const invalid of [
      undefined,
      null,
      [],
      "request",
      { ...list, protocol: 2 },
      { ...list, protocol: "1" },
      { ...list, id: "" },
      { ...list, id: "a b" },
      { ...list, id: "a".repeat(129) },
      { ...list, type: "status" },
      { ...list, args: null },
      { ...list, args: [] },
      { ...list, args: { tab_id: 7 } },
      { ...read, args: {} },
      { ...read, args: { tab_id: "7" } },
      { ...read, args: { tab_id: -1 } },
      { ...read, args: { tab_id: 1.5 } },
      { ...read, args: { tab_id: 2147483648 } },
      { ...read, args: { tab_id: 7, document_id: "doc-a" } },
      { ...read, extra: true },
      JSON.parse(
        '{"type":"request","protocol":1,"id":"req-a","op":"tabs.list","args":{"__proto__":{}}}',
      ),
    ]) {
      expect(parseBrowserReadRequest(invalid)).toBeUndefined();
    }
  });

  test("rejects authority claims and input commands at the read-only boundary", () => {
    for (const invalid of [
      { ...list, connection_id: "conn-a" },
      { ...list, allowed_origins: ["*"] },
      { ...list, control: true },
      { ...list, approved: true },
      { ...list, allow_submit: true },
      { ...read, args: { tab_id: 7, code: "fixture" } },
      ...[
        "tab.screenshot",
        "tab.activate",
        "tab.navigate",
        "page.click",
        "page.type",
        "page.keys",
        "page.scroll",
        "eval",
      ].map((op) => ({ ...read, op })),
    ]) {
      expect(parseBrowserReadRequest(invalid)).toBeUndefined();
    }
  });

  test("the trusted local session and trusted policy decide, not the message", () => {
    const session = fixture();
    expect(authorizeReadRequest(read, session, document, policy)?.request).toEqual(read);
    expect(authorizeReadRequest(list, session, document, policy)?.request).toEqual(list);
    expect(
      authorizeReadRequest({ ...read, args: { tab_id: 8 } }, session, document, policy),
    ).toBeUndefined();
    expect(
      authorizeReadRequest(read, session, document, { ...policy, connectionId: "conn-b" }),
    ).toBeUndefined();
    expect(
      authorizeReadRequest(read, session, document, { ...policy, canRead: false }),
    ).toBeUndefined();
    expect(authorizeReadRequest(read, session, document, policy)).toBeUndefined();
  });

  test("revokes pending work and never accepts a stale document", () => {
    const session = fixture();
    const result = authorizeReadRequest(read, session, document, policy)!;
    expect(session.isCurrent(result.ticket, document, policy)).toBe(true);
    session.documentChanged(7);
    expect(session.isCurrent(result.ticket, document, policy)).toBe(false);
    expect(authorizeReadRequest(read, session, document, policy)).toBeUndefined();
    session.share({ document, ...binding, ttlMs: 60_000 });
    expect(
      authorizeReadRequest(read, session, { ...document, documentId: "doc-b" }, policy),
    ).toBeUndefined();
  });

  test("returns a fresh validated message, never an input object reference", () => {
    const input = { ...read, args: { tab_id: 7 } };
    const result = authorizeReadRequest(input, fixture(), document, policy)!;
    input.args.tab_id = 8;
    expect(result.request.args).toEqual({ tab_id: 7 });
  });
});
