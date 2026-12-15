import { describe, expect, test } from "vitest";
import {
  browserUrlAllowed,
  normalizeBrowserOrigin,
  normalizeBrowserOrigins,
} from "../../src/remote/browser-origins.js";

describe("browser site authorization", () => {
  test("requires explicitly named hosts; denies unrestricted and wildcard patterns", () => {
    for (const pattern of ["*", "*.example.test", "https://*.example.test"]) {
      expect(normalizeBrowserOrigin(pattern)).toBeUndefined();
      expect(browserUrlAllowed("https://example.test/", [pattern])).toBe(false);
    }
  });

  test("restricts the shared-tabs scope to ordinary web pages while preserving explicit sharing", () => {
    expect(normalizeBrowserOrigins(["SHARED-TABS"])).toEqual(["shared-tabs"]);
    expect(browserUrlAllowed("https://new.example/page", ["shared-tabs"])).toBe(true);
    expect(browserUrlAllowed("http://another.example:8080/", ["shared-tabs"])).toBe(true);
    for (const forbidden of [
      "file:///etc/passwd",
      "chrome://settings",
      "https://addons.mozilla.org/en-US/firefox/",
      "https://chromewebstore.google.com/",
      "https://user:password@new.example",
    ]) {
      expect(browserUrlAllowed(forbidden, ["shared-tabs"]), forbidden).toBe(false);
    }
    expect(browserUrlAllowed("https://new.example/", ["shared-tabs", "new.example"])).toBe(false);
    expect(() => normalizeBrowserOrigins(["shared-tabs", "new.example"])).toThrow(
      "cannot be mixed",
    );
    expect(() => normalizeBrowserOrigins(["*"])).toThrow();
  });

  test("normalizes exact hosts and keeps explicit ports for scheme-less entries", () => {
    expect(normalizeBrowserOrigin(" HTTPS://Example.TEST/ ")).toBe("https://example.test");
    expect(normalizeBrowserOrigin("example.test:443")).toBe("example.test:443");
    expect(normalizeBrowserOrigin("localhost:3000")).toBe("localhost:3000");
    expect(browserUrlAllowed("https://example.test/", ["example.test:443"])).toBe(true);
    expect(browserUrlAllowed("http://example.test/", ["example.test:443"])).toBe(false);
    expect(browserUrlAllowed("http://example.test:443/", ["example.test:443"])).toBe(true);
    expect(browserUrlAllowed("https://example.test:8443/", ["example.test"])).toBe(false);
    expect(browserUrlAllowed("http://example.test/", ["https://example.test"])).toBe(false);
  });

  test("does not authorize lookalike or subdomain hosts", () => {
    for (const url of [
      "https://other.example.test/",
      "https://example.test.evil.test/",
      "https://evil-example.test/",
      "https://example.test@evil.test/",
      "https://user:pass@example.test/",
    ]) {
      expect(browserUrlAllowed(url, ["example.test"])).toBe(false);
    }
    expect(browserUrlAllowed("https://example.test/path?x=1", ["example.test"])).toBe(true);
  });

  test("rejects malformed and ambiguous policy inputs", () => {
    for (const pattern of [
      "https://example.test/path",
      "example.test?query",
      "example.test#fragment",
      "example.test:",
      "example.test:0",
      "example.test:65536",
      "example.test\\evil.test",
      "example.test\u0000",
      "%65xample.test",
      "user@example.test",
      "https://127.1",
    ]) {
      expect(normalizeBrowserOrigin(pattern), JSON.stringify(pattern)).toBeUndefined();
    }
  });

  test("accepts canonical IPv4 only and preserves ordinary DNS and IPv6 sites", () => {
    expect(normalizeBrowserOrigin("https://127.0.0.1")).toBe("https://127.0.0.1");
    expect(normalizeBrowserOrigin("127.0.0.1:8080")).toBe("127.0.0.1:8080");
    expect(normalizeBrowserOrigin("https://[::1]")).toBe("https://[::1]");
    expect(normalizeBrowserOrigin("1.2.3.example.test")).toBe("1.2.3.example.test");
    for (const host of [
      "127.1",
      "0177.0.0.1",
      "0x7f.0.0.1",
      "2130706433",
      "127.000.0.1",
      "127.0.0.1.",
    ]) {
      expect(normalizeBrowserOrigin(host), host).toBeUndefined();
    }
  });

  test("does not allow non-web pages or extension store pages", () => {
    for (const url of [
      "file:///test",
      "chrome://settings/",
      "about:config",
      "chrome-extension://example/",
      "https://chromewebstore.google.com/detail/example",
      "https://chrome.google.com/webstore/detail/example",
      "https://addons.mozilla.org/en-US/firefox/",
      "https://microsoftedge.microsoft.com/addons/detail/example",
    ]) {
      const host = new URL(url).hostname;
      expect(browserUrlAllowed(url, [host])).toBe(false);
    }
  });

  test("empty or invalid policy stays denied and canonical entries deduplicate", () => {
    expect(browserUrlAllowed("https://example.test/", [])).toBe(false);
    expect(normalizeBrowserOrigins([" example.test ", "EXAMPLE.TEST", " "])).toEqual([
      "example.test",
    ]);
    expect(() => normalizeBrowserOrigins(["example.test", "*"])).toThrow();
    expect(() => normalizeBrowserOrigins(null)).toThrow();
    expect(() =>
      normalizeBrowserOrigins(Array.from({ length: 51 }, (_, i) => `site${i}.test`)),
    ).toThrow();
  });
});
