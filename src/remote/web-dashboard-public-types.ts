export interface PublicLink {
  label: string;
  href: string;
}
export interface PublicSection {
  title: string;
  paragraphs: readonly string[];
  links?: readonly PublicLink[];
}
export interface PublicPage {
  path: string;
  title: string;
  description: string;
  sections: readonly PublicSection[];
  modified?: string;
  intro?: readonly string[];
  sourceMarkdown?: string;
}
