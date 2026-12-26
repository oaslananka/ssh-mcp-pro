import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { browserFamilyFromUserAgent } from "../../src/remote/web-dashboard-browser-steps.js";
import { publicPages } from "../../src/remote/web-dashboard-public-content.js";
import { renderPublicPageAsHtml } from "../../src/remote/web-dashboard-public-html.js";
import { DASHBOARD_PAGE_RENDER_SCRIPT } from "../../src/remote/web-dashboard-page-render-script.js";
import { testConfig } from "../helpers/web-dashboard-fixture.js";

const CHROME_LISTING =
  "https://chromewebstore.google.com/detail/ssh-mcp-pro/linbodonbbdohinlhhahejndmaablmho";
const FIREFOX_LISTING = "https://addons.mozilla.org/firefox/addon/ssh-mcp-pro-browser-sharing/";

describe("browser extension install links", () => {
  test("the public browser setup page links to both store listings", () => {
    const config = testConfig(".");
    const page = publicPages(config).find((entry) => entry.path === "/browser-setup");
    const html = renderPublicPageAsHtml(page!, config);
    expect(html).toContain(`href="${CHROME_LISTING}"`);
    expect(html).toContain(`href="${FIREFOX_LISTING}"`);
    // Installing comes first, ahead of the explanations.
    expect(html.indexOf(CHROME_LISTING)).toBeLessThan(html.indexOf("Press Connect browser"));
  });

  test("the page offers the store of the visitor's browser and says so to caches", () => {
    const config = testConfig(".");
    const page = publicPages(config).find((entry) => entry.path === "/browser-setup")!;
    for (const [family, agent] of [
      ["chrome", "Mozilla/5.0 (Windows NT 10.0) Chrome/143.0 Safari/537.36"],
      ["edge", "Mozilla/5.0 (Windows NT 10.0) Chrome/143.0 Safari/537.36 Edg/143.0"],
      ["firefox", "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0"],
      ["other", "Mozilla/5.0 (Linux; Android 16) Chrome/143.0 Mobile Safari/537.36"],
      ["other", "Mozilla/5.0 (Macintosh) Version/26.0 Safari/605.1.15"],
      ["other", ""],
    ] as const) {
      expect(browserFamilyFromUserAgent(agent)).toBe(family);
      expect(renderPublicPageAsHtml(page, config, family)).toContain(`data-browser="${family}"`);
    }
  });

  test("the store workflow looks for text the setup page really has", () => {
    const config = testConfig(".");
    const page = publicPages(config).find((entry) => entry.path === "/browser-setup")!;
    const html = renderPublicPageAsHtml(page, config);
    const workflow = readFileSync(".github/workflows/browser-extension-publish.yml", "utf8");
    const expected = [...workflow.matchAll(/grep -Fq '([^']+)' <<< "\$\{PAGE\}"/gu)];
    expect(expected.length).toBeGreaterThan(0);
    for (const [, text] of expected) expect(html).toContain(text);
  });

  test("the add-device note links to the listings, not a store search", () => {
    expect(DASHBOARD_PAGE_RENDER_SCRIPT).toContain(CHROME_LISTING);
    expect(DASHBOARD_PAGE_RENDER_SCRIPT).toContain(FIREFOX_LISTING);
    expect(DASHBOARD_PAGE_RENDER_SCRIPT).not.toContain("chromewebstore.google.com/search");
  });
});
