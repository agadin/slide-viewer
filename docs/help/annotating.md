---
title: Pins and shapes
blurb: Place named pins, draw shapes, edit them, and hand in exam answers.
order: 3
---

# Pins and shapes

Annotations are pins and shapes you place on a slide, each with a title you choose. They're saved automatically in an `.ndpa` file next to the slide, the same file NDP.view2 writes. Use them for exam answers and for your own study notes.

## The right-click menu

**Right-click** anywhere on the slide to place an annotation there:

- **Add pin here ▸** and **Add flag here ▸**: pick a colour and the pin (or flag) drops exactly where you right-clicked. Type its title and press **↵**.
- **Measure (ruler)**, **Draw freehand outline**, **Draw circle**, **Draw rectangle**: draw one shape, then you're back to panning. **Esc** cancels.
- **Zoom ▸**: fit the slide, zoom in or out, or jump to a magnification (1.25× … 40×).
- **Rotate ▸**, **Undo**, **Redo**, **Save view as PNG…** and **Save area as PNG…** (see [Snapshot](viewing.md#snapshot))
- **Keyboard shortcuts**: every key on one sheet (or press **?**).

Right-click a pin or shape for its own menu: **Rename**, **Style ▸** (pin or flag), **Colour ▸** and **Delete**.

Pins and flags are the two pin icons NDP.view2 uses, and both open there unchanged. Their needle (or pole) narrows to a sharp point, and an edge runs round the whole icon, so you can see exactly where it points on any stain. In **Preferences ▸ Pins & shapes**, **Pin edge** makes the edge thinner or thicker (or turns it off), and **Edge colour** sets it to white, black or **Adaptive** (the default): black where the slide is pale, white where it's dark, chosen for each pin.

**Pin look** and **Flag look** (same place) change how pins and flags are drawn: push-pin, flag, teardrop, bullseye, cross-hair or arrow. Bullseye and cross-hair are centred on the point; the others point at it. This only changes how they look in Slide Viewer: the `.ndpa` file still holds an ordinary pin or flag, so NDP.view2 and your instructor's grading see no difference.

## The tools

The keys below pick a tool directly. For buttons, turn on the tool bar in **Preferences ▸ Viewing ▸ tool bar**; it then sits at the bottom of the slide.

A tool stays on until you stop it, so you can place several pins in a row. While one is on, a card at the top of the slide names it and says what a click does. **To stop, press V** (the Pan tool), **Esc**, or the tool's own key again, or click **Stop** on the card. Press **?** for a sheet of every keyboard shortcut.

| Tool | Key | How to use it |
| --- | --- | --- |
| **Pan** | V | Drag to move around. Click a pin or shape to select it. **V** also stops any of the other tools. |
| **Pin** | P | Click to place a pin, type its title, and press **↵**. Dragging still pans. |
| **Ruler** | R | Drag from one end to the other. The length shows as you drag. Let go to keep it, or press **Esc** to cancel. See [Measuring](measuring.md#the-ruler). |
| **Freehand** | F | Drag to draw around a structure; let go to close the outline. Or click point by point, then double-click (or press **↵**, or click the first point) to close it. **⌫** removes the last point. |
| **Circle** | C | Drag from the centre outwards. |
| **Rectangle** | B | Drag from one corner to the opposite corner. |

The scroll wheel zooms with every tool. **Esc** cancels a shape you're drawing; press it again to go back to **Pan**, and once more to clear the selection.

No mouse? Press **X** for the keyboard cursor, then **P** places a pin and **Space** sets the points of a ruler or shape. See [Keyboard only](accessibility.md#keyboard-only).

## Place a pin

1. Press **P** (or click the pin tool).
2. Click exactly on the structure. The pin's point is its tip.
3. Type a title and press **↵**. The title can be anything: *Q3*, *eccrine sweat gland*, *ask about this*.

Titles show next to the pins on the slide; turn them off in **Preferences ▸ Pins & shapes** if they get in the way.

## Edit, rename and delete

- **Select**: click a pin or shape with the Pan tool, or click its row in the **Annotations** tab of the right panel. Clicking a row also moves the view to it. **⇧-click** selects several.
- **Rename**: double-click the pin, or its row in the list, or select it and press **↵**. Type the new title and press **↵** (**Esc** keeps the old one).
- **Move**: drag a pin, or the outline of a shape. Once a shape is selected you can also drag it from the inside.
- **Reshape**: select it, then drag the white squares: the ends of a ruler, the corners of a rectangle, the points of an outline, or the square on a circle's edge for its size. An outline drawn by dragging has too many points to show as squares, so it has none: move it, or draw it again.
- **Colour**: right-click it, or click the colour dot in the list. New pins use the colour in **Preferences ▸ Pins & shapes**, green by default. NDP.view2 has a fixed set of pin colours, so a pin's colour is matched to the nearest one of those.
- **Delete**: select it and press **Delete** (or **⌫**), or right-click it and choose **Delete**.
- **Undo** with **⌘Z** and **redo** with **⇧⌘Z** (Ctrl+Z and Ctrl+Y on Windows). Undo works for placing, moving, reshaping, renaming and deleting.

### The annotation list

The **Annotations** tab in the right-hand panel lists everything on the slide, with each ruler's length.

- Click a row to select it and go to it on the slide.
- The eye hides it from view. That isn't saved, and NDP.view2 still shows it.
- The selected row has a **Notes** box, saved with the annotation. NDP.view2 shows these as the annotation's details.
- If two annotations have the same title, a warning appears. That's fine for notes, but for an exam each question should have one pin.

## Slide descriptions

A slide can have a description: notes about the whole slide, what it shows and what to look for. When it has one, a **Description** tab appears in the right-hand panel and the slide opens on it. Words in **bold colour** are links to the slide's pins and shapes. Click one and the slide goes to it and selects it. You can change the link colour in **Preferences ▸ Pins & shapes**.

A pin or shape can also be **link-only**: it stays hidden until someone clicks a link to it, so a description can ask "Where is the macula densa?" and show the answer on request. **Esc** hides it again.

To write one:

1. In the **Annotations** tab choose **Add description** (or, if the slide already has one, **Edit** in the **Description** tab). While you edit, link-only pins and shapes are shown so you can work on them.
2. Type the text. You can use **bold** (`**bold**`), *italic* (`*italic*`), lists (`- item`) and headings (`# Heading`).
3. To make a link, select some words and choose **Link…**. Then click a pin or shape on the slide, or pick it from the list. Tick **Hide it until the link is clicked** to make it link-only. In the text, a link is the words in square brackets followed by the annotation's number, such as `[the glomerulus]` then `(#ann:3)`.
4. Choose **Done**. The description saves with the annotations, like everything else.

You can also make any annotation link-only: select it in the **Annotations** tab and tick **Hide until a description link shows it**. Link-only annotations are left out of the list. The **link-only** button at the top of the list shows them.

> The description and the link-only setting are saved in the slide's `.ndpa` file, so they travel with it. NDP.view2 doesn't show them, and it shows link-only pins as ordinary pins. Delete these annotations before you hand in an `.ndpa` for an exam: the grader counts every pin in the file.

## Exam answers

For a practical exam, your instructor asks you to put pins on particular structures and hand in your annotation files. Slide Viewer writes the same files as NDP.view2, and they're graded the same way.

1. **Name each pin the way your instructor asks.** Usually that's the question number: `1`, `Q1` or `Question 1`. Use exactly what the exam says. One pin per question unless you're told otherwise.
2. **Put the tip on the structure.** It's the tip that counts, not the head of the pin.
3. **Check the list.** The Annotations tab lists every pin on the slide with its title. If two pins on one slide have the same title, the list warns you: that's allowed, but usually a mistake in an exam.
4. **Hand in the `.ndpa` file** for each slide you answered on. It's next to the slide and named after it: answers on `VMS104.ndpi` are in `VMS104.ndpi.ndpa`. Upload that file as your instructor asks. Don't rename it: the name tells the grader which slide it's for.

If you can't find the file (for example because the slides folder is read-only and the app saved it elsewhere), use **File ▸ Export Annotations (.ndpa)…** (**⌘E**) and save a copy wherever you like. See [Where annotations are saved](#where-annotations-are-saved).

## Where annotations are saved

There's no Save button. A second after each change, the annotations for the slide are written to `<slide file name>.ndpa` in the same folder as the slide, for example `VMS104.ndpi.ndpa`. Switching slides or closing the app saves straight away. The panel shows **Saving…** and then **Saved**.

- Each save keeps the previous version next to it as `VMS104.ndpi.ndpa.bak`, in case you need to go back.
- If the slide's folder can't be written to (a read-only course drive, for example), the file goes to the app's own data folder instead and the panel says so. Use **Export Annotations (.ndpa)…** to get a copy.
- If only the annotation file can't be replaced (another program has it open, for example), the work also goes to the app's data folder. See [Two copies of your annotations](#two-copies-of-your-annotations).
- If an `.ndpa` file can't be read, the panel says so, and the app won't overwrite it.
- An `.ndpa` file you were given (by your instructor, or saved from NDP.view2) opens with the slide automatically when it has the matching name. Everything in it is shown, and anything Slide Viewer doesn't understand is kept unchanged when it saves.

### Two copies of your annotations

When Slide Viewer can't replace the file next to the slide, it saves your work in its own data folder. The next time you open that slide, there can be two different sets of annotations, and the app asks which one to use. It shows how many annotations each has and when it was saved.

- **Use the app's copy** shows the work saved in the app and saves it next to the slide again.
- **Use the slide's file** shows the file in the slide's folder.

The set you don't choose isn't deleted. It is kept in the app's data folder, with "set aside" in its name.

### In the web version

The web version of Slide Viewer shows the course's slide library in your browser. There are no files next to the slides there, so annotations are saved in the browser instead, still automatically and per slide: they're there when you come back in the same browser, but not on another computer or after you clear the browser's site data.

- **Download .ndpa** (at the bottom of the Annotations tab) saves the slide's annotations and description as an `.ndpa` file, named after the slide (`VMS104.ndpi.ndpa`). It opens in NDP.view2 and in the desktop app.
- **Import .ndpa…** loads an `.ndpa` file from your computer onto the open slide, replacing the annotations and description it has. It asks first if there is something to replace.
- **Download all** (at the bottom of the slide list, or **Download All Annotations (.zip)** in the menu under the library's name at the top of it) saves the annotations of every slide in one `.zip` file, with one `.ndpa` file per slide (`VMS104.ndpi.ndpa`, …). Unzip it to open them in NDP.view2 or the desktop app, or to import them here again. If the browser can’t save the latest change to the open slide, the .zip still downloads the stored annotations but says the edit isn’t included; use **Download .ndpa** to get the slide’s latest edit out.
- Snapshots download as PNG files. Only the slides in the library can be opened, each with one focal plane.

#### Kept for 7 days

Annotations saved in the browser aren't tied to your name, and they're kept only while you keep using the web version: they are removed after **7 days without a visit**. Each time you open the web version, and while you work in it, the 7 days start again.

When you come back after more than 7 days, a message says when your last visit was and that the annotations from it will be removed. Choose **Download all first** to get the `.zip` described above before they go, or **Remove**. Either way they're removed from the browser, and you start with no annotations. If the browser can't save your latest change to the open slide, **Download all first** removes nothing: the message says so, and you can try again or choose **Remove**. To keep your work longer, download it now and then.

#### When the browser doesn't save

Some browsers refuse to store anything for a website, for example in some private windows or when site data is blocked in the settings. Slide Viewer then says so when it starts and in the Annotations tab: you can annotate as usual, but **everything is gone when you close or reload the page**. Use **Download .ndpa** or **Download all** before you leave, or open the web version in a normal window with site data allowed. If you leave with annotations on a slide, the browser asks first.

## Working with NDP.view2

Files go both ways. NDP.view2 opens annotations made here, and Slide Viewer opens annotations made in NDP.view2: pins, rulers, freehand outlines, circles and rectangles. Open freehand lines and arrows from NDP.view2 are shown too; arrows can be renamed, recoloured and deleted but not moved. Positions are stored in nanometres from the centre of the glass slide, as NDP.view2 does, so a pin lands on the same cell in both programs.
