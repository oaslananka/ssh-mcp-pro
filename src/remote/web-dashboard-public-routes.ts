import { browserFamilyFromUserAgent } from "./web-dashboard-browser-steps.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RemoteConfig } from "./types.js";
import {
  markdownPath,
  PUBLIC_CONTENT_MODIFIED,
  PUBLIC_DESCRIPTION,
  publicPages,
  publicUrl,
  renderPageMarkdown,
  sitemapAsMarkdown,
  type PublicPage,
} from "./web-dashboard-public-content.js";
import { publicOpenApi } from "./web-dashboard-public-api.js";
import {
  PUBLIC_HOME_CSS,
  PUBLIC_SITE_CSS,
  renderPublicPageAsHtml,
} from "./web-dashboard-public-html.js";
import { escape as escapeAsHtml } from "html-escaper";

type Representation = "html" | "markdown" | undefined;

function parseQuality(raw: string | undefined): number {
  if (raw === undefined) return 1;
  if (raw.length > 5) return 0;
  const parts = raw.split(".");
  const whole = parts.at(0);
  const fraction = parts.at(1) ?? "";
  if (parts.length > 2 || (whole !== "0" && whole !== "1")) return 0;
  if (fraction.length > 3 || [...fraction].some((c) => c < "0" || c > "9")) return 0;
  if (whole === "1" && [...fraction].some((c) => c !== "0")) return 0;
  return Number(raw);
}

// Specific media types take precedence over wildcards; ties preserve the browser default.
export function negotiatePublicPage(accept: string | undefined): Representation {
  if (!accept?.trim()) return "html";
  const ranges = accept
    .toLowerCase()
    .split(",")
    .map((part) => {
      const [type = "", ...params] = part.trim().split(";");
      const raw = params
        .map((p) => p.trim())
        .find((p) => p.startsWith("q="))
        ?.slice(2);
      const q = parseQuality(raw);
      return { type: type.trim(), q };
    });
  const quality = (type: string) => {
    for (const match of [type, "text/*", "*/*"]) {
      const found = ranges.find((r) => r.type === match);
      if (found) return found.q;
    }
    return 0;
  };
  const browserQuality = quality("text/html");
  const markdownQuality = quality("text/markdown");
  if (browserQuality === 0 && markdownQuality === 0) return undefined;
  return markdownQuality > browserQuality ? "markdown" : "html";
}

function publicLinks(page: PublicPage, config: RemoteConfig): string {
  return [
    "<" + publicUrl(config, page.path) + '>; rel="canonical"',
    "<" + publicUrl(config, markdownPath(page.path)) + '>; rel="alternate"; type="text/markdown"',
    "<" + publicUrl(config, "/llms.txt") + '>; rel="describedby"',
    "<" + publicUrl(config, "/sitemap.md") + '>; rel="sitemap"',
  ].join(", ");
}

function send(
  req: IncomingMessage,
  res: ServerResponse,
  type: string,
  render: () => string,
  extra: Record<string, string> = {},
): void {
  res.writeHead(200, {
    "Content-Type": type + "; charset=utf-8",
    "Cache-Control": "public, max-age=300",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...extra,
  });
  res.end(req.method === "HEAD" ? undefined : render());
}

function llms(pages: readonly PublicPage[], config: RemoteConfig): string {
  return [
    "# SSH MCP Pro",
    "",
    "> " + PUBLIC_DESCRIPTION,
    "",
    "Public documentation only. Complete OAuth authorization and respect device policy before using remote MCP tools.",
    "",
    "## Documentation",
    "",
    ...pages.map(
      (p) =>
        "- [" + p.title + "](" + publicUrl(config, markdownPath(p.path)) + "): " + p.description,
    ),
    "",
    "## Integration reference",
    "",
    "- [Public MCP transport API](" +
      publicUrl(config, "/openapi.json") +
      "): OpenAPI reference for discovery and authenticated transport.",
    "- [Agent guidance](" +
      publicUrl(config, "/AGENTS.md") +
      "): Safe integration workflow and boundaries.",
    "",
  ].join("\n");
}

