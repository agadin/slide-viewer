// Editing existing .ndpa annotations, from synthetic files so they run in CI (docs/test-gaps.md, section C).
// Whole files are compared as text, so a lost unknown element, a changed order and broken indentation all fail.
// Every expected text is written out here by hand; none of it comes from the app's own writer.
import { JSDOM } from "jsdom";
import { eq, near, ok, test } from "./harness";
import { anchorOf, emptyNdpa, loadNdpa, matchTitle, namedQuestion, nearestPinColor, newSource, nextNdpaId, normColor, parseNdpa, pinStyleOf, serializeNdpa, slideIdFromFilename } from "../src/lib/ndpa";
import { nmToPx, pxToNm } from "../src/lib/coords";
import type { Annotation, PtNm } from "../src/lib/types";

(globalThis as { XMLSerializer?: unknown }).XMLSerializer ??= new JSDOM("").window.XMLSerializer;

// ---------------------------------------------------------------- helpers

const DECL = '<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n';

/** `xml` with one passage replaced; the passage must be there exactly once, or the test itself is wrong */
function swap(xml: string, from: string, to: string): string {
  if (xml.split(from).length !== 2) throw new Error(`the passage isn't in the file exactly once: ${from}`);
  return xml.replace(from, () => to);
}
/** compare two texts; on failure show the first line that differs */
function same(got: string, want: string, m: string) {
  if (got === want) return ok(true, m);
  const g = got.split("\n"), w = want.split("\n");
  const i = g.findIndex((l, k) => l !== w[k]);
  const k = i < 0 ? g.length : i;
  ok(false, `${m} (line ${k + 1}: got ${JSON.stringify(g[k])}, want ${JSON.stringify(w[k])})`);
}
/** load, change the items, save */
function edit(xml: string, f: (items: Annotation[]) => Annotation[], description?: string): string {
  const { doc, items } = loadNdpa(xml);
  return serializeNdpa(doc, f(items), description);
}
/** change only the annotation with this title */
const change = (title: string, patch: Partial<Annotation>) => (items: Annotation[]) => {
  if (items.filter((a) => a.title === title).length !== 1) throw new Error(`no single annotation called ${title}`);
  return items.map((a) => (a.title === title ? { ...a, ...patch } : a));
};
const remove = (...titles: string[]) => (items: Annotation[]) => items.filter((a) => !titles.includes(a.title));
const find = (xml: string, title: string) => loadNdpa(xml).items.find((a) => a.title === title);
/** the place MSG reports for a title */
const msgAt = (xml: string, title: string) => parseNdpa(xml).filter((r) => r.title === title).map((r) => [r.xNm, r.yNm]);

const newPin = (o: Partial<Annotation> = {}): Annotation => ({ id: "new", ndpaId: null, kind: "pin", title: "Q5", details: "", color: "#00ff00", points: [{ x: 700, y: -800 }], ...o });
/** the ndpviewstate NDP.view2's layout gives newPin() */
const newPinXml = (id: number, indent = "\t", title = "Q5") =>
  [
    `<ndpviewstate id="${id}">`,
    `\t<title>${title}</title>`,
    "\t<details/>",
    "\t<coordformat>nanometers</coordformat>",
    "\t<lens>10.000000</lens>",
    "\t<x>700</x>",
    "\t<y>-800</y>",
    "\t<z>0</z>",
    "\t<showtitle>1</showtitle>",
    "\t<showhistogram>0</showhistogram>",
    "\t<showlineprofile>0</showlineprofile>",
    '\t<annotation type="pin" displayname="AnnotatePin" color="#00ff00">',
    "\t\t<x>700</x>",
    "\t\t<y>-800</y>",
    "\t\t<icon>pingreen</icon>",
    "\t\t<stricon>iconpingreen</stricon>",
    "\t</annotation>",
    "</ndpviewstate>",
  ]
    .map((l) => indent + l)
    .join("\n");

// ---------------------------------------------------------------- the file most tests edit

// NDP.view2's layout, with something this app doesn't know in every place it could be
const FILE = `${DECL}<annotations probe="1" xmlns:lab="urn:lab">
	<!-- before the first -->
	<ndpviewstate id="1">
		<title>pin</title>
		<details/>
		<coordformat>nanometers</coordformat>
		<lens>6.015852</lens>
		<x>4463083</x>
		<y>-343024</y>
		<z>0</z>
		<showtitle>1</showtitle>
		<showhistogram>0</showhistogram>
		<showlineprofile>0</showlineprofile>
		<annotation type="pin" displayname="AnnotatePin" color="#00ff00" lab:by="me">
			<x>4602860</x>
			<y>-257548</y>
			<icon>pingreen</icon>
			<stricon>iconpingreen</stricon>
			<lab:score max="5">4</lab:score>
		</annotation>
		<lab:reviewed/>
	</ndpviewstate>
	<ndpviewstate id="2">
		<title>line ruler</title>
		<details/>
		<annotation type="linear" displayname="AnnotateRuler" color="#00ff00">
			<measuretype>1</measuretype>
			<pointlist unit="nm">
				<!-- from -->
				<point n="0">
					<x>0</x>
					<y>0</y>
					<pressure>12</pressure>
				</point>
				<point n="1">
					<x>30000</x>
					<y>40000</y>
				</point>
			</pointlist>
			<after/>
		</annotation>
	</ndpviewstate>
	<ndpviewstate id="3">
		<title>ends ruler</title>
		<details/>
		<annotation type="linearmeasure" displayname="AnnotateRuler" color="#00ff00">
			<x1>100</x1>
			<y1>200</y1>
			<x2>300</x2>
			<y2>400</y2>
			<after/>
		</annotation>
	</ndpviewstate>
	<ndpviewstate id="4">
		<title>box</title>
		<details/>
		<annotation type="freehand" displayname="AnnotateRectangle" color="#ffff00">
			<measuretype>0</measuretype>
			<closed>1</closed>
			<pointlist>
				<point>
					<x>0</x>
					<y>0</y>
				</point>
				<point>
					<x>1000</x>
					<y>0</y>
				</point>
				<point>
					<x>1000</x>
					<y>500</y>
				</point>
				<point>
					<x>0</x>
					<y>500</y>
				</point>
			</pointlist>
			<specialtype>rectangle</specialtype>
		</annotation>
	</ndpviewstate>
	<ndpviewstate id="5">
		<title>open line</title>
		<details/>
		<annotation type="freehand" displayname="AnnotateFreehandLine" color="#0000ff">
			<measuretype>0</measuretype>
			<closed>0</closed>
			<pointlist>
				<point>
					<x>10</x>
					<y>20</y>
				</point>
				<point>
					<x>30</x>
					<y>40</y>
				</point>
				<point>
					<x>50</x>
					<y>-60</y>
				</point>
			</pointlist>
		</annotation>
	</ndpviewstate>
	<ndpviewstate id="6">
		<title>circle</title>
		<details/>
		<annotation type="circle" displayname="AnnotateCircle" color="#ff0000">
			<x>5000</x>
			<y>6000</y>
			<radius>700</radius>
			<measuretype>0</measuretype>
		</annotation>
	</ndpviewstate>
	<!-- after the last -->
</annotations>

`;

