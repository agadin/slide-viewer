# Test gaps: checklist

From the mutation test run of 2026-12-22: small deliberate bugs were put into the code, and these are the
places where no test noticed. An item is ticked only when the full suite passes **and** putting the bug back
makes a test fail. Line numbers are from commit `bee395a`.

## Score

| Code | Before | After |
|---|---|---|
| `autosave.ts` | 24% | 75% |
| `retention.ts` | 32% | 68% |
| `ndpa.ts` | 66% | 94% |
| `coords.ts` | 82% | 100% |
| `sampler.ts` | 23% | 91% |
| `colourSample.ts` | 54% | 86% |
| Rust: `files.rs`, `scan.rs` | 76% | 96% |

Most of what is still missed in `autosave.ts` and `retention.ts` is the React wiring (see "Still open"). The
rest is message wording, or changes that make no difference to what the app does. The Rust misses are the 7
Windows-only ones.

## A. Saving, export and import (`app/src/lib/autosave.ts`)

Bugs:

- [x] A1. Web import loses the imported file's description, and autosave then writes the old one over it (174)
- [x] A2. Web export leaves out description edits (136)

Tests (`app/tests/autosave.test.ts`):

- [x] A3. An `.ndpa` that can't be read is never overwritten, and the student is told (63–65, 97)
- [x] A4. Every autosave asks for the `.bak` backup, including the app-data copy (106, 111)
- [x] A5. An edit or description change made during a save stays "dirty" and is written next time (122)
- [x] A6. A failed save next to the slide moves to app data, says so, and stays there (109–114)
- [x] A7. Switching slides while a file loads or saves never touches the other slide's state (68, 114, 121, 124)
- [x] A8. Desktop export: contents, cancel, failure message, and no `.bak` (131–148)
- [x] A9. Work done while the file was loading is kept and marked unsaved (78–80)
- [x] A10. Import: too large, declined, and unblocking a slide whose own file was unreadable (160–175)
- [x] A11. Autosave and both exports keep XML the app doesn't know (41)

## B. Annotation expiry (`app/src/lib/retention.ts`)

Tests (`app/tests/retention.test.ts`):

- [x] B1. Removing expired annotations clears the open slide, so autosave can't write them back (145–146)
- [x] B2. Download, then remove: a failed download removes nothing (117–141)
- [x] B3. A failed removal is reported and can be tried again (134–138)
- [x] B4. Visits are recorded at most once per interval, and never while the expiry question is open (106–109)

## C. The `.ndpa` file (`app/src/lib/ndpa.ts`, `coords.ts`)

Tests (`app/tests/ndpa-edits.test.ts`), from synthetic files so that they also run in CI:

- [x] C1. Moving a ruler stored as a point list, and one stored as x1/y1/x2/y2 (520–525, 464–466)
- [x] C2. Resizing a rectangle; opening and closing a freehand line (507, 528–530)
- [x] C3. Changing a pin's colour and style updates both icon names (490–500)
- [x] C4. New ids are unique and above every id in the file, also when ids are missing or repeated (663–666)
- [x] C5. Text around the root element, indentation and unknown XML survive an edit (194–200, 408–415)
- [x] C6. Unusual geometry is read or left alone, never dropped (316–390)
- [x] C7. The question-number helpers (71–97) and nm/px distances (`coords.ts` 23–24)

## D. Colour sampler (`app/src/lib/sampler.ts`, `colourSample.ts`)

Tests (`app/tests/colour-sampler.test.ts`):

- [x] D1. `readColour`: right pixels, high-density screens, slide edges, off the slide, unreadable canvas (68–100)
- [x] D2. The shown colour appears only when Adjust changes it (96–100)
- [x] D3. Every colour name and lightness word, on both sides of its threshold where that's practical (62–115)
- [x] D4. Comparison words: lighter, greyer, more colourful, a different shade, hues either side of 0° (129–140)
- [x] D5. A new slide, or switching the sampler off, clears the samples (52–62)
- [x] D6. The banned-words loop counts as a few checks, not 12,288, and still names any offender

## E. Rust (`app/src-tauri/src/files.rs`, `scan.rs`)

- [x] E1. `dir_writable` is false for a read-only folder, and the read-only test can't skip its own checks (`files.rs` 69)
- [x] E2. `write_atomic` makes no `.bak` when none is asked for (`files.rs` 37)
- [x] E3. `copy_sample` leaves an existing copy alone, tested without relying on file times (`files.rs` 146)
- [x] E4. Scan limits: depth, the size limit for counting annotations, `.vmu` tiles, the user Library folder (`scan.rs`)
- [x] E5. Thumbnails: made, cached and reused; the cache is trimmed oldest first (`scan.rs` 438–490)

## Left alone on purpose

- `os_hidden` in `scan.rs` (7 missed): Windows only, so a Mac can't test it.
- Wording of messages, unless the words matter to the student.

## Other bugs found and fixed on the way

- Expiry: "Download all first" could leave out the latest edit and then remove it, and a save still running
  could bring a removed file back (`retention.ts`).