function robots(config: RemoteConfig): string {
  // Robots directives are not access controls. Actual private routes still enforce authentication.
  return [
    "User-agent: *",
    "Allow: /",
    "Allow: /llms.txt",
    "Disallow: /dashboard",
    "Disallow: /api/",
    "Disallow: /auth/",
    "Disallow: /oauth/",
    "Disallow: /mcp",
    "Disallow: /readyz",
    "Disallow: /install",
    "Disallow: /.well-known/openai-apps-challenge",
    "Disallow: /.well-known/google-connected-apps",
    "Sitemap: " + publicUrl(config, "/sitemap.xml"),
    "",
  ].join("\n");
}

// The sitemap is XML; HTML entity escaping is also valid for XML text nodes.
function renderSitemapAsHtmlEscapedXml(pages: readonly PublicPage[], config: RemoteConfig): string {
  let entriesAsHtml = "";
  for (const p of pages) {
    entriesAsHtml +=
      "<url><loc>" +
      escapeAsHtml(publicUrl(config, p.path)) +
      "</loc><lastmod>" +
      escapeAsHtml(p.modified ?? PUBLIC_CONTENT_MODIFIED) +
      "</lastmod></url>";
  }
  return (
    '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    entriesAsHtml +
    "</urlset>"
  );
}

function agentGuidance(config: RemoteConfig): string {
  return [
    "# SSH MCP Pro agent integration",
    "",
    "## Project overview",
    "",
    "SSH MCP Pro connects compatible MCP clients to explicitly authorized devices through a policy-controlled gateway. Public documentation is not a grant.",
    "",
    "## Installation",
    "",
    "Sign in to the [workspace](" +
      publicUrl(config, "/dashboard") +
      ") and enroll a computer you own or manage with permission. Follow its platform-specific device agent installation instructions. The browser extension and native host are optional and only needed for explicit tab sharing.",
    "",
    "## Configuration",
    "",
    "Configure a compatible MCP client with the hosted endpoint " +
      publicUrl(config, "/mcp") +
      ". Discover the OAuth protected-resource metadata and complete the client's authorization flow. Grant access only to the intended devices and capabilities; the public server URL alone grants no access.",
    "",
    "## Usage",
    "",
    "After authorization, discover the permitted tools with an authenticated MCP tools/list request. Start with read-only inspection, confirm the target device and effective policy, and verify results before attempting changes. For local stdio use, the documented command is npx -y ssh-mcp-pro.",
    "",
    "## API and tools",
    "",
    "- [Public transport contract](" + publicUrl(config, "/openapi.json") + ")",
    "- [Protected resource metadata](" +
      publicUrl(config, "/.well-known/oauth-protected-resource") +
      ")",
    "",
    "## Security and constraints",
    "",
    "Only operate devices the user owns or is authorized to manage. Respect local policy, capability scopes, account separation and explicit tab sharing. Do not infer access from a public URL or circumvent authentication. Never collect private device information, tokens or credentials from public discovery files.",
    "",
    "## Commands and testing",
    "",
    "Use a compatible MCP client for server discovery and authenticated tools/list. For local use, the documented stdio launch command is npx -y ssh-mcp-pro. Begin with read-only inspection, confirm the target device and effective permissions, and verify expected results. Do not use a live device for an unapproved test.",
    "",
    "## Documentation",
    "",
    "- [Overview](" + publicUrl(config, "/index.md") + ")",
    "- [Browser setup](" + publicUrl(config, "/browser-setup.md") + ")",
    "- [Glossary](" + publicUrl(config, "/glossary.md") + ")",
    "",
  ].join("\n");
}