// ---------------------------------------------------------------- C1: rulers

test("ndpa edits: moving a ruler stored as a point list", () => {
  same(edit(FILE, (i) => i), FILE, "the file is untouched when nothing changed");
  const out = edit(FILE, change("line ruler", { points: [{ x: 7.4, y: -8.6 }, { x: 30000, y: 41000 }] }));
  let want = swap(FILE, "<x>0</x>\n\t\t\t\t\t<y>0</y>\n\t\t\t\t\t<pressure>", "<x>7</x>\n\t\t\t\t\t<y>-9</y>\n\t\t\t\t\t<pressure>");
  want = swap(want, "<y>40000</y>", "<y>41000</y>");
  same(out, want, "only the moved coordinates change; what a <point> holds besides x and y stays");
  eq(find(out, "line ruler")?.points, [{ x: 7, y: -9 }, { x: 30000, y: 41000 }], "reads back at the new place");
  eq(msgAt(out, "line ruler"), [[15003.5, 20495.5]], "MSG reports the new middle");
});

test("ndpa edits: moving a ruler stored as x1/y1/x2/y2", () => {
  const out = edit(FILE, change("ends ruler", { points: [{ x: 11, y: 22 }, { x: 33.6, y: 44 }] }));
  same(out, swap(FILE, "<x1>100</x1>\n\t\t\t<y1>200</y1>\n\t\t\t<x2>300</x2>\n\t\t\t<y2>400</y2>", "<x1>11</x1>\n\t\t\t<y1>22</y1>\n\t\t\t<x2>34</x2>\n\t\t\t<y2>44</y2>"), "written in place, no point list added");
});

const oneRuler = (body: string) => `${DECL}<annotations>
	<ndpviewstate id="1">
		<title>r</title>
		<details/>
		<annotation type="linear" displayname="AnnotateRuler" color="#00ff00">
${body}
		</annotation>
	</ndpviewstate>
</annotations>
`;

test("ndpa edits: a ruler that has both forms moves in both", () => {
  const both = (x1: number, x2: number) => oneRuler(`			<x1>${x1}</x1>
			<y1>5</y1>
			<x2>${x2}</x2>
			<y2>6</y2>
			<pointlist>
				<point><x>${x1}</x><y>5</y></point>
				<point><x>${x2}</x><y>6</y></point>
			</pointlist>`);
  same(edit(both(1, 2), change("r", { points: [{ x: 101, y: 5 }, { x: 102, y: 6 }] })), both(101, 102), "x1..y2 and the point list never disagree");
});

test("ndpa edits: a point list inside another element is edited where it is", () => {
  const nested = (x1: number, x2: number) => oneRuler(`			<shape>
				<pointlist>
					<point><x>${x1}</x><y>5</y></point>
					<point><x>${x2}</x><y>6</y></point>
				</pointlist>
			</shape>`);
  const out = edit(nested(1, 3), change("r", { points: [{ x: 101, y: 5 }, { x: 103, y: 6 }] }));
  same(out, nested(101, 103), "no second point list");
  eq(msgAt(out, "r"), [[102, 5.5]], "MSG reports the new place, not the average of old and new");
});

// ---------------------------------------------------------------- C2: rectangles, freehand lines, circles

test("ndpa edits: resizing a rectangle", () => {
  const out = edit(FILE, change("box", { points: [{ x: 0, y: 0 }, { x: 2500, y: 0 }, { x: 2500, y: 750 }, { x: 0, y: 750 }] }));
  let want = swap(FILE, "<x>1000</x>\n\t\t\t\t\t<y>0</y>", "<x>2500</x>\n\t\t\t\t\t<y>0</y>");
  want = swap(want, "<x>1000</x>\n\t\t\t\t\t<y>500</y>", "<x>2500</x>\n\t\t\t\t\t<y>750</y>");
  want = swap(want, "<x>0</x>\n\t\t\t\t\t<y>500</y>", "<x>0</x>\n\t\t\t\t\t<y>750</y>");
  same(out, want, "three corners move, the rest of the file stays");
  eq(find(out, "box")?.kind, "rectangle", "still a rectangle");
  eq(msgAt(out, "box"), [[1250, 375]], "MSG reports the new middle");
});

test("ndpa edits: opening and closing a freehand line", () => {
  const closed = edit(FILE, change("open line", { closed: true }));
  same(closed, swap(FILE, "<closed>0</closed>", "<closed>1</closed>"), "closing writes 1");
  eq(find(closed, "open line")?.closed, true, "reads back closed");
  same(edit(closed, change("open line", { closed: false })), FILE, "opening it again gives back the original file");
  const moved = edit(FILE, change("open line", { points: [{ x: 10, y: 20 }, { x: 31, y: 40 }, { x: 50, y: -60 }] }));
  same(moved, swap(FILE, "<x>30</x>", "<x>31</x>"), "moving a point leaves <closed> as it was");
  const word = swap(FILE, "<closed>0</closed>", "<closed>true</closed>");
  same(edit(word, change("open line", { points: [{ x: 10, y: 20 }, { x: 31, y: 40 }, { x: 50, y: -60 }] })), swap(word, "<x>30</x>", "<x>31</x>"), "also when it isn't 0 or 1");
});

test("ndpa edits: a line with a different number of points is written out again", () => {
  const out = edit(FILE, change("open line", { points: [{ x: 1.2, y: 2 }, { x: 3, y: 4.7 }] }));
  const points = "<point>\n\t\t\t\t\t<x>10</x>\n\t\t\t\t\t<y>20</y>\n\t\t\t\t</point>\n\t\t\t\t<point>\n\t\t\t\t\t<x>30</x>\n\t\t\t\t\t<y>40</y>\n\t\t\t\t</point>\n\t\t\t\t<point>\n\t\t\t\t\t<x>50</x>\n\t\t\t\t\t<y>-60</y>\n\t\t\t\t</point>";
  same(out, swap(FILE, points, "<point>\n\t\t\t\t\t<x>1</x>\n\t\t\t\t\t<y>2</y>\n\t\t\t\t</point>\n\t\t\t\t<point>\n\t\t\t\t\t<x>3</x>\n\t\t\t\t\t<y>5</y>\n\t\t\t\t</point>"), "the old points are gone, the new ones are indented like NDP.view2's");
  same(edit(FILE, change("open line", { points: [{ x: 10, y: 20 }, { x: 30, y: 40 }] })), swap(FILE, "\n\t\t\t\t<point>\n\t\t\t\t\t<x>50</x>\n\t\t\t\t\t<y>-60</y>\n\t\t\t\t</point>", ""), "dropping only the last point is a change too");
});