- Going to another slide and quickly back could load the annotations twice, and autosave then wrote both.
- When two things asked for a save at once, one could carry on before the latest edit was on disk.
- Messages about one slide could appear on the next one.
- When there was nowhere to save, only a tooltip said so; the Annotations panel says it now.
- Import didn't ask before replacing a typed description.
- `.ndpa` files in unusual forms (not seen from NDP.view2): deleting one annotation could remove a nested one,
  a comment or DOCTYPE could make the saved file unreadable, moving a shape dropped unknown XML in its point
  list, text after an empty root was lost, two forms of one ruler could disagree, a nested point list was
  doubled, and a flag wasn't saved for a pin without icon names.
- Colour sampler: near the left and top edges it averaged the wrong pixels, and just outside them it still gave
  a colour.

## Still open

Needs a decision:

- [x] O1. **Work saved in app data can be hidden, then overwritten.** Fixed: when the slide's folder is writable and
  both files exist and differ, the student chooses; the other file is set aside in app data, and a copy that
  wasn't loaded is never written over (`copies.ts`, `autosave.ts`, `files::set_aside`). `annotation_for` in
  `scan.rs` has a test now.
- [x] O2. "Download all first" went on to remove everything when the browser refused to save the last edit. Decided:
  stop and warn. What is stored is downloaded, nothing is removed, and the dialog says why (`answerExpiry`).
- [x] O3. Colour names that misled. Decided: fix them all. Strong dark reds are "red" and only dull ones "brown", sienna
  is "brown"; in Simple, coral is "light orange" and `#D664AA` is "pink".
- [x] O4. The "shown as" colour was wrong while Sharpen was on. Decided: read the neighbouring pixels too, so it matches
  the whole picture filtered (`readColour`).

Not tested:

- [x] O5. The React wiring: `render.ts` runs hooks and components on a fake clock, and `react-wiring.test.ts` covers
  `useAnnotationFile`, `useAnnotationRetention`, `CopiesDialog` and `ExpiryDialog`. Mutation score of the two hooks:
  76% and 98%; the rest change nothing the app does. Not covered: the native menu event, and that `App.tsx`
  mounts them.
- [x] O6. The new Rust tests on Windows: CI ran them (#18), all pass.
- [x] O7. Mutation tests of the slide readers (`app/src-tauri/src/source/`) and the other TypeScript modules:
  - Shared readers (NDPI, SVS, OpenSlide, plain images, pyramids, caches), every mutant: 58% before, 94% now (#26).
  - Microscope formats (ND2, VSI, OIR, LIF, ZVI, BIF, CZI, SCN), **only a sample** (25 mutants a file, 200 of 4,272):
    101 of 195 before, 156 now. A fresh sample would score lower. VSI is the weakest (15 of 25) (#24).
  - TypeScript: 79% to 98% now, except annotation painting (56%: line widths and colours need picture
    comparison) (#25).
- [x] O8. `npm run test:logic` hung now and then. Very likely cause: `xmllint` was given its text through a pipe, and on
  macOS the end of that input sometimes never arrives (seen in 5 captured hangs; the first one wasn't captured). It
  reads a file now. `tests/run-logic.mjs` stops a run that gets stuck, names the test and fails (`TEST_LIMIT_S`).
- [x] O9. Mutation tests of `keys`, `browser`, `a11y`, `announce`, `focus` and `longpress`: 16% to 69% before, 85% to 96%
  now. `settings`: 15% before, 63% now (the rest is mostly the option lists in Preferences). Five bugs found and
  fixed. Not covered: focus on iPad and real touch input (#30).

Found by O7:

- [x] O10. CZI: 16-bit channels without display settings are stretched to their own range; 12-bit ones looked nearly
  black (#29).
- [x] O11. Web: when the browser refuses storage, the student is told, "Saved" isn't shown, and the browser asks before
  the page closes with annotations. Tried in Chromium only (#28).
- [x] O12. Palette (indexed-colour) TIFFs open (#29).
- [x] O13. TIFFs that opened as negatives before #26 get a new thumbnail and a new cached picture (#29).
- [x] O14. SCN: the planes of a fluorescence z-stack are kept apart. Tested on hand-built files only: no real sample.
  Brightfield ones go through OpenSlide on the desktop, which shows only the first plane (#29).
- [x] O15. OIR: pixel blocks go where the file says, so a missing one no longer shifts the rest, and a large image with
  almost none of the pixels it claims is refused (#29).
- [x] O16. CZI: the plane that opens is 0 µm, also with an even number of planes (#29).
- [x] O17. A large image that fails to open removes its unfinished cache files (#29).

Found by O9, from reading the code, not changed:

- [ ] O18. Needs a decision: on a slide tilted in 3D the annotation layer's keys are off, but Delete still removes the
  selected annotations (`keys.ts`). Undo brings them back.
- [ ] O19. Preferences: `mergeSettings` fills in defaults one level deep, so a setting added later inside
  `viewer.snapshot` or `filters.autoOnOpen` would be missing for existing users. Nothing is wrong today.
