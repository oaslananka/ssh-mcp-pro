import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { inspectOrClickElement } from "../../apps/browser-extension/prod/page-bridge.js";

class FixtureElement {
  constructor(attrs = {}) {
    this.attrs = attrs;
    this.tagName = "INPUT";
    this.innerText = "";
    this.isConnected = true;
    this.disabled = false;
    this.inert = false;
    this.ariaDisabled = false;
    this.click = vi.fn();
    this.ownerDocument = globalThis.document;
  }
  getAttribute(name) {
    return this.attrs[name] ?? null;
  }
  getBoundingClientRect() {
    return { width: 100, height: 24 };
  }
  matches(selector) {
    return selector === ":disabled" && this.disabled;
  }
  closest(selector) {
    return (selector.includes("[inert]") && this.inert) ||
      (selector.includes("[aria-disabled=") && this.ariaDisabled)
      ? this
      : null;
  }
}
let target;
beforeEach(() => {
  vi.stubGlobal("document", {});
  vi.stubGlobal("HTMLElement", FixtureElement);
  vi.stubGlobal("getComputedStyle", () => ({
    display: "block",
    visibility: "visible",
    opacity: "1",
  }));
  target = new FixtureElement({ type: "text", "aria-label": "Note" });
  vi.stubGlobal("__sshMcpDocumentRefs", {
    document,
    token: "fixture-document",
    refs: new Map([["fixture-ref", target]]),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("production click revalidation", () => {
  test("keeps ordinary clicks working", () => {
    const probe = inspectOrClickElement("fixture-ref", "fixture-document", false);
    expect(probe).toMatchObject({ ok: true, requiresConfirmation: false });
    expect(
      inspectOrClickElement("fixture-ref", "fixture-document", true, probe.fingerprint),
    ).toMatchObject({ ok: true });
    expect(target.click).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["name", "otp"],
    ["autocomplete", "one-time-code"],
    ["id", "secret"],
    ["type", "password"],
    ["type", "hidden"],
    ["type", "file"],
  ])("rejects a reference whose %s becomes sensitive (%s)", (attribute, value) => {
    const probe = inspectOrClickElement("fixture-ref", "fixture-document", false);
    expect(probe.ok).toBe(true);
    target.attrs[attribute] = value;
    const current = inspectOrClickElement("fixture-ref", "fixture-document", false);
    const commit = inspectOrClickElement(
      "fixture-ref",
      "fixture-document",
      true,
      probe.fingerprint,
      true,
    );
    expect(current).toMatchObject({ ok: false, code: "POLICY_DENIED" });
    expect(commit).toMatchObject({ ok: false, code: "POLICY_DENIED" });
    expect(target.click).not.toHaveBeenCalled();
  });

  test.each(["inert", "ariaDisabled"])(
    "rejects a %s target even after a successful probe",
    (state) => {
      const probe = inspectOrClickElement("fixture-ref", "fixture-document", false);
      expect(probe.ok).toBe(true);
      target[state] = true;
      expect(inspectOrClickElement("fixture-ref", "fixture-document", false)).toMatchObject({
        ok: false,
        code: "POLICY_DENIED",
      });
      expect(
        inspectOrClickElement("fixture-ref", "fixture-document", true, probe.fingerprint, true),
      ).toMatchObject({ ok: false, code: "POLICY_DENIED" });
      expect(target.click).not.toHaveBeenCalled();
    },
  );
});