const PUBLIC_PATHS = new Set([
  "/",
  "/.md",
  "/index.md",
  "/browser-setup",
  "/browser-setup.md",
  "/glossary",
  "/glossary.md",
  "/privacy",
  "/privacy.md",
  "/terms",
  "/terms.md",
  "/support",
  "/support.md",
  "/llms.txt",
  "/llms-full.txt",
  "/robots.txt",
  "/sitemap.xml",
  "/sitemap.md",
  "/AGENTS.md",
  "/openapi.json",
  "/public-site.css",
  "/public-home.css",
]);

/** Only fixed, explicitly public resources can enter this handler. */
export function servePublicDiscovery(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  config: RemoteConfig,
  hasSession: () => boolean,
): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (pathname === "/" && hasSession()) {
    // Keep account data on the private workspace URL.
    res.writeHead(302, {
      Location: "/dashboard",
      "Cache-Control": "no-store",
      Vary: "Cookie, Accept",
      "X-Robots-Tag": "noindex, nofollow",
    });
    res.end();
    return true;
  }

  if (!PUBLIC_PATHS.has(pathname)) return false;
  const pages = publicPages(config);
  const page = pages.find(
    (p) =>
      pathname === p.path ||
      pathname === markdownPath(p.path) ||
      (p.path === "/" && pathname === "/.md"),
  );
  if (page) {
    servePage(req, res, pathname, config, pages, page);
    return true;
  }
  return serveDiscoveryFile(req, res, pathname, config, pages);
}

/** The browser guide shows the button that matches the visitor's browser. */
function pageVary(pathname: string): string {
  if (pathname === "/") return "Accept, Cookie";
  return pathname === "/browser-setup" ? "Accept, User-Agent" : "Accept";
}

function servePage(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  config: RemoteConfig,
  pages: readonly PublicPage[],
  page: PublicPage,
): void {
  const representation =
    pathname === page.path ? negotiatePublicPage(req.headers.accept) : "markdown";
  const headers = {
    Vary: pageVary(pathname),
    Link: publicLinks(page, config),
    ...(pathname === "/" ? { "Cache-Control": "private, no-store" } : {}),
  };
  if (!representation) {
    res.writeHead(406, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      Vary: headers.Vary,
    });
    res.end(req.method === "HEAD" ? undefined : "Accept text/html or text/markdown");
    return;
  }
  if (representation === "markdown") {
    send(req, res, "text/markdown", () => renderPageMarkdown(page, pages, config), headers);
  } else {
    const browser = browserFamilyFromUserAgent(req.headers["user-agent"]);
    send(req, res, "text/html", () => renderPublicPageAsHtml(page, config, browser), headers);
  }
}

function serveDiscoveryFile(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  config: RemoteConfig,
  pages: readonly PublicPage[],
): boolean {
  switch (pathname) {
    case "/llms.txt":
      send(req, res, "text/plain", () => llms(pages, config));
      return true;
    case "/llms-full.txt":
      send(req, res, "text/plain", () =>
        pages.map((p) => renderPageMarkdown(p, pages, config)).join("\n---\n"),
      );
      return true;
    case "/robots.txt":
      send(req, res, "text/plain", () => robots(config));
      return true;
    case "/sitemap.xml":
      send(req, res, "application/xml", () => renderSitemapAsHtmlEscapedXml(pages, config));
      return true;
    case "/sitemap.md":
      send(
        req,
        res,
        "text/markdown",
        () => "# SSH MCP Pro documentation\n\n" + sitemapAsMarkdown(pages, config),
      );
      return true;
    case "/AGENTS.md":
      send(req, res, "text/markdown", () => agentGuidance(config));
      return true;
    case "/openapi.json":
      send(req, res, "application/json", () => JSON.stringify(publicOpenApi(config), null, 2));
      return true;
    case "/public-home.css":
      send(req, res, "text/css", () => PUBLIC_HOME_CSS);
      return true;
    case "/public-site.css":
      send(req, res, "text/css", () => PUBLIC_SITE_CSS);
      return true;
    default:
      return false;
  }
}
