import type { DocumentKind } from "./api";

export const KIND_ICON: Record<DocumentKind, string> = {
  document: "solar:document-text-linear",
  sheet: "solar:chart-2-linear",
  slides: "solar:presentation-graph-linear",
  pdf: "solar:document-linear",
  image: "solar:gallery-linear",
  text: "solar:notes-linear",
  other: "solar:file-linear",
};

export function formatDate(ms: number, language: string): string {
  return new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" }).format(ms);
}

/** The name without its extension: renaming never changes the extension. */
export function stem(name: string): string {
  return name.replace(/(?<=.)\.[^.]+$/, "");
}
