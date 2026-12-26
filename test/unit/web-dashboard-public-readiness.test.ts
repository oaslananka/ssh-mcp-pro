import type { ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "parse5";
import type { DefaultTreeAdapterMap } from "parse5";
import { describe, expect, test } from "vitest";
import { RemoteControlPlane } from "../../src/remote/control-plane.js";
import { hashSecret, randomToken } from "../../src/remote/crypto.js";
import { publicPages } from "../../src/remote/web-dashboard-public-content.js";
import { renderPublicPageAsHtml } from "../../src/remote/web-dashboard-public-html.js";
import {
  PRIVACY_MARKDOWN,
  TERMS_MARKDOWN,
  SUPPORT_MARKDOWN,
} from "../../src/remote/web-dashboard-public-legal-source.js";
import { negotiatePublicPage } from "../../src/remote/web-dashboard-public-routes.js";
import { captureResponse, request, testConfig } from "../helpers/web-dashboard-fixture.js";

type HtmlNode = DefaultTreeAdapterMap["node"];
function elements(node: HtmlNode, tag: string): DefaultTreeAdapterMap["element"][] {
  const match = "tagName" in node && node.tagName === tag ? [node] : [];
  return [
    ...match,
    ...("childNodes" in node ? node.childNodes.flatMap((child) => elements(child, tag)) : []),
  ];
}
function textContent(node: HtmlNode): string {
  if ("value" in node) return node.value;
  return "childNodes" in node ? node.childNodes.map(textContent).join("") : "";
}
async function withPlane(run: (cp: RemoteControlPlane) => Promise<void>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "public-readiness-"));
  const cp = new RemoteControlPlane(testConfig(dir));
  try {
    await cp.initialize();
    await run(cp);
  } finally {
    cp.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
async function get(
  cp: RemoteControlPlane,
  pathname: string,
  headers: Record<string, string> = {},
  method = "GET",
) {
  const response = captureResponse();
  expect(
    await cp.handleHttp(
      request(method, pathname, headers),
      response as unknown as ServerResponse,
      pathname,
    ),
  ).toBe(true);
  return response;
}
describe("public discovery and representation boundaries", () => {
  test("compiled legal text exactly matches the authoritative documents", () => {
    expect(PRIVACY_MARKDOWN).toBe(readFileSync("docs/security/privacy-policy.md", "utf8"));
    expect(TERMS_MARKDOWN).toBe(readFileSync("docs/security/terms-of-service.md", "utf8"));
    expect(SUPPORT_MARKDOWN).toBe(readFileSync("docs/security/support.md", "utf8"));
  });

  test("encodes JSON-LD in script context without changing the original text", async () => {
    await withPlane(async (cp) => {
      const title = 'Public "title" & <tag> <!-- <ScRiPt> </ScRiPt><script>unexpected()</script>';
      const description = "A literal < sign, > sign, and & ampersand.";
      const markupAsHtml = renderPublicPageAsHtml(
        { path: "/glossary", title, description, sections: [] },
        cp.config,
      );
      const document = parse(markupAsHtml);
      const scripts = elements(document, "script");
      expect(scripts).toHaveLength(1);
      const script = scripts.at(0);
      if (!script) throw new Error("JSON-LD missing");
      const json = textContent(script);
      expect(json.toLowerCase()).not.toContain("</script");
      expect(json).not.toContain("<!--");
      expect(JSON.parse(json)).toMatchObject({
        name: title,
        headline: title,
        description,
        breadcrumb: {
          "@type": "BreadcrumbList",
          itemListElement: [
            {
              "@type": "ListItem",
              position: 1,
              name: "Home",
              item: new URL("/", cp.config.publicBaseUrl).href,
            },
            {
              "@type": "ListItem",
              position: 2,
              name: title,
              item: new URL("/glossary", cp.config.publicBaseUrl).href,
            },
          ],
        },
      });
      expect(textContent(document)).toContain(title);
    });
  });

  test("negotiates exact media preferences without ignoring exclusions", () => {
    for (const [accept, expected] of [
      [undefined, "html"],
      ["text/html, */*;q=0.8", "html"],
      ["text/markdown", "markdown"],
      ["text/html;q=0.8, text/markdown;q=0.9", "markdown"],
      ["text/markdown;q=0, */*;q=0.5", "html"],
      ["text/html;q=0,text/*;q=0.8", "markdown"],
      ["text/html;q=0,text/markdown;q=0", undefined],
      ["application/json", undefined],
      ["text/markdown;q=garbage", undefined],
      ["text/markdown;q=0.123", "markdown"],
      ["text/markdown;q=1.000", "markdown"],
      ["text/markdown;q=1.001", undefined],
      ["text/markdown;q=0.1234", undefined],
      ["text/markdown;q=0.1.2", undefined],
      ["text/markdown;q=.5", undefined],
    ] as const)
      expect(negotiatePublicPage(accept)).toBe(expected);
  });

  test("serves meaningful semantic HTML and equivalent public Markdown", async () => {
    await withPlane(async (cp) => {
      for (const page of publicPages(cp.config)) {
        const html = await get(cp, page.path);
        const markdown = await get(cp, page.path, { accept: "text/markdown" });
        const mirror = await get(cp, page.path === "/" ? "/index.md" : page.path + ".md");
        expect(html.statusCode).toBe(200);
        expect(markdown.statusCode).toBe(200);
        expect(markdown.getHeader("content-type")).toContain("text/markdown");
        expect(markdown.getHeader("vary")).toContain("Accept");
        expect(String(html.getHeader("vary")).includes("User-Agent")).toBe(
          page.path === "/browser-setup",
        );
        expect(markdown.getHeader("link")).toContain('rel="describedby"');
        expect(markdown.body).toEqual(mirror.body);
        expect(markdown.body.startsWith("---\n")).toBe(true);
        expect(markdown.body).toContain("last_updated: " + (page.modified ?? "2026-12-16"));
        expect(markdown.body).toContain(new URL("/sitemap.md", cp.config.publicBaseUrl).href);
        const document = parse(html.body);
        expect(elements(document, "h1")).toHaveLength(1);
        expect(elements(document, "main")).toHaveLength(1);
        // The home page leads with the product headline; its <title> stays the indexable page title.
        expect(textContent(elements(document, "h1")[0]!)).toBe(
          page.path === "/" ? "Your machines. Inside your AI chat." : (page.heading ?? page.title),
        );
        const main = textContent(elements(document, "main")[0]!);
        // Bare links are shown without their scheme and trailing slash.
        const readable = (text: string) => text.replaceAll("https://", "").replace(/[\s/]+/gu, "");
        expect(main.length / html.body.length).toBeGreaterThan(0.1);
        for (const section of page.sections) {
          expect(main).toContain(section.title);
          expect(markdown.body).toContain(section.title);
          for (const paragraph of section.paragraphs) {
            expect(readable(main)).toContain(
              readable(
                paragraph
                  .replace(/^[-] /u, "")
                  .replaceAll("**", "")
                  .replaceAll("*", "")
                  .replaceAll("`", "")
                  .replace(/\[([^\]]+)\]\(https:\/\/[^)]+\)/gu, "$1"),
              ),
            );
            expect(markdown.body).toContain(paragraph);
          }
        }
        if (page.sourceMarkdown) {
          expect(markdown.body).toContain(page.sourceMarkdown.trimEnd());
          for (const line of page.intro ?? []) {
            expect(readable(main)).toContain(readable(line.replaceAll("*", "")));
          }
        }
        const script = elements(document, "script");
        expect(script).toHaveLength(1);
        expect(script[0]!.attrs).toContainEqual({ name: "type", value: "application/ld+json" });
        expect(JSON.parse(textContent(script[0]!))).toMatchObject({
          name: page.title,
          description: page.description,
          dateModified: page.modified ?? "2026-12-16",
          breadcrumb: {
            "@type": "BreadcrumbList",
            itemListElement: [
              {
                "@type": "ListItem",
                position: 1,
                name: "Home",
                item: new URL("/", cp.config.publicBaseUrl).href,
              },
              ...(page.path === "/"
                ? []
                : [
                    {
                      "@type": "ListItem",
                      position: 2,
                      name: page.title,
                      item: new URL(page.path, cp.config.publicBaseUrl).href,
                    },
                  ]),
            ],
          },
        });
        const head = await get(cp, page.path, { accept: "text/markdown" }, "HEAD");
        expect(head.statusCode).toBe(200);
        expect(head.body).toBe("");
        expect(head.getHeader("content-type")).toBe(markdown.getHeader("content-type"));
      }
      const rejected = await get(cp, "/", { accept: "application/json" });
      expect(rejected.statusCode).toBe(406);
      expect(rejected.getHeader("vary")).toContain("Accept");
    });
  });

  test("discovery links resolve and the transport contract declares bearer authentication", async () => {
    await withPlane(async (cp) => {
      const llms = await get(cp, "/llms.txt");
      expect(llms.getHeader("content-type")).toContain("text/plain");
      expect(llms.body.startsWith("# SSH MCP Pro\n")).toBe(true);
      for (const match of llms.body.matchAll(/\]\(([^)]+)\)/gu)) {
        const linked = new URL(match[1]!);
        expect(linked.origin).toBe(new URL(cp.config.publicBaseUrl).origin);
        expect((await get(cp, linked.pathname)).statusCode).toBe(200);
      }
      const agents = await get(cp, "/AGENTS.md");
      for (const heading of ["## Installation", "## Configuration", "## Usage"]) {
        expect(agents.body).toContain(heading);
      }
      expect(agents.body).toContain(new URL("/mcp", cp.config.publicBaseUrl).href);
      expect(agents.body).toContain("OAuth");
      expect(agents.body).not.toContain("private-fixture-account");
      const full = await get(cp, "/llms-full.txt");
      expect(full.body).toContain("SSH MCP Pro glossary");
      const robots = await get(cp, "/robots.txt");
      expect(robots.body).toContain("Disallow: /dashboard");
      expect(robots.body).toContain("Disallow: /oauth/");
      expect(robots.body).toContain("Allow: /llms.txt");
      const sitemap = await get(cp, "/sitemap.xml");
      expect(sitemap.body).toContain("<lastmod>2026-12-16</lastmod>");
      expect(sitemap.body).not.toContain("<loc>" + cp.config.publicBaseUrl + "/dashboard");
      const api = JSON.parse((await get(cp, "/openapi.json")).body);
      expect(api.openapi).toBe("3.1.0");
      expect(api.paths["/mcp"].post.security).toEqual([{ bearerAuth: [] }]);
      expect(api.components.securitySchemes.bearerAuth.scheme).toBe("bearer");
      expect(api.paths["/api/dashboard/me"]).toBeUndefined();
      const anonymous = await get(cp, "/api/dashboard/ai-clients");
      expect(anonymous.statusCode).toBe(401);
    });
  });

  test("the header marks only the page that is open, and glossary terms stand out", async () => {
    await withPlane(async (cp) => {
      const marked = async (path: string) =>
        elements(parse((await get(cp, path)).body), "a")
          .filter((link) => link.attrs.some((attr) => attr.name === "aria-current"))
          .map((link) => textContent(link));
      expect(await marked("/browser-setup")).toEqual(["Browser"]);
      expect(await marked("/support")).toEqual(["Support"]);
      expect(await marked("/")).toEqual([]);
      const glossary = await get(cp, "/glossary");
      expect(glossary.body).toContain("<strong>Device agent</strong>: ");
      const privacy = await get(cp, "/privacy");
      expect(elements(parse(privacy.body), "strong")).toHaveLength(0);
    });
  });

  test("never renders an authenticated user's identity into public documents", async () => {
    await withPlane(async (cp) => {
      const user = cp.oauth.upsertGitHubUser({ id: "101", login: "private-fixture-account" });
      const token = randomToken(32);
      const now = new Date().toISOString();
      cp.store.createDashboardSession(
        hashSecret(token),
        user.id,
        new Date(Date.now() + 60_000).toISOString(),
        now,
      );
      const headers = { cookie: "ssh_mcp_web_session=" + token, accept: "text/markdown" };
      const root = await get(cp, "/", headers);
      expect(root.statusCode).toBe(302);
      expect(root.getHeader("location")).toBe("/dashboard");
      expect(root.getHeader("cache-control")).toBe("no-store");
      expect(root.getHeader("x-robots-tag")).toContain("noindex");
      for (const pathname of [
        "/index.md",
        "/llms.txt",
        "/llms-full.txt",
        "/AGENTS.md",
        "/openapi.json",
        "/sitemap.md",
        "/glossary.md",
        "/browser-setup.md",
      ]) {
        const signedIn = await get(cp, pathname, headers);
        const anonymous = await get(cp, pathname, { accept: "text/markdown" });
        expect(signedIn.body).toEqual(anonymous.body);
        expect(signedIn.body).not.toContain("private-fixture-account");
        expect(signedIn.body).not.toContain(token);
      }
      const dashboard = await get(cp, "/dashboard", headers);
      expect(dashboard.getHeader("x-robots-tag")).toContain("noindex");
      expect(dashboard.getHeader("cache-control")).toBe("no-store");
    });
  });
});
