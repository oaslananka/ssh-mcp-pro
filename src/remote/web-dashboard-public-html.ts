import { escape as escapeAsHtml } from "html-escaper";
import encodeScriptJsonAsHtml from "jsesc";
import { DASHBOARD_BRAND_FINGERPRINT } from "./web-dashboard-brand.js";
import {
  markdownPath,
  PUBLIC_CONTENT_MODIFIED,
  publicUrl,
  type PublicPage,
  type PublicSection,
} from "./web-dashboard-public-content.js";
import type { RemoteConfig } from "./types.js";
import { BRAND_STYLES } from "./web-dashboard-brand-styles.js";
import { EXPERIENCE_STYLES } from "./web-dashboard-experience-styles.js";
import {
  landingHeroAsHtml,
  landingLocalAsHtml,
  landingOnboardingAsHtml,
} from "./web-dashboard-landing.js";
import { DASHBOARD_STYLES } from "./web-dashboard-styles.js";

type PublicConfig = Pick<
  RemoteConfig,
  | "publicBaseUrl"
  | "googleClientId"
  | "googleClientSecret"
  | "githubClientId"
  | "githubClientSecret"
>;

/** The packaged legal Markdown has a deliberately small syntax. Do not allow raw HTML. */
function publicInlineAsHtml(text: string): string {
  // Link targets must be fixed HTTPS URLs in the shipped documents. Escape all text and attributes.
  const plain = text.replaceAll("**", "").replaceAll("*", "").replaceAll("`", "");
  let resultAsHtml = "";
  let cursor = 0;
  for (const match of plain.matchAll(
    /\[([^\]]+)\]\((https:\/\/[^)\s]+)\)|(https:\/\/[^\s<>()]+)/gu,
  )) {
    const index = match.index;
    resultAsHtml += escapeAsHtml(plain.slice(cursor, index));
    const linkedHref = match.at(2);
    const rawHref = linkedHref ?? match.at(3);
    if (!rawHref) continue;
    // Sentence punctuation is not part of a bare URL.
    const href = linkedHref ? rawHref : rawHref.replace(/[.,;:!?]+$/u, "");
    const label = match.at(1) ?? href;
    resultAsHtml +=
      '<a href="' +
      escapeAsHtml(href) +
      '">' +
      escapeAsHtml(label) +
      "</a>" +
      escapeAsHtml(rawHref.slice(href.length));
    cursor = index + match[0].length;
  }
  return resultAsHtml + escapeAsHtml(plain.slice(cursor));
}

function paragraphsAsHtml(paragraphs: readonly string[]): string {
  let resultAsHtml = "";
  let listOpen = false;
  for (const paragraph of paragraphs) {
    if (paragraph.startsWith("- ")) {
      if (!listOpen) resultAsHtml += "<ul>";
      listOpen = true;
      resultAsHtml += "<li>" + publicInlineAsHtml(paragraph.slice(2)) + "</li>";
    } else {
      if (listOpen) resultAsHtml += "</ul>";
      listOpen = false;
      resultAsHtml += "<p>" + publicInlineAsHtml(paragraph) + "</p>";
    }
  }
  return resultAsHtml + (listOpen ? "</ul>" : "");
}

function sectionAsHtml(section: PublicSection): string {
  let linksAsHtml = "";
  for (const link of section.links ?? []) {
    if (linksAsHtml) linksAsHtml += " · ";
    linksAsHtml += '<a href="' + escapeAsHtml(link.href) + '">' + escapeAsHtml(link.label) + "</a>";
  }
  return (
    "<section><h2>" +
    escapeAsHtml(section.title) +
    "</h2>" +
    paragraphsAsHtml(section.paragraphs) +
    (linksAsHtml ? '<p class="links">' + linksAsHtml + "</p>" : "") +
    "</section>"
  );
}

function serializeJsonLdAsHtml(page: PublicPage, canonical: string): string {
  // Public navigation only: never include dashboard users, device IDs, or OAuth state.
  const homeUrl = new URL("/", canonical).href;
  const breadcrumbs = [
    { "@type": "ListItem", position: 1, name: "Home", item: homeUrl },
    ...(page.path === "/"
      ? []
      : [{ "@type": "ListItem", position: 2, name: page.title, item: canonical }]),
  ];
  // JSON script elements are raw-text contexts, not HTML text or attributes.
  // Preserve JSON round-trip semantics while neutralizing script end tags and comment openers.
  return encodeScriptJsonAsHtml(
    {
      "@context": "https://schema.org",
      "@type": "WebPage",
      name: page.title,
      headline: page.title,
      description: page.description,
      url: canonical,
      dateModified: page.modified ?? PUBLIC_CONTENT_MODIFIED,
      breadcrumb: { "@type": "BreadcrumbList", itemListElement: breadcrumbs },
    },
    { json: true, isScriptContext: true },
  );
}

