import { CHROME_STORE_LISTING_URL, FIREFOX_STORE_LISTING_URL } from "./browser-store-listings.js";
import type { RemoteConfig } from "./types.js";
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
      sections: [
        {
          title: "How SSH MCP Pro works",
          paragraphs: [
            "Connect a workstation, laptop or server you own to a compatible ChatGPT, Claude, Gemini or other Model Context Protocol client. The hosted gateway connects the authorized AI client to your enrolled device agent. Support depends on the client, its account and its supported MCP transport.",
            "The device agent enforces local policy. SSH host-key checks, non-root defaults and audit records help constrain remote operations. Your AI connection is not unrestricted access to every device or file.",
          ],
          links: [
            { label: "Technical documentation", href: "https://oaslananka.github.io/ssh-mcp-pro/" },
          ],
        },
        {
          title: "Quick start: three steps to connected",
          paragraphs: [
            "1. Authenticate your workspace. Use a configured Google or GitHub sign-in provider. Use the same account to find devices you previously enrolled. To use both providers with one account, connect the second one under Account.",
            "2. Enroll your computer. Open the workspace, add a device, follow the platform-specific agent installation guide and choose the permissions it should have. Windows, Linux and macOS are supported.",
            "3. Connect your AI assistant. In the workspace, open AI apps, choose Connect an AI app and follow the instructions for your compatible client. The MCP URL alone does not authenticate a client; complete its authorization flow and confirm the devices and access you intend to grant.",
          ],
          links: [{ label: "Open workspace", href: "/dashboard" }],
        },
        {
          title: "Browser sharing",
          paragraphs: [
            "In supported releases, Agent tabs connects a browser profile directly to your account. Choose which sites and AI apps may use new tabs. Full access also allows existing tabs. For single-tab sharing, use the local device agent. Each mode has separate pause and stop controls.",
          ],
          links: [{ label: "Browser sharing setup guide", href: "/browser-setup" }],
        },
        {
          title: "Security and access",
          paragraphs: [
            "Only connect systems you own or have permission to manage. The gateway requires authenticated MCP requests and applies the granted scope and device access policy. Check the effective permission before requesting changes. Review actions and disconnect AI apps from the workspace when access is no longer needed.",
            "Prefer to stay local? The open-source server also supports local stdio use. Start a local web dashboard with npx -y ssh-mcp-pro web; its sign-in needs a configured OAuth provider.",
          ],
          links: [
            { label: "Privacy policy", href: "/privacy" },
            { label: "Terms of service", href: "/terms" },
            { label: "Source code", href: "https://github.com/oaslananka/ssh-mcp-pro" },
          ],
        },
        {
          title: "MCP integration and documentation",
          paragraphs: [
            "The hosted MCP endpoint is " +
              endpoint.href +
              ". Compatible clients use the MCP protocol, not separate REST operations for each tool. Discover the OAuth protected-resource and authorization-server metadata before authenticating. Discover the tool inventory with the authenticated MCP tools/list request; available tools depend on granted permissions.",
            "Public documentation describes the integration, not anyone’s devices, account records, access tokens or private tool results.",
          ],
          links: [
            { label: "Glossary", href: "/glossary" },
            { label: "OpenAPI transport reference", href: "/openapi.json" },
            { label: "OAuth resource metadata", href: "/.well-known/oauth-protected-resource" },
            { label: "Help and support", href: "/support" },
          ],
        },
      ],
    },
    {
      path: "/browser-setup",
      title: "Set up browser sharing — SSH MCP Pro",
      description: "Choose how to connect your browser to an authorized AI assistant.",
      modified: "2026-12-25",
      sections: [
        {
          title: "Install the extension",
          paragraphs: ["Add SSH MCP Pro to your browser from its store listing."],
          links: [
            { label: "Install for Chrome or Edge", href: CHROME_STORE_LISTING_URL },
            { label: "Install for Firefox", href: FIREFOX_STORE_LISTING_URL },
          ],
        },
        {
          title: "Connect this browser",
          paragraphs: [
            "Installing the extension is only the first step. In versions with Agent tabs, choose Sign in and connect. Confirm the account and optional computer label. Select a connection or use Connected AI Apps later. Existing all-device grants include new profiles.",
            "Agent tabs can use your signed-in accounts. Approved page text, URLs and actions pass through the hosted service to authorized AI apps. Choose a dedicated profile to separate accounts. Allow sites in the extension and pause access there at any time.",
            "When a new site is requested, open Agent tabs and check the app name and site. Always allow remembers the site for all authorized connections on this profile. Only the pending new tab can continue, for up to 45 seconds. If it expires, request a new tab.",
            "If you only see Start sharing, your version supports the local workflow below.",
          ],
          links: [{ label: "Privacy and data use", href: "/privacy" }],
        },
        {
          title: "Optional local sharing",
          paragraphs: [
            "Sign in, add your computer and follow its agent installation instructions. The native browser host is installed on that computer as part of browser setup.",
          ],
          links: [{ label: "Open SSH MCP Pro dashboard", href: "/dashboard" }],
        },
        {
          title: "Connect your AI assistant",
          paragraphs: [
            "In a compatible ChatGPT, Claude, Gemini (where available) or other MCP client, add the SSH MCP Pro MCP server using " +
              endpoint.href +
              " and complete authorization.",
            "Open AI apps and choose Connect an AI app for platform-specific guidance. Connection options depend on your AI app and account.",
          ],
        },
        {
          title: "Share an existing tab through the computer agent",
          paragraphs: [
            "Enable browser access in the device policy. Updated agents do not require individual website entries; advanced restrictions remain optional. Open the tab, click the extension icon and select Start sharing. Use Pause, Resume or Stop sharing at any time. Read only is optional.",
            "The extension operates only on the tab you share within device policy and AI connection permissions. Closing the tab, leaving its origin or disconnecting ends sharing.",
          ],
          links: [
            {
              label: "Source code and technical documentation",
              href: "https://github.com/oaslananka/ssh-mcp-pro",
            },
            { label: "Privacy", href: "/privacy" },
            { label: "Support", href: "/support" },
          ],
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
