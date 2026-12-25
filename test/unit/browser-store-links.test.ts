import { describe, expect, test } from "vitest";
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
    expect(html.indexOf(CHROME_LISTING)).toBeLessThan(html.indexOf("Connect this browser"));
  });

  test("the add-device note links to the listings, not a store search", () => {
    expect(DASHBOARD_PAGE_RENDER_SCRIPT).toContain(CHROME_LISTING);
    expect(DASHBOARD_PAGE_RENDER_SCRIPT).toContain(FIREFOX_LISTING);
    expect(DASHBOARD_PAGE_RENDER_SCRIPT).not.toContain("chromewebstore.google.com/search");
  });
});
