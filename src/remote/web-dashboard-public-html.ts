import { escape as escapeAsHtml } from "html-escaper";
import encodeScriptJsonAsHtml from "jsesc";
import {
  BROWSER_STEPS_STYLES,
  renderBrowserSteps as browserStepsAsHtml,
  type BrowserFamily,
} from "./web-dashboard-browser-steps.js";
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
  const plain = text
    .replaceAll("**", "")
    .replaceAll("*", "")
    .replaceAll("`", "")
    // The documents keep a space between a bare URL and the period after it.
    .replace(/(https:\/\/\S+) (?=[.,;])/gu, "$1");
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
    const label = match.at(1) ?? href.replace(/^https:\/\//u, "").replace(/\/$/u, "");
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

/** A glossary line, "Term: meaning", with the term in bold. */
function termAsHtml(paragraph: string): string {
  const splitAt = paragraph.indexOf(": ");
  if (splitAt < 1) return publicInlineAsHtml(paragraph);
  return (
    "<strong>" +
    escapeAsHtml(paragraph.slice(0, splitAt)) +
    "</strong>: " +
    publicInlineAsHtml(paragraph.slice(splitAt + 2))
  );
}

function paragraphsAsHtml(paragraphs: readonly string[], boldTerms = false): string {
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
      resultAsHtml +=
        "<p>" + (boldTerms ? termAsHtml(paragraph) : publicInlineAsHtml(paragraph)) + "</p>";
    }
  }
  return resultAsHtml + (listOpen ? "</ul>" : "");
}

function sectionBodyAsHtml(section: PublicSection, boldTerms = false): string {
  let linksAsHtml = "";
  for (const link of section.links ?? []) {
    if (linksAsHtml) linksAsHtml += " · ";
    linksAsHtml += '<a href="' + escapeAsHtml(link.href) + '">' + escapeAsHtml(link.label) + "</a>";
  }
  return (
    paragraphsAsHtml(section.paragraphs, boldTerms) +
    (linksAsHtml ? '<p class="links">' + linksAsHtml + "</p>" : "")
  );
}

function questionsAsHtml(sections: readonly PublicSection[]): string {
  let resultAsHtml = "";
  for (const section of sections) {
    resultAsHtml +=
      "<details><summary><h3>" +
      escapeAsHtml(section.title) +
      "</h3></summary><div>" +
      sectionBodyAsHtml(section) +
      "</div></details>";
  }
  return '<div class="faq">' + resultAsHtml + "</div>";
}

function anchorId(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "");
}