export function renderPublicPageAsHtml(page: PublicPage, config: PublicConfig): string {
  if (page.path === "/") return renderHomeAsHtml(page, config);
  const canonical = publicUrl(config, page.path);
  let sectionsAsHtml = "";
  for (const section of page.sections) sectionsAsHtml += sectionAsHtml(section);
  const introAsHtml = paragraphsAsHtml(page.intro ?? []);
  const titleAsHtml = escapeAsHtml(page.title);
  const descriptionAsHtml = escapeAsHtml(page.description);
  const canonicalAsHtml = escapeAsHtml(canonical);
  const markdownAsHtml = escapeAsHtml(markdownPath(page.path));
  const schemaAsHtml = serializeJsonLdAsHtml(page, canonical);
  const actionsAsHtml = '<a class="action primary" href="/dashboard">Open workspace</a>';
  return (
    '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">\n<title>' +
    titleAsHtml +
    '</title><meta name="description" content="' +
    descriptionAsHtml +
    '">\n<link rel="canonical" href="' +
    canonicalAsHtml +
    '"><meta property="og:title" content="' +
    titleAsHtml +
    '">\n<meta property="og:description" content="' +
    descriptionAsHtml +
    '"><meta property="og:url" content="' +
    canonicalAsHtml +
    '">\n<meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large">\n<link rel="alternate" type="text/markdown" href="' +
    markdownAsHtml +
    '"><link rel="describedby" href="/llms.txt">\n<link rel="icon" href="/favicon.ico?v=' +
    escapeAsHtml(DASHBOARD_BRAND_FINGERPRINT) +
    '"><link rel="stylesheet" href="/public-site.css">\n<script type="application/ld+json">' +
    schemaAsHtml +
    '</script></head>\n<body><a class="skip" href="#main">Skip to content</a>\n<header><a class="brand" href="/"><img src="/brand/ssh-mcp-pro-icon.png?v=' +
    escapeAsHtml(DASHBOARD_BRAND_FINGERPRINT) +
    '" alt="" width="46" height="46"><span>ssh-mcp-pro</span></a><nav aria-label="Public navigation"><a href="/browser-setup">Browser sharing</a><a href="/glossary">Glossary</a><a href="/dashboard">Workspace</a></nav></header>\n<main id="main"><div class="hero"><p class="eyebrow">POLICY-CONTROLLED REMOTE ACCESS · MCP SERVER</p><h1>' +
    titleAsHtml +
    '</h1><p class="lead">' +
    descriptionAsHtml +
    '</p><div class="actions">' +
    actionsAsHtml +
    "</div>" +
    "</div>" +
    introAsHtml +
    '<div class="sections">' +
    sectionsAsHtml +
    '</div></main>\n<footer><span>ssh-mcp-pro · Open-source remote operations</span><nav aria-label="Documentation and legal"><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="/support">Support</a><a href="/openapi.json">API reference</a><a href="/sitemap.md">Documentation sitemap</a><a href="' +
    markdownAsHtml +
    '">Markdown</a></nav></footer>\n</body></html>'
  );
}

/** Home page: the same landing the signed-out workspace shows, plus the indexable explanations. */
function renderHomeAsHtml(page: PublicPage, config: PublicConfig): string {
  const canonical = publicUrl(config, page.path);
  const titleAsHtml = escapeAsHtml(page.title);
  const descriptionAsHtml = escapeAsHtml(page.description);
  const canonicalAsHtml = escapeAsHtml(canonical);
  const markdownAsHtml = escapeAsHtml(markdownPath(page.path));
  const fingerprintAsHtml = escapeAsHtml(DASHBOARD_BRAND_FINGERPRINT);
  const google = Boolean(config.googleClientId && config.googleClientSecret);
  const github = Boolean(config.githubClientId && config.githubClientSecret);
  let learnAsHtml = "";
  for (const section of page.sections) learnAsHtml += sectionAsHtml(section);
  return (
    '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">\n<title>' +
    titleAsHtml +
    '</title><meta name="description" content="' +
    descriptionAsHtml +
    '"><meta name="theme-color" content="#10111F">\n<link rel="canonical" href="' +
    canonicalAsHtml +
    '"><meta property="og:title" content="' +
    titleAsHtml +
    '">\n<meta property="og:description" content="' +
    descriptionAsHtml +
    '"><meta property="og:url" content="' +
    canonicalAsHtml +
    '">\n<meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large">\n<link rel="alternate" type="text/markdown" href="' +
    markdownAsHtml +
    '"><link rel="describedby" href="/llms.txt">\n<link rel="icon" href="/favicon.ico?v=' +
    fingerprintAsHtml +
    '"><link rel="stylesheet" href="/public-home.css">\n<script type="application/ld+json">' +
    serializeJsonLdAsHtml(page, canonical) +
    '</script></head>\n<body><a class="skip" href="#main">Skip to content</a>\n<header class="public-header"><a class="logo-area" href="/" aria-label="ssh-mcp-pro home"><img class="brand-mark" src="/brand/ssh-mcp-pro-icon.png?v=' +
    fingerprintAsHtml +
    '" width="46" height="46" alt=""><span><span class="brand-title">ssh-mcp-pro</span><span class="brand-sub">Your computers, connected to AI</span></span></a><div class="user-area"><a class="btn btn-outline btn-sm" href="/dashboard">Open workspace</a></div></header>\n<main id="main" class="container"><div class="landing-shell">' +
    landingHeroAsHtml({ google: google || !github, github: github || !google }) +
    landingOnboardingAsHtml() +
    '<section class="home-learn" aria-labelledby="learn-heading"><div class="onboarding-section-head"><p class="eyebrow">LEARN MORE</p><h2 id="learn-heading">How it works, and what stays under your control.</h2></div><div class="home-learn-grid">' +
    learnAsHtml +
    '</div><p class="home-links"><a href="/browser-setup">Browser sharing guide</a><a href="/glossary">Glossary</a><a href="https://github.com/oaslananka/ssh-mcp-pro/releases/latest">Downloads</a><a href="https://oaslananka.github.io/ssh-mcp-pro/">Documentation</a></p></section>' +
    landingLocalAsHtml() +
    '</div></main>\n<footer class="site-footer"><span>ssh-mcp-pro · Designed for controlled remote operations</span><span><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/support">Support</a> · <a href="/openapi.json">API reference</a> · <a href="/sitemap.md">Sitemap</a> · <a href="' +
    markdownAsHtml +
    '">Markdown</a></span></footer>\n</body></html>'
  );
}

