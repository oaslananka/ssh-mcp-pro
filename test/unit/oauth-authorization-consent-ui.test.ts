import { parseFragment } from "parse5";
import { describe, expect, test } from "vitest";
import {
  renderClientIdentityAsHtml,
  renderConsentProviderButtonsAsHtml,
} from "../../src/remote/oauth-authorization-consent-ui.js";
import { consentPermissions } from "../../src/remote/oauth-access-options.js";
import { RemoteStore } from "../../src/remote/store.js";

describe("OAuth consent output encoding", () => {
  test("renders metadata client names as text, not additional markup", () => {
    const store = new RemoteStore(":memory:");
    try {
      const clientId = "https://client.example/metadata";
      const clientName = 'Example <em>name</em> & "quoted"';
      store.insertClient({
        id: "fixture-row",
        clientId,
        clientName,
        redirectUris: ["https://client.example/callback"],
        grantTypes: ["authorization_code"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        createdAt: new Date().toISOString(),
      });
      const fragment = parseFragment(renderClientIdentityAsHtml(clientId, "localhost", store));
      expect(fragment.childNodes).toHaveLength(2);
      const identity = fragment.childNodes[0];
      if (!identity || !("tagName" in identity)) throw new Error("Missing identity element");
      expect(identity.tagName).toBe("p");
      const label = identity.childNodes[0];
      if (!label || !("tagName" in label)) throw new Error("Missing client label");
      expect(label.tagName).toBe("strong");
      expect(label.childNodes).toHaveLength(1);
      expect(label.childNodes[0]).toMatchObject({ nodeName: "#text", value: clientName });
      expect(identity.childNodes[1]).toMatchObject({
        nodeName: "#text",
        value: " · identity published by client.example",
      });
    } finally {
      store.close();
    }
  });

  test("preserves a reviewer return path as one encoded same-origin link", () => {
    const base = "https://gateway.example";
    const target = new URL("/oauth/authorize", base);
    target.searchParams.set("state", 'a&b" <example>');
    const fragment = parseFragment(
      renderConsentProviderButtonsAsHtml(target, false, true, true, true, base),
    );
    expect(fragment.childNodes).toHaveLength(3);
    const paragraph = fragment.childNodes[2];
    if (!paragraph || !("tagName" in paragraph)) throw new Error("Missing reviewer paragraph");
    const anchor = paragraph.childNodes[0];
    if (!anchor || !("tagName" in anchor)) throw new Error("Missing reviewer link");
    expect(anchor.tagName).toBe("a");
    expect(anchor.attrs.map((attr) => attr.name)).toEqual(["href"]);
    const href = anchor.attrs[0]!.value;
    const destination = new URL(href, base);
    expect(destination.origin).toBe(base);
    expect(destination.pathname).toBe("/oauth/reviewer/login");
    expect(destination.searchParams.get("return_to")).toBe(target.pathname + target.search);
    expect(
      parseFragment(renderConsentProviderButtonsAsHtml(target, true, true, true, true, base))
        .childNodes,
    ).toHaveLength(1);
    expect(renderConsentProviderButtonsAsHtml(target, false, false, false, false, base)).toBe("");
  });
});

describe("OAuth consent wording", () => {
  test("offers the reviewer sandbox without naming one AI provider", () => {
    const base = "https://gateway.example";
    const html = renderConsentProviderButtonsAsHtml(
      new URL("/oauth/authorize", base),
      false,
      true,
      true,
      true,
      base,
    );
    expect(html).toContain("Sign in to the reviewer sandbox");
    expect(html).not.toMatch(/OpenAI|ChatGPT/u);
  });

  test("mentions browser control only when a browser scope was requested", () => {
    const readOnly = "hosts:read agents:read status:read";
    expect(consentPermissions(false, readOnly, readOnly, readOnly)).not.toContain(
      "Browser control (optional)",
    );
    const withBrowser = "hosts:read browser:read";
    expect(consentPermissions(false, withBrowser, withBrowser, withBrowser)).toContain(
      "Browser control (optional)",
    );
  });
});
