/**
 * Two different .ndpa files for one slide: next to the slide, and in the app's data folder (new work goes
 * there when the file next to the slide can't be replaced, e.g. because another program has it open). The
 * student chooses which one to use (components/CopiesDialog.tsx); lib/autosave.ts asks and acts on it.
 */
import { create } from "zustand";

export type CopyChoice = "slide" | "app";
export interface CopyInfo {
  count: number;
  hasDescription: boolean;
  modifiedMs: number | null;
}
export interface CopiesQuestion {
  slidePath: string;
  slide: CopyInfo;
  app: CopyInfo;
}

export const useCopies = create<{ pending: CopiesQuestion | null }>(() => ({ pending: null }));
let answer: ((c: CopyChoice | null) => void) | null = null;

/** ask the student; null when the question was dropped (another slide was opened) */
export function askWhichCopy(q: CopiesQuestion): Promise<CopyChoice | null> {
  answerCopies(null);
  return new Promise((resolve) => {
    answer = resolve;
    useCopies.setState({ pending: q });
  });
}

/** the dialog's buttons; null drops the question */
export function answerCopies(c: CopyChoice | null) {
  const f = answer;
  answer = null;
  if (useCopies.getState().pending) useCopies.setState({ pending: null });
  f?.(c);
}

/** the copy saved last (the app's when the times are unknown: it only exists because a save went there) */
export const newerCopy = (q: CopiesQuestion): CopyChoice => ((q.slide.modifiedMs ?? 0) > (q.app.modifiedMs ?? 0) ? "slide" : "app");