test("ndpa edits: moving or resizing a circle, and moves too small to store", () => {
  const at = "<x>5000</x>\n\t\t\t<y>6000</y>\n\t\t\t<radius>700</radius>";
  same(edit(FILE, change("circle", { radiusNm: 812.5 })), swap(FILE, at, at.replace("700", "813")), "radius only");
  same(edit(FILE, change("circle", { points: [{ x: 5001, y: 6000 }] })), swap(FILE, at, at.replace("5000", "5001")), "x only");
  same(edit(FILE, change("circle", { points: [{ x: 5000, y: 5999 }] })), swap(FILE, at, at.replace("6000", "5999")), "y only");
  same(edit(FILE, change("circle", { points: [{ x: 5000.3, y: 5999.8 }], radiusNm: 700.2 })), FILE, "less than half a nanometre isn't a change");
  const decimals = FILE.replace(at, at.replace("5000", "5000.25").replace("700", "700.75"));
  same(edit(decimals, change("circle", { title: "circle " + "2" })), swap(decimals, "<title>circle</title>", "<title>circle 2</title>"), "a rename doesn't round the numbers another program wrote");
  const pin = swap(FILE, "<x>4602860</x>", "<x>4602860.4</x>");
  same(edit(pin, change("pin", { title: "Q1" })), swap(pin, "<title>pin</title>", "<title>Q1</title>"), "nor in a pin");
  const line = swap(FILE, "<x>10</x>", "<x>10.75</x>");
  const pts = find(line, "open line")!.points;
  same(edit(line, change("open line", { points: [pts[0], pts[1], { x: 51, y: -60 }] })), swap(line, "<x>50</x>", "<x>51</x>"), "nor the points of a line that didn't move");
});

// ---------------------------------------------------------------- C3: pin colour and style

const PIN_BODY = 'color="#00ff00" lab:by="me">\n\t\t\t<x>4602860</x>\n\t\t\t<y>-257548</y>\n\t\t\t<icon>pingreen</icon>\n\t\t\t<stricon>iconpingreen</stricon>';
const pinBody = (color: string, icon: string) => PIN_BODY.replace("#00ff00", color).replace("<icon>pingreen<", `<icon>${icon}<`).replace("iconpingreen", `icon${icon}`);

test("ndpa edits: a pin's colour and style change both icon names", () => {
  const to = (patch: Partial<Annotation>, color: string, icon: string, m: string) => {
    const out = edit(FILE, change("pin", patch));
    same(out, swap(FILE, PIN_BODY, pinBody(color, icon)), m);
    return out;
  };
  to({ color: "#0000ff" }, "#0000ff", "pinblue", "colour");
  const flag = to({ pinStyle: "flag" }, "#00ff00", "flaggreen", "style");
  to({ pinStyle: "flag", color: "#ff0000" }, "#ff0000", "flagred", "both at once");
  eq(find(flag, "pin")?.pinStyle, "flag", "reads back as a flag");
  same(edit(flag, change("pin", { color: "#ffff00" })), swap(FILE, PIN_BODY, pinBody("#ffff00", "flagyellow")), "a recoloured flag stays a flag");
  same(edit(flag, change("pin", { pinStyle: undefined })), FILE, "flag back to pin gives back the original file");
  same(edit(FILE, change("pin", { pinStyle: "pin" })), FILE, "choosing the style it already has changes nothing");
  same(edit(FILE, change("circle", { color: "#00ffff" })), swap(FILE, 'displayname="AnnotateCircle" color="#ff0000"', 'displayname="AnnotateCircle" color="#00ffff"'), "a shape's colour is only its attribute");
});

const barePin = (body: string, color = "#00ff00") => `${DECL}<annotations>
	<ndpviewstate id="1">
		<title>p</title>
		<details/>
		<annotation type="pin" displayname="AnnotatePin" color="${color}">
			<x>1</x>
			<y>2</y>${body}
		</annotation>
	</ndpviewstate>
</annotations>
`;

test("ndpa edits: pins with one icon name, none, or an unknown one", () => {
  const icon = (n: string) => `\n\t\t\t<icon>${n}</icon>`, str = (n: string) => `\n\t\t\t<stricon>${n}</stricon>`;
  eq(find(barePin(str("iconflagred")), "p")?.pinStyle, "flag", "<stricon> alone says it's a flag");
  eq(find(barePin(icon("flagred")), "p")?.pinStyle, "flag", "<icon> alone says it's a flag");
  const flag = change("p", { pinStyle: "flag" });
  same(edit(barePin(icon("pingreen")), flag), barePin(icon("flaggreen")), "only <icon>: only it is rewritten");
  same(edit(barePin(str("iconpingreen")), flag), barePin(str("iconflaggreen")), "only <stricon>: only it is rewritten");
  same(edit(barePin(""), flag), barePin(icon("flaggreen") + str("iconflaggreen")), "no icon names: a flag needs them, or it would be a pin again next time");
  same(edit(barePin(""), change("p", { color: "#ff0000" })), barePin("", "#ff0000"), "no icon names: a colour doesn't need them");
  const star = icon("star") + str("iconstar");
  same(edit(barePin(star), change("p", { color: "#ff0000" })), barePin(star, "#ff0000"), "an icon this app doesn't know keeps its name when recoloured");
  eq([" iconflagred", "FlagRed", "pinflag", "my flag"].map(pinStyleOf), ["flag", "flag", "pin", "pin"], "flag names start with flag or iconflag");
  eq(["#0f0", " 00FF00 ", "#12345", "x#00ff00", "#ggg", ""].map(normColor), ["#00ff00", "#00ff00", null, null, null, null], "colour spellings");
  eq(
    ["#ee1010", "#10ee10", "#1010ee", "#eeee10", "#10eeee", "#ee10ee", "#eeeeee", "#101010"].map((c) => nearestPinColor(c).name),
    ["red", "green", "blue", "yellow", "cyan", "magenta", "white", "black"],
    "each pin colour is the nearest to its own neighbours",
  );
});

