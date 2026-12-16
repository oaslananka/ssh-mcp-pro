import { readFileSync } from "node:fs";
import type { PublicPage, PublicSection } from "./web-dashboard-public-content.js";

const documents = [
  {
    path: "/privacy",
    file: "privacy-policy.md",
    description: "Privacy and data handling for the hosted SSH MCP Pro service.",
    modified: "2026-12-16",
  },
  {
    path: "/terms",
    file: "terms-of-service.md",
    description: "Terms for authorized use of SSH MCP Pro and its hosted control plane.",
    modified: "2026-11-17",
  },
  {
    path: "/support",
    file: "support.md",
    description:
      "Help connecting devices and AI clients, troubleshooting and private security reporting.",
    modified: "2026-11-17",
  },
] as const;

// Only immutable, shipped documents are read; paths never come from a request.
let cached: readonly PublicPage[] | undefined;
export function publicLegalPages(): readonly PublicPage[] {
  cached ??= documents.map((doc) => {
    const sourceMarkdown = readFileSync(
      new URL("../../docs/security/" + doc.file, import.meta.url),
      "utf8",
    );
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