/** Stylesheet for the home page: the workspace theme plus the learn-more block. */
export const PUBLIC_HOME_CSS =
  DASHBOARD_STYLES +
  "\n" +
  BRAND_STYLES +
  "\n" +
  EXPERIENCE_STYLES +
  `
.skip{position:absolute;left:16px;top:-100px;background:#11141b;color:#f8fafc;padding:12px;z-index:10}.skip:focus{top:8px}
.home-learn{border-top:1px solid #1a202c;padding:46px 0 40px}
.home-learn-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:16px;margin-top:26px}
.home-learn-grid section{background:#11141b;border:1px solid #1e2430;border-radius:15px;padding:24px}
.home-learn-grid h2{font-size:18px;letter-spacing:-.02em;margin-bottom:10px}
.home-learn-grid p{color:#8e9bb0;font-size:14px;margin:0 0 10px}
.home-learn-grid .links{font-size:13px}
.home-links{display:flex;flex-wrap:wrap;gap:10px 22px;margin-top:22px;font-weight:650}
.home-links a,.home-learn-grid a{color:#58a6ff}
`;

export const PUBLIC_SITE_CSS = `
:root{color-scheme:dark;--bg:#090a0d;--panel:#121720;--border:#283244;--text:#f0f4fa;--muted:#b1bfd1;--accent:#7dc5ff}
*{box-sizing:border-box}body{margin:0;color:var(--text);background:var(--bg);font:16px/1.7 system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:var(--accent);text-underline-offset:3px}a:focus-visible{outline:3px solid #81ddcb;outline-offset:4px}
header,footer{display:flex;align-items:center;justify-content:space-between;gap:20px;flex-wrap:wrap;padding:20px clamp(20px,5vw,72px);background:#0d0f14;border-bottom:1px solid var(--border)}header nav,footer nav{display:flex;gap:16px;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:12px;text-decoration:none;color:var(--text);font-weight:750}.brand img{border-radius:9px}
main{max-width:1220px;margin:auto;padding:0 clamp(20px,4vw,48px) 60px}.hero{padding:clamp(44px,8vw,100px) 0 48px;background:radial-gradient(ellipse at 80% 10%,#14314a55,transparent 72%)}
.eyebrow{font-size:12px;font-weight:800;letter-spacing:.12em;color:var(--accent)}h1{font-size:clamp(38px,5.5vw,66px);letter-spacing:-.05em;line-height:1.13;max-width:850px;margin:15px 0 24px}
.lead{font-size:clamp(18px,2.2vw,23px);max-width:780px;color:var(--muted)}.actions{display:flex;gap:12px;flex-wrap:wrap;margin-top:26px}.action{display:inline-block;padding:12px 20px;border:1px solid #667f99;border-radius:9px;text-decoration:none;color:var(--text);font-weight:650;background:#1c2634}.primary{background:#145bab;border-color:#79b7ff}
.sections{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr));gap:18px}section{background:var(--panel);border:1px solid var(--border);border-radius:14px;padding:26px;overflow-wrap:anywhere}section h2{font-size:22px;line-height:1.3;margin:0 0 16px}section p,section li{color:var(--muted)}.links{margin-top:20px}footer{border-top:1px solid var(--border);border-bottom:0;font-size:14px;color:var(--muted)}
header nav a{color:var(--muted);text-decoration:none;padding:6px 2px}header nav a:hover,header nav a:focus-visible{color:var(--text);text-decoration:underline}
.action{padding:14px 24px;font-size:17px}.action:hover{filter:brightness(1.12)}
.skip{position:absolute;left:16px;top:-100px;background:var(--panel);padding:12px;z-index:10}.skip:focus{top:8px}
@media(prefers-reduced-motion:reduce){*{scroll-behavior:auto!important}}
`;
