// Slide descriptions and link-only annotations: <svdescription> and <svlinkonly> in the .ndpa, links,
// what the view hides, and that MSG's reader (parseNdpa, Part 1 of lib/ndpa.ts, kept identical to MSG's
// by ndpa-oracle.test.ts) reads every file exactly as it would without them.
import { JSDOM } from "jsdom";
import { eq, ok, test } from "./harness";
import { annLink, loadNdpa, parseAnnLink, parseNdpa, serializeNdpa, SV_DESCRIPTION, SV_LINKONLY } from "../src/lib/ndpa";
import { concealedIds, makeAnnotation } from "../src/lib/annotations";
import { linkMarkdown, linkTarget } from "../src/lib/description";

(globalThis as { XMLSerializer?: unknown }).XMLSerializer ??= new JSDOM("").window.XMLSerializer;

const FILE = `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<annotations>
	<ndpviewstate id="1">
		<title>Q1</title>
		<details/>
		<coordformat>nanometers</coordformat>
		<lens>6.015852</lens>
		<x>4463083</x>
		<y>-343024</y>
		<z>0</z>
		<showtitle>1</showtitle>
		<showhistogram>0</showhistogram>
		<showlineprofile>0</showlineprofile>
		<annotation type="pin" displayname="AnnotatePin" color="#00ff00">
			<x>4602860</x>
			<y>-257548</y>
			<icon>pingreen</icon>
			<stricon>iconpingreen</stricon>
		</annotation>
	</ndpviewstate>
	<ndpviewstate id="2">
		<title>cortex</title>
		<details/>
		<annotation type="freehand" displayname="AnnotateFreehand" color="#0000ff">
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
					<y>1000</y>
				</point>
			</pointlist>
		</annotation>
	</ndpviewstate>
</annotations>

`;

const MD = "# Kidney\n\nFind the [glomerulus](#ann:1) & the *cortex* <here>.\n\n- one\n- two";
const msg = (xml: string) => JSON.stringify(parseNdpa(xml));

test("descriptions: written as the first child of <annotations>, read back exactly, invisible to MSG", () => {
  const { doc, items } = loadNdpa(FILE);
  eq(doc.description, "", "a file without one has no description");
  ok(serializeNdpa(doc, items, "") === FILE, "no description: the file is untouched");
  const out = serializeNdpa(doc, items, MD);
  ok(/^<\?xml[^>]*\?>\n<annotations>\n\t<svdescription>/.test(out), "first child of the root, indented like the rest");
  const back = loadNdpa(out);
  eq(back.doc.description, MD, "Markdown, line breaks, & and < survive");
  eq(back.items.length, items.length, "the annotations are all still there");
  eq(msg(out), msg(FILE), "MSG's reader sees exactly what it saw before");
  ok(serializeNdpa(back.doc, back.items, MD) === out, "unchanged description: saved back byte for byte");
  const edited = serializeNdpa(back.doc, back.items, "Short");
  eq(loadNdpa(edited).doc.description, "Short", "an edit replaces it");
  eq((edited.match(new RegExp(`<${SV_DESCRIPTION}`, "g")) ?? []).length, 1, "and there is still only one");
  ok(serializeNdpa(back.doc, back.items, "  \n") === FILE, "emptying it removes the element and gives back the original file");
});

test("descriptions: a description typed into a slide with no .ndpa makes a valid file", () => {
  const out = serializeNdpa(null, [], MD);
  const r = loadNdpa(out);
  eq(r.doc.description, MD, "read back");
  eq(r.items.length, 0, "no annotations");
  eq(parseNdpa(out).length, 0, "MSG finds no pins in it");
});