/** One readable column with its contents beside it. */
function articleAsHtml(page: PublicPage): string {
  const boldTerms = page.path === "/glossary";
  let contentsAsHtml = "";
  let sectionsAsHtml = "";
  for (const section of page.sections) {
    const idAsHtml = escapeAsHtml(anchorId(section.title));
    const titleAsHtml = escapeAsHtml(section.title);
    contentsAsHtml += '<a href="#' + idAsHtml + '">' + titleAsHtml + "</a>";
    sectionsAsHtml +=
      '<section id="' +
      idAsHtml +
      '"><h2>' +
      titleAsHtml +
      "</h2>" +
      sectionBodyAsHtml(section, boldTerms) +
      "</section>";
  }
  return (
    '<div class="article"><nav class="contents" aria-label="On this page">' +
    contentsAsHtml +
    "</nav><div>" +
    paragraphsAsHtml(page.intro ?? []) +
    sectionsAsHtml +
    "</div></div>"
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

interface PageShell {
  page: PublicPage;
  config: PublicConfig;
  stylesheet: string;
  mainAsHtml: string;
}

function navLinkAsHtml(href: string, label: string, currentPath: string): string {
  const openAsHtml = '<a href="' + escapeAsHtml(href) + '"';
  const labelAsHtml = escapeAsHtml(label);
  if (href === currentPath) return openAsHtml + ' aria-current="page">' + labelAsHtml + "</a>";
  return openAsHtml + ">" + labelAsHtml + "</a>";
}

/** Same header, footer and discovery metadata on every public page. */
function shellAsHtml({ page, config, stylesheet, mainAsHtml }: PageShell): string {
  const canonical = publicUrl(config, page.path);
  const titleAsHtml = escapeAsHtml(page.title);
  const descriptionAsHtml = escapeAsHtml(page.description);
  const canonicalAsHtml = escapeAsHtml(canonical);
  const markdownAsHtml = escapeAsHtml(markdownPath(page.path));
  const fingerprintAsHtml = escapeAsHtml(DASHBOARD_BRAND_FINGERPRINT);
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
    '"><link rel="stylesheet" href="' +
    escapeAsHtml(stylesheet) +
    '">\n<script type="application/ld+json">' +
    serializeJsonLdAsHtml(page, canonical) +
    '</script></head>\n<body><a class="skip" href="#main">Skip to content</a>\n<header class="public-header"><a class="logo-area" href="/" aria-label="SSH MCP Pro home"><img class="brand-mark" src="/brand/ssh-mcp-pro-icon.png?v=' +
    fingerprintAsHtml +
    '" width="46" height="46" alt=""><span><span class="brand-title">SSH MCP Pro</span><span class="brand-sub">Your computers, connected to AI</span></span></a><nav class="public-nav" aria-label="Public navigation">' +
    navLinkAsHtml("/browser-setup", "Browser", page.path) +
    navLinkAsHtml("/support", "Support", page.path) +
    '<a class="btn btn-outline btn-sm" href="/dashboard">Open workspace</a></nav></header>\n<main id="main" class="container">' +
    mainAsHtml +
    '</main>\n<footer class="site-footer"><span>SSH MCP Pro · Open source</span><nav aria-label="Documentation and legal"><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="/support">Support</a><a href="/glossary">Glossary</a><a href="/openapi.json">API reference</a><a href="/sitemap.md">Sitemap</a><a href="' +
    markdownAsHtml +
    '">Markdown</a></nav></footer>\n</body></html>'
  );
}

export function renderPublicPageAsHtml(
  page: PublicPage,
  config: PublicConfig,
  browser: BrowserFamily = "other",
): string {
  if (page.path === "/") return renderHomeAsHtml(page, config);
  const headAsHtml =
    '<div class="page-head"><h1>' +
    escapeAsHtml(page.heading ?? page.title) +
    "</h1><p>" +
    escapeAsHtml(page.description) +
    "</p></div>";
  const bodyAsHtml = page.illustratedSections
    ? browserStepsAsHtml(browser) +
      '<h2 class="faq-heading">Questions</h2>' +
      questionsAsHtml(page.sections.slice(page.illustratedSections))
    : articleAsHtml(page);
  return shellAsHtml({
    page,
    config,
    stylesheet: "/public-site.css",
    mainAsHtml: headAsHtml + bodyAsHtml,
  });
}

/** Home page: the same landing the signed-out workspace shows, plus the indexable answers. */
function renderHomeAsHtml(page: PublicPage, config: PublicConfig): string {
  const google = Boolean(config.googleClientId && config.googleClientSecret);
  const github = Boolean(config.githubClientId && config.githubClientSecret);
  return shellAsHtml({
    page,
    config,
    stylesheet: "/public-home.css",
    mainAsHtml:
      '<div class="landing-shell">' +
      landingHeroAsHtml({ google: google || !github, github: github || !google }) +
      landingOnboardingAsHtml() +
      '<section class="onboarding-section" aria-labelledby="learn-heading"><div class="onboarding-section-head"><h2 id="learn-heading">Questions</h2></div>' +
      questionsAsHtml(page.sections.slice(page.illustratedSections)) +
      "</section>" +
      landingLocalAsHtml() +
      "</div>",
  });
}

const PUBLIC_SHELL_CSS = `
.skip{position:absolute;left:16px;top:-100px;background:#11141b;color:#f8fafc;padding:12px;z-index:10}.skip:focus{top:8px}
.public-header{display:flex;align-items:center;justify-content:space-between;gap:16px}
.onboarding-section .faq{margin-top:22px}
`;

const THEME_CSS = [DASHBOARD_STYLES, BRAND_STYLES, EXPERIENCE_STYLES].join("\n");

/** Stylesheet for the home page: the workspace theme plus the shared public header and footer. */
export const PUBLIC_HOME_CSS = THEME_CSS + PUBLIC_SHELL_CSS;

/** Stylesheet for guides and documents: a readable column instead of a grid of boxes. */
export const PUBLIC_SITE_CSS =
  THEME_CSS +
  PUBLIC_SHELL_CSS +
  BROWSER_STEPS_STYLES +
  `
.container{padding-bottom:72px}
.page-head{padding:clamp(40px,6vw,72px) 0 32px;max-width:760px}
.page-head h1{font-size:clamp(32px,4.4vw,48px);line-height:1.12;letter-spacing:-.045em;color:#fff}
.page-head p{margin-top:14px;color:#a3b1c6;font-size:clamp(16px,1.8vw,19px);line-height:1.6}
.faq-heading{margin:56px 0 14px;font-size:24px;letter-spacing:-.03em;color:#fff}
.article{display:grid;grid-template-columns:220px minmax(0,720px);gap:clamp(32px,5vw,72px);border-top:1px solid #1e2430;padding-top:36px}
.contents{position:sticky;top:24px;align-self:start;display:grid;gap:4px;font-size:14px}
.contents a{padding:6px 0;color:#a3b1c6;text-decoration:none;line-height:1.4}
.contents a:hover{color:#fff}
.article section{margin-top:36px;scroll-margin-top:24px}
.article section:first-child{margin-top:0}
.article h2{margin-bottom:12px;color:#fff;font-size:22px;letter-spacing:-.025em;line-height:1.3}
.article p,.article li{color:#c5d0e0;font-size:16px;line-height:1.75;overflow-wrap:anywhere}
.article p{margin:0 0 14px}
.article ul{margin:0 0 14px;padding-left:20px}
.article li{margin-bottom:8px}
.article strong{color:#f1f5f9;font-weight:600}
.article a:not(.contents a),.bs-stores a{color:#7ebbff;text-underline-offset:3px;padding:3px 0}
@media(max-width:860px){.article{grid-template-columns:minmax(0,1fr)}.contents{position:static;display:flex;flex-wrap:wrap;gap:8px}.contents a{padding:7px 12px;border:1px solid #232c3d;border-radius:999px;font-size:13px}}
`;
