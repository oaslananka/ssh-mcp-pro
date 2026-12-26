import { CHROME_STORE_LISTING_URL, FIREFOX_STORE_LISTING_URL } from "./browser-store-listings.js";
import type { RemoteConfig } from "./types.js";
import { BROWSER_STEPS } from "./web-dashboard-browser-steps.js";
import { LANDING_STEPS } from "./web-dashboard-landing.js";
import { publicLegalPages } from "./web-dashboard-public-legal.js";

import type { PublicPage } from "./web-dashboard-public-types.js";
export type { PublicPage, PublicSection, PublicLink } from "./web-dashboard-public-types.js";

// Content revision, not the request timestamp.
export const PUBLIC_CONTENT_MODIFIED = "2026-12-16";
export const PUBLIC_DESCRIPTION =
  "Connect your own computers to compatible AI assistants through policy-controlled SSH MCP access.";

export function publicUrl(config: Pick<RemoteConfig, "publicBaseUrl">, path: string): string {
  return new URL(path, new URL(config.publicBaseUrl).origin).href;
}

export function publicPages(
  config: Pick<RemoteConfig, "publicBaseUrl" | "mcpResourceUrl">,
): readonly PublicPage[] {
  const endpoint = new URL(config.mcpResourceUrl);
  endpoint.username = "";
  endpoint.password = "";
  endpoint.hash = "";
  endpoint.search = "";
  return [
    {
      path: "/",
      title: "SSH MCP Pro — Connect your devices to AI",
      description: PUBLIC_DESCRIPTION,
      modified: "2026-12-26",
      illustratedSections: 1,
      sections: [
        {
          title: "Quick start: three steps to connected",
          paragraphs: LANDING_STEPS.map((step) => step.text),
          links: [{ label: "Open workspace", href: "/dashboard" }],
        },
        {
          title: "How does it work?",
          paragraphs: [
            "You run a small agent on your computer, or add an extension to your browser. Your AI app connects to this service, and the service passes its requests only to the devices you shared. You do not open any ports.",
          ],
          links: [
            { label: "Technical documentation", href: "https://oaslananka.github.io/ssh-mcp-pro/" },
          ],
        },
        {
          title: "What can the AI do on my computer?",
          paragraphs: [
            "Only what you allow. A new computer starts as read only: status, logs and files. Changing files, restarting services, running commands and using the desktop are separate choices, and the agent on your computer checks every request again.",
          ],
        },
        {
          title: "Can it use my browser?",
          paragraphs: [
            "Yes. Add the extension, connect the browser and choose the sites. Your AI works in its own tabs, and you can pause it at any time. You do not need to connect a computer for this.",
          ],
          links: [{ label: "Connect your browser", href: "/browser-setup" }],
        },
        {
          title: "Which AI apps work?",
          paragraphs: [
            "ChatGPT, Claude, Gemini and other apps that support the Model Context Protocol (MCP). What you can add depends on your app, plan and region.",
            "The address is " +
              endpoint.href +
              ". Your app then asks you to sign in and choose what it may use.",
          ],
        },
        {
          title: "Who can see my devices?",
          paragraphs: [
            "Only your account. Your workspace shows what each AI app did, and you can disconnect an app or a device whenever you want. To sign in with both Google and GitHub, connect the second one under Account.",
            "Connect only systems you own or have permission to manage.",
          ],
          links: [
            { label: "Privacy", href: "/privacy" },
            { label: "Terms", href: "/terms" },
          ],
        },
        {
          title: "I am building an MCP client. Where do I start?",
          paragraphs: [
            "Use the MCP protocol, not separate REST calls. Read the OAuth metadata, authenticate, then request tools/list. The available tools depend on the granted permissions.",
          ],
          links: [
            { label: "OpenAPI transport reference", href: "/openapi.json" },
            { label: "OAuth resource metadata", href: "/.well-known/oauth-protected-resource" },
            { label: "Glossary", href: "/glossary" },
            { label: "Source code", href: "https://github.com/oaslananka/ssh-mcp-pro" },
          ],
        },
      ],
    },
    {
      path: "/browser-setup",
      title: "Set up browser sharing — SSH MCP Pro",
      heading: "Connect your browser",
      description:
        "Three quick steps. Then your AI can open pages and work on the sites you allow.",
      modified: "2026-12-26",
      illustratedSections: BROWSER_STEPS.length,
      sections: [
        ...BROWSER_STEPS.map((step, index) => ({
          title: step.title,
          paragraphs: [step.text],
          links:
            index === 0
              ? [
                  { label: "Install for Chrome or Edge", href: CHROME_STORE_LISTING_URL },
                  { label: "Install for Firefox", href: FIREFOX_STORE_LISTING_URL },
                ]
              : [],
        })),
        {
          title: "What can my AI do in my browser?",
          paragraphs: [
            "With full access, which is selected when you connect, it can use every open tab and HTTPS site with your signed-in accounts, including cookies and history. Clear that box and it opens its own tabs only, on sites you approve one by one.",
            "Page text, addresses and actions pass through this service to the AI apps you authorized. To keep accounts apart, connect a separate browser profile.",
          ],
          links: [
            { label: "Privacy", href: "/privacy" },
            { label: "Source code", href: "https://github.com/oaslananka/ssh-mcp-pro" },
          ],
        },
        {
          title: "Why does the extension ask me about a site?",
          paragraphs: [
            "Your AI wants to open a site you have not allowed yet. Check the app name and the site, then choose. Always allow remembers the site for every AI app connected to this browser.",
            "A request waits up to 45 seconds. If it expires, ask your AI again.",
          ],
        },
        {
          title: "How do I pause or remove it?",
          paragraphs: [
            "Open the extension to pause or disconnect. You can also remove the browser under Devices in your workspace.",
          ],
          links: [{ label: "Open workspace", href: "/dashboard" }],
        },
        {
          title: "Which AI app can use this browser?",
          paragraphs: [
            "The one you pick while connecting. Change it at any time under AI apps in your workspace. An app that may use all your devices can use a new browser too.",
            "To add ChatGPT, Claude or another AI app, use the address " +
              endpoint.href +
              " and sign in.",
          ],
        },
        {
          title: "I only see Start sharing",
          paragraphs: [
            "This mode shares one open tab through the agent on your computer. Turn on browser access for that computer, open the tab, click the extension and press Start sharing. Choose Read only if the AI should just look.",
            "Sharing ends when you stop it, close the tab or leave the site.",
          ],
          links: [{ label: "Support", href: "/support" }],
        },
      ],
    },
    {
      path: "/glossary",
      title: "SSH MCP Pro glossary",
      description:
        "Understand the terms used when connecting devices, AI clients and browser tabs.",
      sections: [
        {
          title: "Connections and identities",
          paragraphs: [
            "Model Context Protocol (MCP): a protocol that lets compatible AI applications discover and invoke authorized tools and resources.",
            "Device agent: the software installed on your computer that connects to the gateway and applies local policy.",
            "AI connection: an authorized client grant scoped to an account and its allowed devices. A provider name alone does not prove that two connections belong to the same external account.",
          ],
        },
        {
          title: "Authorization and policy",
          paragraphs: [
            "OAuth: the authorization flow used to grant a compatible client access without sharing your account password.",
            "Access scope: a set of capabilities allowed by a grant. Effective device policy can further restrict an operation.",
            "Host-key verification: checking the remote SSH server identity before trusting the connection.",
          ],
        },
        {
          title: "Browser sharing and audit",
          paragraphs: [
            "Shared tab: a browser tab explicitly enabled for AI access on the local computer, bound to the tab and origin.",
            "Read only: a sharing option that limits operations to inspection.",
            "Audit log: records of requested operations and their results or security decisions. Review them in your own authenticated workspace.",
          ],
          links: [
            { label: "Browser sharing guide", href: "/browser-setup" },
            { label: "Home", href: "/" },
          ],
        },
      ],
    },
    ...publicLegalPages(),
  ];
}

