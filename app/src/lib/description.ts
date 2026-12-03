/** Slide description helpers (pure): the links DescriptionPanel writes and follows. */
import { annLink, parseAnnLink } from "./ndpa";
import { kindLabel } from "./annotations";
import type { Annotation } from "./types";

/** "[words](#ann:3)": the link text can't hold brackets, and an empty selection uses the annotation's title */
export function linkMarkdown(words: string, a: Pick<Annotation, "title" | "kind" | "pinStyle" | "ndpaId">): string | null {
  if (a.ndpaId === null) return null;
  const text = (words.trim() || a.title.trim() || kindLabel(a)).replace(/[[\]]/g, "").replace(/\s+/g, " ").trim();
  return `[${text}](${annLink(a.ndpaId)})`;
}

/** the annotation a description link points at (null: not an annotation link, or it was deleted) */
export const linkTarget = (href: string, items: readonly Annotation[]) => {
  const n = parseAnnLink(href);
  return n === null ? null : (items.find((a) => a.ndpaId === n) ?? null);
};
