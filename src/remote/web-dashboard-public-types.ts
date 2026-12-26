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
  /** Page headline when it should differ from the indexable title. */
  heading?: string;
  description: string;
  /** Leading sections that the page already shows as artwork; the rest become questions. */
  illustratedSections?: number;
  sections: readonly PublicSection[];
  modified?: string;
  intro?: readonly string[];
  sourceMarkdown?: string;
}