test("link-only: <svlinkonly> on an existing annotation is set, read and removed without touching anything else", () => {
  const { doc, items } = loadNdpa(FILE);
  const on = items.map((a) => (a.title === "Q1" ? { ...a, linkOnly: true } : a));
  const out = serializeNdpa(doc, on);
  const r = loadNdpa(out);
  eq(r.items.map((a) => !!a.linkOnly), [true, false], "read back on the right annotation");
  ok(/<annotation [\s\S]*?<\/annotation>\n\t\t<svlinkonly>1<\/svlinkonly>\n\t<\/ndpviewstate>/.test(out), "inside its ndpviewstate, after the annotation");
  eq(msg(out), msg(FILE), "MSG's reader still sees the same pin in the same place");
  ok(serializeNdpa(r.doc, r.items) === out, "unchanged: byte for byte");
  ok(serializeNdpa(r.doc, r.items.map((a) => ({ ...a, linkOnly: undefined }))) === FILE, "turned off: the original file again");
});

test("link-only: a new annotation is written with the flag, and MSG reads it like any pin", () => {
  const { doc, items } = loadNdpa(FILE);
  const pin = { ...makeAnnotation("pin", [{ x: 5, y: 6 }], { color: "#00ff00", items, doc }), linkOnly: true };
  const out = serializeNdpa(doc, [...items, pin], MD.replace("#ann:1", annLink(pin.ndpaId!)));
  const r = loadNdpa(out);
  const back = r.items.find((a) => a.ndpaId === pin.ndpaId);
  ok(!!back?.linkOnly, "read back as link-only");
  eq(parseNdpa(out).length, 3, "MSG counts it (students delete these before an exam)");
  eq(linkTarget(annLink(pin.ndpaId!), r.items)?.title, pin.title, "the description's link finds it after a reload");
});

test("link-only: our additions never use a name MSG's reader looks for below a viewstate", () => {
  // an extra <point> inside an annotation moves the place MSG reports (seen in the probe); titles are read
  // from the first <title> anywhere when there is no direct one
  const msgNames = ["point", "x", "y", "title", "details", "annotation", "ndpviewstate", "pointlist"];
  for (const n of [SV_DESCRIPTION, SV_LINKONLY]) ok(!msgNames.includes(n), `${n} is not one of MSG's element names`);
});

test("links: #ann:<id> syntax, and the Markdown the Link button writes", () => {
  eq(parseAnnLink("#ann:12"), 12, "an annotation link");
  eq(parseAnnLink(" #ann:3 "), 3, "spaces around it are fine");
  for (const h of ["#pin:7", "#area:7", "#Shape:7", "#annotation:7"]) eq(parseAnnLink(h), 7, `hand-written spelling ${h}`);
  for (const h of ["#ann:", "#ann:x", "https://example.com", "#ann:1:2", "other.md#ann:1"]) eq(parseAnnLink(h), null, `not one: ${h}`);
  const a = { title: "Glom", kind: "pin" as const, ndpaId: 4 };
  eq(linkMarkdown("the [renal] corpuscle", a), "[the renal corpuscle](#ann:4)", "selected words; brackets dropped");
  eq(linkMarkdown("  ", a), "[Glom](#ann:4)", "no selection: the annotation's title");
  eq(linkMarkdown("", { ...a, title: "" }), "[Pin](#ann:4)", "no title either: its kind");
  eq(linkMarkdown("x", { ...a, ndpaId: null }), null, "an annotation without an id can't be linked");
});

test("view: link-only annotations are left out until revealed or shown for editing", () => {
  const list = [{ id: "a" }, { id: "b", linkOnly: true }, { id: "c", linkOnly: true }];
  eq(concealedIds(list, { hidden: [], revealed: [], showLinkOnly: false }), ["b", "c"], "hidden until a link reveals them");
  eq(concealedIds(list, { hidden: ["a"], revealed: ["b"], showLinkOnly: false }), ["a", "c"], "a followed link shows just that one");
  eq(concealedIds(list, { hidden: ["a"], revealed: [], showLinkOnly: true }), ["a"], "while editing: all shown (the eye still hides)");
});