test("ndpa edits: link-only on and off", () => {
  const on = edit(FILE, change("circle", { linkOnly: true }));
  const tail = "\t\t\t<measuretype>0</measuretype>\n\t\t</annotation>\n\t</ndpviewstate>\n\t<!-- after";
  same(on, swap(FILE, tail, tail.replace("</annotation>\n", "</annotation>\n\t\t<svlinkonly>1</svlinkonly>\n")), "added after the annotation");
  eq(find(on, "circle")?.linkOnly, true, "reads back");
  same(edit(on, change("circle", { linkOnly: false })), FILE, "and removed without a trace");
});

test("ndpa edits: new shapes as NDP.view2 writes them", () => {
  const L = (...p: [number, number][]) => p.map(([x, y]) => `\n\t\t\t\t<point>\n\t\t\t\t\t<x>${x}</x>\n\t\t\t\t\t<y>${y}</y>\n\t\t\t\t</point>`).join("");
  const file = (at: [number, number], ann: string) =>
    `${DECL}<annotations>\n\t<ndpviewstate id="1">\n\t\t<title>n</title>\n\t\t<details/>\n\t\t<coordformat>nanometers</coordformat>\n\t\t<lens>20.000000</lens>\n\t\t<x>${at[0]}</x>\n\t\t<y>${at[1]}</y>\n\t\t<z>1500</z>\n\t\t<showtitle>1</showtitle>\n\t\t<showhistogram>0</showhistogram>\n\t\t<showlineprofile>0</showlineprofile>\n\t\t<annotation ${ann}\n\t\t</annotation>\n\t</ndpviewstate>\n</annotations>\n\n`;
  const make = (o: Partial<Annotation>) => serializeNdpa(null, [newPin({ title: "n", source: newSource(20, 1500), ...o })]);
  const tri: [number, number][] = [[0, 0], [30, 0], [30, 60]];
  const outline = (name: string, closed: number, p: [number, number][], end = "") => `type="freehand" displayname="${name}" color="#0000ff">\n\t\t\t<measuretype>0</measuretype>\n\t\t\t<closed>${closed}</closed>\n\t\t\t<pointlist>${L(...p)}\n\t\t\t</pointlist>${end}`;
  same(make({ kind: "freehand", color: "#0000ff", closed: true, points: tri.map(([x, y]) => ({ x, y })) }), file([20, 20], outline("AnnotateFreehand", 1, tri)), "outline");
  same(make({ kind: "freehand", color: "#0000ff", closed: false, points: tri.map(([x, y]) => ({ x, y })) }), file([20, 20], outline("AnnotateFreehandLine", 0, tri)), "open line");
  const box: [number, number][] = [[0, 0], [40, 0], [40, 20], [0, 20]];
  same(make({ kind: "rectangle", color: "#0000ff", closed: true, points: box.map(([x, y]) => ({ x, y })) }), file([20, 10], outline("AnnotateRectangle", 1, box, "\n\t\t\t<specialtype>rectangle</specialtype>")), "rectangle");
  same(make({ kind: "circle", color: "#ff0000", radiusNm: 9 }), file([700, -800], 'type="circle" displayname="AnnotateCircle" color="#ff0000">\n\t\t\t<x>700</x>\n\t\t\t<y>-800</y>\n\t\t\t<radius>9</radius>\n\t\t\t<measuretype>0</measuretype>'), "circle");
  same(make({ kind: "ruler", points: [{ x: 1, y: 2 }, { x: 5, y: 8 }] }), file([3, 5], 'type="linearmeasure" displayname="AnnotateRuler" color="#00ff00">\n\t\t\t<x1>1</x1>\n\t\t\t<y1>2</y1>\n\t\t\t<x2>5</x2>\n\t\t\t<y2>8</y2>'), "ruler");
});

// ---------------------------------------------------------------- C4: ids

