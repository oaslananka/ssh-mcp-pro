import {
  PRIVACY_MARKDOWN,
  TERMS_MARKDOWN,
  SUPPORT_MARKDOWN,
} from "./web-dashboard-public-legal-source.js";
import type { PublicPage, PublicSection } from "./web-dashboard-public-types.js";

const documents = [
  {
    path: "/privacy",
    sourceMarkdown: PRIVACY_MARKDOWN,
    description: "Privacy and data handling for the hosted SSH MCP Pro service.",
    modified: "2026-12-26",
  },
  {
    path: "/terms",
    sourceMarkdown: TERMS_MARKDOWN,
    description: "Terms for authorized use of SSH MCP Pro and its hosted control plane.",
    modified: "2026-12-26",
  },
  {
    path: "/support",
    sourceMarkdown: SUPPORT_MARKDOWN,
    description:
      "Help connecting devices and AI clients, troubleshooting and private security reporting.",
    modified: "2026-12-26",
  },
] as const;

// Compile-time snapshots of the authoritative shipped documents; no runtime filesystem access.
let cached: readonly PublicPage[] | undefined;
export function publicLegalPages(): readonly PublicPage[] {
  cached ??= documents.map((doc) => {
    const { sourceMarkdown } = doc;
    const lines = sourceMarkdown.trim().split(/\r?\n/u);
    const title = lines.shift()?.replace(/^# /u, "") ?? "";
    const intro: string[] = [];
    const sections: PublicSection[] = [];
    let paragraphs = intro;
    for (const line of lines) {
      if (line.startsWith("## ")) {
        paragraphs = [];
        sections.push({ title: line.slice(3), paragraphs });
      } else if (line.trim()) {
        paragraphs.push(line);
      }
    }
    return {
      path: doc.path,
      title,
      description: doc.description,
      modified: doc.modified,
      intro,
      sections,
      sourceMarkdown,
    };
  });
  return cached;
}
