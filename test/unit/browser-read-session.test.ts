import { describe, expect, test } from "vitest";
import { BrowserReadSession } from "../../src/remote/browser-read-session.js";

const document = {
  tabId: 7,
  documentId: "doc-a",
  url: "https://example.test/page",
  incognito: false,
};
const binding = {
  connectionId: "client-a",
  grantRevision: 1,
  policyVersion: 1,
  transportId: "fixture-transport-a",
};
const grant = { ...binding, document, ttlMs: 60_000 };
const policy = {
  ...binding,
  allowedOrigins: ["https://example.test"],
  canRead: true,
};

function fixture() {
  let now = 0;
  const session = new BrowserReadSession(() => now);
  return {
    session,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("local browser read sharing", () => {
  test("starts closed and requires an explicit local selection", () => {
    const { session } = fixture();
    expect(session.authorize("page.read", document, policy)).toBeUndefined();
    expect(session.share(grant)).toBe(true);
    expect(session.authorize("page.read", document, policy)).toBeDefined();
    expect(session.authorize("tabs.list", document, policy)).toBeDefined();
  });

  test("requires the same AI connection, current read capability and signed site policy", () => {
    const { session } = fixture();
    session.share(grant);
    expect(
      session.authorize("page.read", document, { ...policy, connectionId: "client-b" }),
    ).toBeUndefined();
    expect(session.authorize("page.read", document, policy)).toBeDefined();
    for (const denied of [
      { ...policy, allowedOrigins: [] },
      { ...policy, canRead: false },
      { ...policy, allowedOrigins: ["*"] },
    ]) {
      session.share(grant);
      const ticket = session.authorize("page.read", document, policy)!;
      expect(session.authorize("page.read", document, denied)).toBeUndefined();
      expect(session.isCurrent(ticket, document, policy)).toBe(false);
      expect(session.authorize("page.read", document, policy)).toBeUndefined();
    }
  });

  test("revokes pending reads and requires fresh local approval on authority generation changes", () => {
    const { session } = fixture();
    for (const changed of [
      { ...policy, grantRevision: 2 },
      { ...policy, policyVersion: 2 },
      { ...policy, transportId: "fixture-transport-b" },
    ]) {
      expect(session.share(grant)).toBe(true);
      const ticket = session.authorize("page.read", document, policy)!;
      expect(session.isCurrent(ticket, document, changed)).toBe(false);
      expect(session.authorize("page.read", document, policy)).toBeUndefined();
      expect(session.authorize("page.read", document, changed)).toBeUndefined();
      expect(session.share({ ...changed, document, ttlMs: 60_000 })).toBe(true);
      expect(session.isCurrent(ticket, document, changed)).toBe(false);
      expect(session.authorize("page.read", document, changed)).toBeDefined();
    }
  });

  test("rejects missing or malformed generation data", () => {
    const { session } = fixture();
    for (const changed of [
      { ...grant, grantRevision: -1 },
      { ...grant, grantRevision: Number.NaN },
      { ...grant, policyVersion: 0 },
      { ...grant, policyVersion: Number.MAX_SAFE_INTEGER + 1 },
      { ...grant, transportId: "" },
      { ...grant, transportId: "bad transport" },
    ]) {
      expect(session.share(grant)).toBe(true);
      expect(session.share(changed)).toBe(false);
      expect(session.authorize("page.read", document, policy)).toBeUndefined();
    }
  });

  test("only allows the selected tab and exact current top-level document", () => {
    const { session } = fixture();
    session.share(grant);
    for (const changed of [
      { ...document, tabId: 8 },
      { ...document, documentId: "doc-b" },
      { ...document, url: "https://other.test/page" },
      { ...document, url: "https://example.test/other" },
      { ...document, incognito: true },
    ]) {
      session.share(grant);
      const ticket = session.authorize("page.read", document, policy)!;
      expect(session.authorize("page.read", changed, policy)).toBeUndefined();
      expect(session.isCurrent(ticket, document, policy)).toBe(changed.tabId !== document.tabId);
    }
  });

  test("never allows screenshot or input through the read-only gate", () => {
    const { session } = fixture();
    session.share(grant);
    for (const op of [
      "tab.screenshot",
      "tab.activate",
      "tab.navigate",
      "page.click",
      "page.type",
      "page.keys",
      "page.scroll",
      "unknown",
    ]) {
      expect(session.authorize(op, document, policy)).toBeUndefined();
    }
  });

  test("expires at the exact deadline and does not restart itself", () => {
    const { session, advance } = fixture();
    session.share(grant);
    advance(59_999);
    expect(session.authorize("page.read", document, policy)).toBeDefined();
    advance(1);
    expect(session.authorize("page.read", document, policy)).toBeUndefined();
    expect(session.authorize("page.read", document, policy)).toBeUndefined();
  });

  test("revocation and new local sharing invalidate outstanding work", () => {
    const { session } = fixture();
    session.share(grant);
    const ticket = session.authorize("page.read", document, policy);
    expect(ticket).toBeDefined();
    session.stop();
    expect(session.isCurrent(ticket!, document, policy)).toBe(false);
    session.share(grant);
    expect(session.isCurrent(ticket!, document, policy)).toBe(false);
  });

  test("notifies every pending read of revocation without waiting for another request", () => {
    const { session } = fixture();
    session.share(grant);
    const first = session.authorize("page.read", document, policy)!;
    const second = session.authorize("tabs.list", document, policy)!;
    let cancelled = 0;
    first.signal.addEventListener(
      "abort",
      () => {
        cancelled++;
      },
      { once: true },
    );
    second.signal.addEventListener(
      "abort",
      () => {
        cancelled++;
      },
      { once: true },
    );
    expect(first.signal.aborted).toBe(false);
    session.stop();
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(true);
    expect(cancelled).toBe(2);
    session.stop();
    expect(cancelled).toBe(2);
    session.share(grant);
    const fresh = session.authorize("page.read", document, policy)!;
    expect(fresh.signal.aborted).toBe(false);
    expect(session.isCurrent(first, document, policy)).toBe(false);
  });

  test("revokes pending work on navigation, replacement, expiry and changed authority", () => {
    const { session, advance } = fixture();
    for (const revoke of [
      () => session.documentChanged(document.tabId),
      () => session.share(grant),
      () => session.authorize("page.read", document, { ...policy, grantRevision: 2 }),
      () => {
        advance(60_000);
        session.authorize("page.read", document, policy);
      },
    ]) {
      session.share(grant);
      const ticket = session.authorize("page.read", document, policy)!;
      expect(ticket.signal.aborted).toBe(false);
      revoke();
      expect(ticket.signal.aborted).toBe(true);
      expect(session.isCurrent(ticket, document, policy)).toBe(false);
    }
  });

  test("invalidates sharing when a selected document changes or closes", () => {
    const { session } = fixture();
    session.share(grant);
    const ticket = session.authorize("page.read", document, policy)!;
    session.documentChanged(8);
    expect(session.isCurrent(ticket, document, policy)).toBe(true);
    session.documentChanged(7);
    expect(session.isCurrent(ticket, document, policy)).toBe(false);
    expect(session.authorize("page.read", document, policy)).toBeUndefined();
  });

  test("revalidates policy and document before a result can be returned", () => {
    const { session } = fixture();
    session.share(grant);
    const ticket = session.authorize("page.read", document, policy)!;
    expect(session.isCurrent(ticket, document, policy)).toBe(true);
    expect(session.isCurrent(ticket, { ...document, documentId: "new" }, policy)).toBe(false);
    expect(session.isCurrent(ticket, document, { ...policy, canRead: false })).toBe(false);
    expect(session.isCurrent({ ...ticket }, document, policy)).toBe(false);
  });

  test("rejects invalid local selections and does not retain an earlier grant", () => {
    const { session } = fixture();
    for (const invalid of [
      { ...grant, ttlMs: 0 },
      { ...grant, ttlMs: Number.NaN },
      { ...grant, ttlMs: 31 * 60_000 },
      { ...grant, connectionId: "" },
      { ...grant, document: { ...document, tabId: -1 } },
      { ...grant, document: { ...document, documentId: "" } },
      { ...grant, document: { ...document, incognito: true } },
      { ...grant, document: { ...document, url: "file:///test" } },
      { ...grant, document: { ...document, url: "https://chromewebstore.google.com/" } },
      { ...grant, document: { ...document, url: "https://user:pass@example.test/" } },
    ]) {
      expect(session.share(grant)).toBe(true);
      expect(session.share(invalid)).toBe(false);
      expect(session.authorize("page.read", document, policy)).toBeUndefined();
    }
  });

  test("defensively copies local selection and fails closed on a non-monotonic clock", () => {
    const { session, advance } = fixture();
    const selection = { ...grant, document: { ...document } };
    session.share(selection);
    selection.document.url = "https://other.test/";
    expect(session.authorize("page.read", document, policy)).toBeDefined();
    advance(10);
    expect(session.authorize("page.read", document, policy)).toBeDefined();
    advance(-11);
    expect(session.authorize("page.read", document, policy)).toBeUndefined();
    advance(20);
    expect(session.authorize("page.read", document, policy)).toBeUndefined();
  });
});