const ids = (xml: string) => [...xml.matchAll(/<ndpviewstate(?: id="([^"]*)")?>/g)].map((m) => m[1] ?? null);
const withIds = (...list: (string | null)[]) => `${DECL}<annotations>\n${list.map((id, i) => `\t<ndpviewstate${id === null ? "" : ` id="${id}"`}>\n\t\t<title>t${i}</title>\n\t\t<annotation type="pin"><x>${i}</x><y>0</y></annotation>\n\t</ndpviewstate>\n`).join("")}</annotations>\n`;

test("ndpa edits: new ids are unique and above every id in the file", () => {
  const add = (xml: string, ...n: (number | null)[]) => ids(edit(xml, (i) => [...i, ...n.map((ndpaId, k) => newPin({ id: `n${k}`, ndpaId }))]));
  eq(add(withIds("3", "9"), 10, 11), ["3", "9", "10", "11"], "free ids above the file's are kept");
  eq(add(withIds("3", "9"), 14), ["3", "9", "14"], "also with a gap (a deleted one in between)");
  eq(add(withIds("3", "9"), 4), ["3", "9", "10"], "an unused id below the highest isn't");
  eq(add(withIds("3", "9"), 9, 9), ["3", "9", "10", "11"], "a taken one isn't");
  eq(add(withIds("3", "9"), 12, 12, null), ["3", "9", "12", "13", "14"], "two new ones never share an id");
  eq(add(withIds("9", "3", "9"), null), ["9", "3", "9", "10"], "repeated ids in the file stay as they are");
  eq(add(withIds(null, "x", "", "4"), null, 5), [null, "x", "", "4", "5", "6"], "missing and unreadable ids stay as they are and don't upset the count");
  eq(add(withIds(null, null), null), [null, null, "1"], "no ids at all: start at 1");
  eq(add(withIds("3"), 7.5), ["3", "4"], "ids are whole numbers");
  eq(ids(serializeNdpa(emptyNdpa(), [newPin(), newPin({ id: "b" })])), ["1", "2"], "a new file starts at 1");
  eq(ids(edit(withIds("3", "9"), (i) => [...i.slice(0, 1), newPin({ ndpaId: 9 })])), ["3", "10"], "a deleted annotation's id isn't used again");
});

test("ndpa edits: nextNdpaId", () => {
  const { doc, items } = loadNdpa(withIds("3", null, "9"));
  eq(items.map((a) => a.ndpaId), [3, null, 9], "ids as read (none = null)");
  eq(new Set(items.map((a) => a.id)).size, 3, "the app's own ids differ, whatever the file says");
  eq(nextNdpaId(doc, items), 10, "above the file");
  eq(nextNdpaId(doc, []), 10, "also when its annotations were deleted");
  eq(nextNdpaId(doc, [...items, newPin({ ndpaId: 12 })]), 13, "above the unsaved ones");
  eq(nextNdpaId(null, []), 1, "no file");
  eq(nextNdpaId(undefined, [newPin()]), 1, "an annotation without an id");
});

// ---------------------------------------------------------------- C5: text around the root, indentation, unknown XML

test("ndpa edits: what is around the root element is kept", () => {
  const root = '<annotations><ndpviewstate id="1"><title>a</title><annotation type="pin"><x>1</x><y>2</y></annotation></ndpviewstate></annotations>';
  const around: [string, string, string][] = [
    ["nothing", "", ""],
    ["declaration and newlines", DECL, "\n\n"],
    ["blank lines", '<?xml version="1.0"?>\n\n  \n', "\n \n\t"],
    ["comments", `${DECL}<!-- one > two -->\n<!-- <annotations> -->\n`, "\n<!-- end -->\n"],
    ["processing instructions", `${DECL}<?style a="b>c"?>\n`, "\n<?done now?>\n"],
    ["a doctype", `${DECL}<!DOCTYPE annotations>\n`, "\n"],
    ["a doctype with rules in it", `${DECL}<!DOCTYPE annotations [\n<!ELEMENT annotations ANY>\n<!-- ] -->\n]>\n`, "\n"],
    ["a doctype with quoted brackets", `${DECL}<!DOCTYPE annotations SYSTEM "a><b>" [\n<!-- ] it's <b> -->\n<!ENTITY e "]><b>">\n<!ENTITY f ']><b>'>\n]>\n`, "\n"],
    ["instructions that look like tags", `${DECL}<?x\n<a> ?>\n`, "\n<?y </annotations> ?>\n"],
    ["a comment that quotes the closing tag", DECL, "\n<!-- was </annotations> before -->\n"],
  ];
  for (const [name, before, after] of around) {
    const xml = before + root + after;
    same(edit(xml, (i) => i), xml, `${name}: untouched`);
    same(edit(xml, change("a", { title: "b" })), before + root.replace(">a<", ">b<") + after, `${name}: after a rename`);
  }
  same(edit(`${DECL}<annotations/>\n<!-- end -->\n`, (i) => i), `${DECL}<annotations/>\n<!-- end -->\n`, "an empty root written as <annotations/>");
  same(edit(`<annotations note="a>b" />\n\n`, (i) => i).replace(/ ?\/>/, "/>"), '<annotations note="a>b"/>\n\n'.replace("a>b", "a&gt;b"), "a > in its attributes doesn't confuse where it ends");
  same(edit(`\ufeff${DECL}${root}\n`, (i) => i), `${DECL}${root}\n`, "a byte order mark is dropped (UTF-8 needs none)");
  const tricky = `${DECL}<annotations><!-- </annotations> --><annotations/><note><![CDATA[</annotations>\n<!-- ]]><?x </a>\n</b> ?><b c="/>" d='/>'/></note></annotations>\n<!-- end -->\n`;
  same(edit(tricky, (i) => i), tricky.replace("d='/>'", 'd="/>"').replaceAll('"/>"', '"/&gt;"'), "closing tags quoted or nested inside the root aren't its end");
});

test("ndpa edits: new annotations follow the file's own indentation", () => {
  const add = (xml: string) => edit(xml, (i) => [...i, newPin()]);
  const pin = '<annotation type="pin"><x>1</x><y>2</y></annotation>';
  same(add(FILE), swap(FILE, "\t<!-- after the last -->\n", `\t<!-- after the last -->\n${newPinXml(7)}\n`), "tabs, after a trailing comment");
  const spaces = `<annotations>\n  <ndpviewstate id="1">\n    <title>a</title>\n    ${pin}\n  </ndpviewstate>\n</annotations>\n`;
  same(add(spaces), swap(spaces, "\n</annotations>", `\n${newPinXml(2, "  ")}\n</annotations>`), "spaces");
  const flat = `<annotations>\n<ndpviewstate id="1">\n<title>a</title>\n${pin}\n</ndpviewstate>\n</annotations>\n`;
  same(add(flat), swap(flat, "\n</annotations>", `\n${newPinXml(2, "")}\n</annotations>`), "no indentation");
  const oneLine = `<annotations><ndpviewstate id="1"><title>a</title>${pin}</ndpviewstate></annotations>`;
  same(add(oneLine), swap(oneLine, "</annotations>", `\n${newPinXml(2)}\n</annotations>`), "a file on one line: tabs by depth");
  same(add("<annotations/>\n"), `<annotations>\n${newPinXml(1)}\n</annotations>\n`, "an empty root");
  same(add("<annotations>\n\n</annotations>\n"), `<annotations>\n${newPinXml(1)}\n</annotations>\n`, "a root with only blank lines");
  same(add("<annotations>words</annotations>\n"), `<annotations>words\n${newPinXml(1)}\n</annotations>\n`, "a root with only text: the text stays");
  const words = `<annotations>\n\tnote: <ndpviewstate id="1"><title>a</title>${pin}</ndpviewstate>\n</annotations>\n`;
  same(add(words), swap(words, "\n</annotations>", `\n${newPinXml(2)}\n</annotations>`), "text in front of an element isn't taken for its indentation");
});

test("ndpa edits: a missing title or details is added in NDP.view2's place", () => {
  const vs = (inner: string) => `<annotations>\n\t<ndpviewstate id="1">\n${inner}\t\t<lens>2</lens>\n\t\t<annotation type="pin"><x>1</x><y>2</y></annotation>\n\t</ndpviewstate>\n</annotations>\n`;
  same(edit(vs(""), change("", { title: "T" })), vs("\t\t<title>T</title>\n"), "title first");
  same(edit(vs(""), change("", { title: "T", details: "D" })), vs("\t\t<title>T</title>\n\t\t<details>D</details>\n"), "details after it");
  same(edit(vs("\t\t<title>T</title>\n"), change("T", { details: "D & <d>" })), vs("\t\t<title>T</title>\n\t\t<details>D &amp; &lt;d&gt;</details>\n"), "details after an existing title");
  same(edit(vs(""), change("", { details: "D" })), vs("\t\t<details>D</details>\n"), "details without a title");
});

test("ndpa edits: deleting removes one viewstate and nothing around it", () => {
  const block = (title: string) => {
    const at = FILE.indexOf(`<title>${title}</title>`);
    return FILE.slice(FILE.lastIndexOf("\t<ndpviewstate", at), FILE.indexOf("</ndpviewstate>\n", at) + "</ndpviewstate>\n".length);
  };
  same(edit(FILE, remove("ends ruler")), swap(FILE, block("ends ruler"), ""), "from the middle");
  same(edit(FILE, remove("pin", "circle")), swap(swap(FILE, block("pin"), ""), block("circle"), ""), "the first and last: the comments beside them stay");
  const p = (t: string) => `<ndpviewstate id="${t}"><title>${t}</title><annotation type="pin"><x>1</x><y>2</y></annotation></ndpviewstate>`;
  same(edit(`<annotations>${p("1")}${p("2")}</annotations>`, remove("2")), `<annotations>${p("1")}</annotations>`, "a file on one line");
  same(edit(`<annotations>${p("1")} ${p("2")}</annotations>`, remove("2")), `<annotations>${p("1")} </annotations>`, "a space between isn't indentation");
  same(edit(`<annotations>${p("1")}words\n\t${p("2")}</annotations>`, remove("2")), `<annotations>${p("1")}words\n\t</annotations>`, "text in front of it stays");
});

test("ndpa edits: deleting next to things that must stay", () => {
  // two annotations in one viewstate; one that can't be read; and a viewstate inside another
  const A = '\t\t<annotation type="pin"><x>1</x><y>2</y></annotation>\n';
  const B = '\t\t<annotation type="circle"><x>3</x><y>4</y><radius>5</radius></annotation>\n';
  const BAD = '\t\t<annotation type="circle"><x>3</x><y>4</y><radius>wide</radius></annotation>\n';
  const vs = (...a: string[]) => `<annotations>\n\t<ndpviewstate id="1">\n\t\t<title>t</title>\n${a.join("")}\t</ndpviewstate>\n</annotations>\n`;
  const not = (kind: string) => (i: Annotation[]) => i.filter((a) => a.kind !== kind);
  same(edit(vs(A, B), not("pin")), vs(B), "the other annotation in the viewstate stays");
  same(edit(vs(A, B), not("circle")), vs(A), "either way round");
  same(edit(vs(A, B), () => []), "<annotations>\n</annotations>\n", "both deleted: the viewstate goes");
  same(edit(vs(A, BAD), () => []), vs(BAD), "an annotation this app can't read keeps its viewstate");

  const inner = '\t\t<ndpviewstate id="2">\n\t\t\t<title>in</title>\n\t\t\t<annotation type="pin"><x>7</x><y>8</y></annotation>\n\t\t</ndpviewstate>\n';
  const nest = vs(A, inner);
  eq(loadNdpa(nest).items.map((a) => [a.title, a.ndpaId, a.points[0].x]), [["t", 1, 1], ["in", 2, 7]], "a viewstate inside another: each annotation once");
  same(edit(nest, remove("t")), vs(inner), "deleting the outer annotation keeps the inner one");
  same(edit(nest, remove("in")), vs(A), "deleting the inner one keeps the outer");
  same(edit(nest, () => []), "<annotations>\n</annotations>\n", "both deleted: both viewstates go");
  const view = '\t\t<ndpviewstate id="2">\n\t\t\t<title>just a view</title>\n\t\t</ndpviewstate>\n';
  same(edit(vs(A, view), () => []), vs(view), "a saved view inside it stays");
});

test("ndpa edits: the description comes and goes without touching the rest", () => {
  const out = edit(FILE, (i) => i, "About");
  same(out, swap(FILE, "\t<!-- before the first -->\n\t<ndp", "\t<!-- before the first -->\n\t<svdescription>About</svdescription>\n\t<ndp"), "added before the first viewstate");
  same(edit(out, (i) => i), out, "saving without passing a description keeps it");
  same(edit(out, (i) => i, ""), FILE, "emptied: the original file");
  same(edit(FILE, (i) => i, ""), FILE, "none before and none now");
  const spaced = swap(FILE, "\t<!-- before", "\t<svdescription>  kept  </svdescription>\n\t<!-- before");
  same(edit(spaced, (i) => i, loadNdpa(spaced).doc.description), spaced, "its own spaces are kept");
  const cdata = swap(FILE, "\t<!-- before", "\t<svdescription><![CDATA[a < b]]></svdescription>\n\t<!-- before");
  same(edit(cdata, (i) => i, "a < b"), cdata, "unchanged: written the way it was");
  same(edit(FILE, (i) => i, " \n"), FILE, "only spaces is no description");
  same(serializeNdpa(null, [], "About"), `${DECL}<annotations>\n\t<svdescription>About</svdescription>\n</annotations>\n\n`, "a new file with only a description");
});

// ---------------------------------------------------------------- C6: unusual geometry

const pts = (...p: [number | string, number | string][]) => `<pointlist>${p.map(([x, y]) => `<point><x>${x}</x><y>${y}</y></point>`).join("")}</pointlist>`;
const P = (...p: [number, number][]): PtNm[] => p.map(([x, y]) => ({ x, y }));
const shape = (attrs: string, body: string) => `${DECL}<annotations>\n\t<ndpviewstate id="1">\n\t\t<title>s</title>\n\t\t<annotation${attrs}>${body}</annotation>\n\t</ndpviewstate>\n</annotations>\n`;
const FOUR: [number, number][] = [[0, 0], [9, 0], [9, 5], [0, 5]];

test("ndpa edits: unusual geometry is read as what it is", () => {
  const cases: [string, string, string, unknown][] = [
    ["no type is a pin", "", "<x>1</x><y>2</y>", ["pin", P([1, 2]), null, null]],
    ["polygon", ' type="polygon"', pts([0, 0], [9, 0], [9, 5]), ["freehand", P([0, 0], [9, 0], [9, 5]), true, null]],
    ["polyline is open", ' type="polyline"', pts([0, 0], [9, 0]), ["freehand", P([0, 0], [9, 0]), false, null]],
    ["polyline that says it's closed", ' type="polyline"', `<closed>1</closed>${pts([0, 0], [9, 0], [9, 5])}`, ["freehand", P([0, 0], [9, 0], [9, 5]), true, null]],
    ["freehand without <closed> is closed", ' type="freehand"', pts([0, 0], [9, 0]), ["freehand", P([0, 0], [9, 0]), true, null]],
    ["four points are not always a rectangle", ' type="freehand" displayname="AnnotateFreehand"', `<closed>0</closed>${pts(...FOUR)}`, ["freehand", P(...FOUR), false, null]],
    ["rectangle by type", ' type="rectangle"', pts(...FOUR), ["rectangle", P(...FOUR), true, null]],
    ["rectangle by name", ' type="freehand" displayname="AnnotateRectangle"', pts(...FOUR), ["rectangle", P(...FOUR), true, null]],
    ["rectangle by special type", ' type="freehand"', `${pts(...FOUR)}<specialtype>Rectangle</specialtype>`, ["rectangle", P(...FOUR), true, null]],
    ["a rectangle with five points is an outline", ' type="rectangle"', pts(...FOUR, [0, 0]), ["freehand", P(...FOUR, [0, 0]), true, null]],
    ["line, ruler: two points", ' type="line"', pts([1, 2], [3, 4]), ["ruler", P([1, 2], [3, 4]), null, null]],
    ["ruler by its ends", ' type="ruler"', "<x1>1</x1><y1>2</y1><x2>3</x2><y2>4</y2>", ["ruler", P([1, 2], [3, 4]), null, null]],
    ["a ruler with three points isn't edited", ' type="linear"', pts([1, 2], [3, 4], [5, 6]), ["other", P([1, 2], [3, 4], [5, 6]), null, null]],
    ["an empty point list, but ends", ' type="linear"', "<x1>1</x1><y1>2</y1><x2>3</x2><y2>4</y2><pointlist/>", ["other", P([1, 2], [3, 4]), null, null]],
    ["pointer (NDP.view2's arrow)", ' type="pointer" displayname="AnnotatePointer"', "<x1>1</x1><y1>2</y1><x2>3</x2><y2>4</y2>", ["other", P([1, 2], [3, 4]), null, null]],
    ["unknown type with a place", ' type="text"', "<x>1</x><y>2</y><words>hi</words>", ["other", P([1, 2]), null, null]],
    ["unknown type with points", ' type="spline"', pts([1, 2], [3, 4]), ["other", P([1, 2], [3, 4]), null, null]],
    ["unknown type with both: the points", ' type="spline"', `<x>8</x><y>8</y>${pts([1, 2], [3, 4])}`, ["other", P([1, 2], [3, 4]), null, null]],
    ["only <point> counts in a point list", ' type="spline"', "<pointlist><origin><x>9</x><y>9</y></origin><point><x>1</x><y>2</y></point></pointlist>", ["other", P([1, 2]), null, null]],
    ["circle", ' type="Circle"', "<x>1</x><y>2</y><radius>3</radius>", ["circle", P([1, 2]), null, 3]],
  ];
  for (const [name, attrs, body, want] of cases) {
    const xml = shape(attrs, body);
    const { doc, items } = loadNdpa(xml);
    eq(items.map((a) => [a.kind, a.points, a.closed ?? null, a.radiusNm ?? null]), [want], name);
    same(serializeNdpa(doc, items), xml, `${name}: untouched`);
    same(edit(xml, change("s", { title: "t" })), xml.replace("<title>s<", "<title>t<"), `${name}: a rename leaves the geometry alone`);
  }
});

test("ndpa edits: an annotation inside another element, and ids that aren't a viewstate's", () => {
  const file = (x: number) => `<annotations id="50">\n\t<ndpviewstate id="1">\n\t\t<title>g</title>\n\t\t<group id="70">\n\t\t\t<annotation id="90" type="pin"><x>${x}</x><y>2</y></annotation>\n\t\t</group>\n\t</ndpviewstate>\n</annotations>\n`;
  same(edit(file(1), change("g", { points: [{ x: 5, y: 2 }] })), file(5), "found and edited where it is");
  eq(msgAt(file(5), "g"), [[5, 2]], "MSG finds it too");
  eq(ids(edit(file(1), (i) => [...i, newPin()])), ["1", "2"], "only viewstate ids count for the next id");
});

test("ndpa edits: geometry that can't be read is left in the file", () => {
  const cases: [string, string, string][] = [
    ["pin without y", ' type="pin"', "<x>1</x>"],
    ["pin with an empty x", ' type="pin"', "<x/><y>2</y>"],
    ["pin with words for a number", ' type="pin"', "<x>1</x><y>two</y>"],
    ["circle without a radius", ' type="circle"', "<x>1</x><y>2</y>"],
    ["circle with an empty radius", ' type="circle"', "<x>1</x><y>2</y><radius> </radius>"],
    ["outline of one point", ' type="freehand"', pts([1, 2])],
    ["outline without points", ' type="freehand"', "<closed>1</closed>"],
    ["outline with one unreadable point", ' type="freehand"', pts([1, 2], ["x", 3], [4, 5])],
    ["ruler with one end", ' type="linearmeasure"', "<x1>1</x1><y1>2</y1>"],
    ["unknown type without a place", ' type="text"', "<x>1</x><words>hi</words>"],
    ["unknown type with an empty point list", ' type="spline"', "<pointlist/>"],
  ];
  for (const [name, attrs, body] of cases) {
    const xml = shape(attrs, body);
    eq(loadNdpa(xml).items, [], `${name}: not shown`);
    same(edit(xml, () => [newPin()]), swap(xml, "\n</annotations>", `\n${newPinXml(2)}\n</annotations>`), `${name}: still there after adding a pin`);
  }
});

test("ndpa edits: annotations this app doesn't edit keep their geometry", () => {
  const arrow = shape(' type="pointer" displayname="AnnotatePointer" color="#ffffff"', "<x1>1</x1><y1>2</y1><x2>3</x2><y2>4</y2><head>2</head>");
  same(edit(arrow, change("s", { points: P([50, 50], [60, 60]) })), arrow, "an arrow is never moved");
  same(edit(arrow, change("s", { color: "#ff0000" })), arrow.replace("#ffffff", "#ff0000"), "but it can be recoloured");
  // a copy (no node of its own in the file) is written out as a new annotation
  const out = edit(arrow, (i) => [...i, { ...i[0], id: "copy", ndpaId: null, title: "copy" }]);
  const head = newPinXml(2, "\t", "copy").split("\n").slice(0, 11).join("\n").replace("<x>700<", "<x>2<").replace("<y>-800<", "<y>3<");
  const body = `\t\t<annotation type="pointer" displayname="AnnotatePointer" color="#ffffff">
			<closed>0</closed>
			<pointlist>
				<point>
					<x>1</x>
					<y>2</y>
				</point>
				<point>
					<x>3</x>
					<y>4</y>
				</point>
			</pointlist>
		</annotation>
	</ndpviewstate>`;
  same(out, swap(arrow, "\n</annotations>", `\n${head}\n${body}\n</annotations>`), "a copy becomes a second annotation, the original stays");
});

test("ndpa edits: an annotation whose node isn't in this file is added, not lost", () => {
  const { items } = loadNdpa(withIds("1", "2", "3"));
  const other = shape(' type="circle"', "<x>1</x><y>2</y><radius>wide</radius>");
  const pin = (i: number) => ({ ...items[i], ...newPin({ id: `x${i}` }), source: items[i].source });
  same(edit(other, () => [pin(0)]), swap(other, "\n</annotations>", `\n${newPinXml(2)}\n</annotations>`), "the node at its place is one this app couldn't read: left alone");
  same(edit(other, () => [pin(2)]), swap(other, "\n</annotations>", `\n${newPinXml(2)}\n</annotations>`), "no node at its place");
});

test("ndpa edits: where an annotation is", () => {
  eq(anchorOf({ kind: "pin", points: P([1, 2]) }), { x: 1, y: 2 }, "pin");
  eq(anchorOf({ kind: "circle", points: P([3, 4]) }), { x: 3, y: 4 }, "circle: its centre");
  eq(anchorOf({ kind: "rectangle", points: P(...FOUR) }), { x: 4.5, y: 2.5 }, "shape: the average of its points, as MSG has it");
  eq(msgAt(shape(' type="freehand"', pts(...FOUR)), "s"), [[4.5, 2.5]], "MSG agrees");
});

// ---------------------------------------------------------------- C7: question numbers, distances

test("ndpa: slide ids from file names", () => {
  eq(
    ["VMS146.ndpi.ndpa", "vms7 copy.ndpi", "Liver.ndpi.ndpa", "Liver.TIF", "Liver.tiff", "a.svs.ndpa", "x.ndpa.old", "my.ndpi.notes", ".ndpa", ""].map(slideIdFromFilename),
    ["VMS146", "VMS7", "Liver", "Liver", "Liver", "a", "x.ndpa.old", "my.ndpi.notes", null, null],
    "VMS number, or the name without its extensions",
  );
});

test("ndpa: the question a pin title answers", () => {
  const on = [1, 5, 12];
  const m = (t: string, bare?: boolean) => {
    const r = matchTitle(t, on, bare);
    return [r.q, r.clean];
  };
  for (const t of ["Q5", "q5", " Q 5 ", "q   5"]) eq(m(t), [5, true], `${JSON.stringify(t)}: exactly question 5`);
  eq(m("Q12"), [12, true], "two digits");
  for (const t of ["Question 5", "question5", "q#5", "Q # 5", "Question #  5", "Q5 liver", "see q 5", "faq5"]) {
    eq(m(t), [5, false], `${JSON.stringify(t)}: question 5, not tidy`);
    eq(m(t, false), [5, false], `${JSON.stringify(t)}: also without bare numbers`);
  }
  eq(m("faq12", false), [12, false], "two digits after a q inside a word");
  eq(m("12 cells"), [12, false], "a bare number is read whole");
  eq(m("Question 12, 5 cells"), [12, false], "the number after the word wins");
  for (const t of ["5", "5 cells", "no. 5", "99 or 5"]) eq(m(t), [5, false], `${JSON.stringify(t)}: a bare number`);
  for (const t of ["Q7", "7", "1 or 5", "liver", "", "51"]) eq(m(t), [null, false], `${JSON.stringify(t)}: no question on this slide`);
  eq(m("5", false), [null, false], "bare numbers can be switched off");
  eq(m("Q5", false), [5, true], "Q5 still counts then");
  eq(m("Question 5", false), [5, false], "and so does Question 5");
  eq(m("x".repeat(300) + " Q5"), [null, false], "only the first 300 characters are read");
  eq(m(" ".repeat(300) + "Q5"), [5, true], "not counting spaces in front");
});

test("ndpa: the question a title names, on the slide or not", () => {
  eq(["Q9", "question 9", "Question9", "q#9", "q # 9", "Q#  9", "see Q 9.", "Q123"].map(namedQuestion), [9, 9, 9, 9, 9, 9, 9, 123], "named");
  eq(["9", "liver", "faq9", "Q9b", "quiz 9", ""].map(namedQuestion), [null, null, null, null, null, null], "not named");
  eq(namedQuestion("x".repeat(300) + " Q9"), null, "only the first 300 characters are read");
  eq(namedQuestion(" ".repeat(300) + "Q9"), 9, "not counting spaces in front");
});

test("coords: distances in nm and pixels", () => {
  near(nmToPx({ mppX: 0.25 }, 1000), 4, 1e-9, "1 µm at 0.25 µm/px is 4 px");
  near(pxToNm({ mppX: 0.25 }, 4), 1000, 1e-9, "and back");
  near(nmToPx({ mppX: 2 }, 1000), 0.5, 1e-9, "a coarse scan");
});

// ---------------------------------------------------------------- MSG's reader (its source is compared with MSG's only on a computer that has both)

test("ndpa: what MSG's reader makes of unusual files", () => {
  const r = (xml: string) => parseNdpa(xml).map((a) => [a.title, a.details, a.type, a.xNm, a.yNm]);
  const vs = (title: string, ann: string, details = "") => `<ndpviewstate><details>${details}</details><title>${title}</title>${ann}</ndpviewstate>`;
  const pin = '<annotation type="pin"><z>9</z><y>2</y><x>1</x></annotation>';
  const wrap = (s: string) => `<annotations>${s}</annotations>`;
  eq(r(wrap(vs("a", pin, "note"))), [["a", "note", "pin", 1, 2]], "found by name, in any order");
  eq(r(wrap(vs("a", "<annotation><x>1</x><y>2</y></annotation>"))), [["a", "", "pin", 1, 2]], "no type is a pin");
  eq(r(wrap(vs("out", pin + vs("in", pin)))), [["out", "", "pin", 1, 2], ["in", "", "pin", 1, 2]], "a viewstate inside another: each once, with its own title");
  eq(r(wrap(vs("a", `<annotation type="freehand"><x>1</x>${pts([0, 0], [4, 8])}</annotation>`))), [["a", "", "freehand", 2, 4]], "x without y: the middle of the points");
  eq(r(wrap(vs("a", '<annotation type="linearmeasure"><x1>1</x1></annotation>') + vs("b", '<annotation type="pin"><x>1</x><y>two</y></annotation>'))), [], "no readable place: skipped");
  const long = parseNdpa(wrap(vs("t".repeat(400), pin, "d".repeat(400))))[0];
  eq([long.title.length, long.details.length], [300, 300], "long texts are cut");
  eq(parseNdpa(wrap(vs("a", pin).repeat(201))).length, 200, "at most 200");
  let message = "";
  try {
    parseNdpa("<annotations>");
  } catch (e) {
    message = (e as Error).message;
  }
  eq(message, "Invalid annotation XML", "broken XML is refused");
});