export function markdownPath(path: string): string {
  return path === "/" ? "/index.md" : path + ".md";
}

export function sitemapAsMarkdown(
  pages: readonly PublicPage[],
  config: Pick<RemoteConfig, "publicBaseUrl">,
): string {
  return [
    "## Sitemap",
    "",
    "See the [complete documentation sitemap](" + publicUrl(config, "/sitemap.md") + ").",
    "",
    ...pages.map(
      (page) => "- [" + page.title + "](" + publicUrl(config, markdownPath(page.path)) + ")",
    ),
    "",
  ].join("\n");
}

export function renderPageMarkdown(
  page: PublicPage,
  pages: readonly PublicPage[],
  config: Pick<RemoteConfig, "publicBaseUrl">,
): string {
  const metadata = [
    "---",
    "title: " + JSON.stringify(page.title),
    "description: " + JSON.stringify(page.description),
    "url: " + JSON.stringify(publicUrl(config, page.path)),
    "dateModified: " + (page.modified ?? PUBLIC_CONTENT_MODIFIED),
    "last_updated: " + (page.modified ?? PUBLIC_CONTENT_MODIFIED),
    "---",
    "",
  ];
  if (page.sourceMarkdown) {
    return [...metadata, page.sourceMarkdown.trimEnd(), "", sitemapAsMarkdown(pages, config)].join(
      "\n",
    );
  }
  const sections = page.sections.flatMap((section) => [
    "## " + section.title,
    "",
    ...section.paragraphs.flatMap((paragraph) => [paragraph, ""]),
    ...(section.links ?? []).map(
      (link) => "- [" + link.label + "](" + publicUrl(config, link.href) + ")",
    ),
    "",
  ]);
  return [
    ...metadata,
    "# " + page.title,
    "",
    page.description,
    "",
    ...sections,
    sitemapAsMarkdown(pages, config),
  ].join("\n");
}
