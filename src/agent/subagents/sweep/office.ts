import * as path from "node:path";
import JSZip from "jszip";
import mammoth from "mammoth";
import TurndownService from "turndown";
import WordExtractor from "word-extractor";

/**
 * Office-file plumbing for the test-material sweep (Task 4).
 *
 * Both formats are ZIP + XML. PowerPoint gets a small hand parser (slide
 * order from presentation.xml, text from `a:t` runs, notes and embedded
 * images from the slide relationships); Word goes through mammoth, whose
 * HTML is converted to Markdown with turndown (already a dependency).
 * OpenDocument text (.odt) is the same ZIP + XML shape, read directly from
 * content.xml: headings, paragraphs, list items and tables, plus the
 * pictures they reference. Legacy binary Word (.doc) goes through
 * word-extractor (MIT), a pure-JS OLE reader — text only: the format's
 * pictures are not pulled out, which the sweep accepts. No external install —
 * nothing here shells out.
 */

export interface OfficeImage {
	data: Buffer;
	mime: string;
}

export interface PptxSlide {
	slide: number;
	text: string;
	notes: string;
	images: OfficeImage[];
}

const IMAGE_MIME: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	bmp: "image/bmp",
	svg: "image/svg+xml",
	emf: "image/x-emf",
	wmf: "image/x-wmf",
};

/** MIME for a media part by extension; unknown parts stay honest. */
export function mimeForImage(name: string): string {
	return IMAGE_MIME[path.extname(name).toLowerCase().slice(1)] ?? "application/octet-stream";
}

function attr(tag: string, name: string): string | undefined {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*"([^"]*)"`, "i").exec(tag);
	return match?.[1];
}

function decodeXml(text: string): string {
	return text
		.replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
		.replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}

/** DrawingML text. Runs inside one `a:p` are one line of text — a word may be
 *  split across runs by spell-check/formatting, so concatenate them with NO
 *  separator. Paragraphs are separated by newlines. */
function drawingText(xml: string): string {
	const paragraphs: string[] = [];
	for (const paragraph of xml.matchAll(/<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/g)) {
		let text = "";
		for (const run of paragraph[1]!.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)) {
			text += decodeXml(run[1]!);
		}
		if (text) paragraphs.push(text);
	}
	if (paragraphs.length) return paragraphs.join("\n").trim();
	// `a:t` outside any paragraph (defensive for nonstandard producers).
	const runs: string[] = [];
	for (const match of xml.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)) {
		runs.push(decodeXml(match[1]!));
	}
	return runs.join("").trim();
}

async function readPart(zip: JSZip, name: string): Promise<string> {
	const file = zip.file(name);
	return file ? file.async("string") : "";
}

/** OOXML relationship targets are relative to the part's directory; some
 *  producers write absolute part names. Always forward slashes. */
function resolvePart(baseDir: string, target: string): string {
	const clean = target.replace(/\\/g, "/");
	if (clean.startsWith("/")) return clean.slice(1);
	return path.posix.normalize(path.posix.join(baseDir, clean));
}

function slideNumber(name: string): number {
	const match = /slide(\d+)\.xml$/.exec(name);
	return match ? Number(match[1]) : 0;
}

function slideRelsPath(slidePath: string): string {
	return `ppt/slides/_rels/${path.posix.basename(slidePath)}.rels`;
}

function slideFiles(zip: JSZip): string[] {
	return Object.keys(zip.files)
		.filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
		.sort((a, b) => slideNumber(a) - slideNumber(b));
}

/** Presentation-order slide parts: presentation.xml's sldIdLst resolved
 *  through its relationship map. Any slide part the list does not resolve
 *  (missing rId, dangling target) is appended in filename order rather than
 *  silently dropped. */
async function orderedSlides(zip: JSZip): Promise<string[]> {
	const presentation = await readPart(zip, "ppt/presentation.xml");
	const rels = await readPart(zip, "ppt/_rels/presentation.xml.rels");
	const relMap = new Map<string, string>();
	for (const match of rels.matchAll(/<Relationship\b[^>]*>/g)) {
		const id = attr(match[0]!, "Id");
		const target = attr(match[0]!, "Target");
		if (id && target) relMap.set(id, resolvePart("ppt", target));
	}
	const order: string[] = [];
	const seen = new Set<string>();
	const list = /<p:sldIdLst>([\s\S]*?)<\/p:sldIdLst>/.exec(presentation)?.[1] ?? "";
	for (const match of list.matchAll(/<p:sldId\b[^>]*>/g)) {
		const rid = attr(match[0]!, "r:id");
		const target = rid ? relMap.get(rid) : undefined;
		if (target && zip.file(target) && !seen.has(target)) {
			order.push(target);
			seen.add(target);
		}
	}
	for (const name of slideFiles(zip)) {
		if (!seen.has(name)) order.push(name);
	}
	return order;
}

async function notesFor(zip: JSZip, slidePath: string): Promise<string> {
	const rels = await readPart(zip, slideRelsPath(slidePath));
	let notesPath: string | undefined;
	for (const match of rels.matchAll(/<Relationship\b[^>]*>/g)) {
		const type = attr(match[0]!, "Type") ?? "";
		const target = attr(match[0]!, "Target");
		if (type.endsWith("/notesSlide") && target) {
			notesPath = resolvePart(path.posix.dirname(slidePath), target);
		}
	}
	notesPath ??= `ppt/notesSlides/notesSlide${slideNumber(slidePath)}.xml`;
	return drawingText(await readPart(zip, notesPath));
}

async function imagesFor(zip: JSZip, slidePath: string): Promise<OfficeImage[]> {
	const rels = await readPart(zip, slideRelsPath(slidePath));
	const images: OfficeImage[] = [];
	for (const match of rels.matchAll(/<Relationship\b[^>]*>/g)) {
		const type = attr(match[0]!, "Type") ?? "";
		const target = attr(match[0]!, "Target");
		if (!target || !type.endsWith("/image")) continue;
		const part = resolvePart(path.posix.dirname(slidePath), target);
		const data = await zip.file(part)?.async("nodebuffer");
		if (data) images.push({ data, mime: mimeForImage(part) });
	}
	return images;
}

export async function pptxSlides(bytes: Uint8Array): Promise<PptxSlide[]> {
	const zip = await JSZip.loadAsync(bytes);
	const slides: PptxSlide[] = [];
	for (const [index, slidePath] of (await orderedSlides(zip)).entries()) {
		slides.push({
			slide: index + 1,
			text: drawingText(await readPart(zip, slidePath)),
			notes: await notesFor(zip, slidePath),
			images: await imagesFor(zip, slidePath),
		});
	}
	return slides;
}

export async function docxContent(bytes: Uint8Array): Promise<{ markdown: string; images: OfficeImage[] }> {
	const images: OfficeImage[] = [];
	const converted = await mammoth.convertToHtml(
		{ buffer: Buffer.from(bytes) },
		{
			convertImage: mammoth.images.imgElement(async (image) => {
				images.push({ data: await image.readAsBuffer(), mime: image.contentType });
				return { src: "" };
			}),
		},
	);
	const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
	return { markdown: turndown.turndown(converted.value).trim(), images };
}
// ─── OpenDocument text (.odt) ──────────────────────────────────────────────

/** Inline ODF text: whitespace elements expanded, every markup tag dropped.
 *  Entities are decoded last, so text that looks like markup stays text. */
function odtInline(fragment: string): string {
	return decodeXml(
		fragment
			.replace(/<text:s\b[^>]*\/>/g, (tag) => " ".repeat(Math.max(1, Number(attr(tag, "text:c") ?? 1))))
			.replace(/<text:tab\b[^>]*\/>/g, "\t")
			.replace(/<text:line-break\b[^>]*\/>/g, "\n")
			.replace(/<[^>]+>/g, ""),
	);
}

/** One table cell as one line: its paragraphs joined by a space. */
function odtCellText(xml: string): string {
	const paragraphs: string[] = [];
	for (const match of xml.matchAll(/<text:(?:h|p)\b[^>]*>([\s\S]*?)<\/text:(?:h|p)>/g)) {
		paragraphs.push(odtInline(match[1]!));
	}
	const text = paragraphs.length ? paragraphs.join(" ") : odtInline(xml);
	return text.replace(/\s+/g, " ").trim();
}

/** A Markdown table: the first row is the header row. */
function odtTableMarkdown(table: string): string {
	const rows: string[][] = [];
	for (const row of table.matchAll(/<table:table-row\b[^>]*>([\s\S]*?)<\/table:table-row>/g)) {
		const cells: string[] = [];
		for (const cell of row[1]!.matchAll(/<table:table-cell\b[^>]*>([\s\S]*?)<\/table:table-cell>/g)) {
			cells.push(odtCellText(cell[1]!));
		}
		if (cells.some((cell) => cell.length > 0)) rows.push(cells);
	}
	if (!rows.length) return "";
	const width = Math.max(...rows.map((row) => row.length));
	const line = (cells: string[]): string =>
		`| ${Array.from({ length: width }, (_, index) => cells[index] ?? "").join(" | ")} |`;
	return [line(rows[0]!), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`, ...rows.slice(1).map(line)].join("\n");
}

/** The office:text body as Markdown: headings, paragraphs, list items and
 *  tables, in document order. Footnote and comment bodies nest paragraphs
 *  inside a paragraph and are dropped so the host paragraph stays whole. */
function odtMarkdown(body: string): string {
	const clean = body
		.replace(/<text:note\b[\s\S]*?<\/text:note>/g, "")
		.replace(/<office:annotation\b[\s\S]*?<\/office:annotation>/g, "");
	// Tables are masked as their own paragraph so document order survives.
	const tables: string[] = [];
	const withoutTables = clean.replace(/<table:table\b[^>]*>[\s\S]*?<\/table:table>/g, (table) => {
		const markdown = odtTableMarkdown(table);
		if (!markdown) return "";
		tables.push(markdown);
		return `<text:p>\u0000TABLE${tables.length - 1}\u0000</text:p>`;
	});
	const listRanges: Array<[number, number]> = [];
	for (const match of withoutTables.matchAll(/<text:list\b[^>]*>[\s\S]*?<\/text:list>/g)) {
		const start = match.index ?? 0;
		listRanges.push([start, start + match[0].length]);
	}
	const inList = (index: number): boolean => listRanges.some(([start, end]) => index >= start && index < end);
	const blocks: string[] = [];
	for (const match of withoutTables.matchAll(/<text:([hp])\b([^>]*)>([\s\S]*?)<\/text:\1>/g)) {
		const text = odtInline(match[3]!).trim();
		if (!text) continue;
		if (match[1] === "h") {
			const level = Math.min(6, Math.max(1, Number(attr(match[2]!, "text:outline-level") ?? 1) || 1));
			blocks.push(`${"#".repeat(level)} ${text}`);
		} else if (inList(match.index ?? 0)) {
			blocks.push(`- ${text}`);
		} else {
			blocks.push(text);
		}
	}
	return blocks
		.join("\n\n")
		.replace(/\u0000TABLE(\d+)\u0000/g, (_, index: string) => tables[Number(index)] ?? "")
		.trim();
}

export async function odtContent(bytes: Uint8Array): Promise<{ markdown: string; images: OfficeImage[] }> {
	const zip = await JSZip.loadAsync(bytes);
	const xml = await readPart(zip, "content.xml");
	const body = /<office:text(?:\s[^>]*)?>([\s\S]*)<\/office:text>/.exec(xml)?.[1] ?? xml;
	const markdown = odtMarkdown(body);
	const referenced = new Set<string>();
	for (const match of xml.matchAll(/(?:xlink:)?href\s*=\s*"([^"]+)"/g)) {
		const target = match[1]!.replace(/^\.\//, "");
		if (/^Pictures\//i.test(target)) referenced.add(target);
	}
	const parts = referenced.size
		? [...referenced]
		: Object.keys(zip.files).filter((name) => /^Pictures\/./i.test(name) && !zip.file(name)?.dir);
	const images: OfficeImage[] = [];
	for (const part of parts) {
		const data = await zip.file(part)?.async("nodebuffer");
		if (data) images.push({ data, mime: mimeForImage(part) });
	}
	return { markdown, images };
}
// ─── Legacy binary Word (.doc) ─────────────────────────────────────────────

/** The .doc text stream as Markdown. word-extractor has already turned a
 *  paragraph mark into a newline and a table cell mark into a tab, so a line
 *  with tabs is a table row: its tabs become column separators and adjacent
 *  rows stay on consecutive lines. Every other line is a paragraph of its
 *  own. Text only — the format's pictures are not extracted. */
export function docMarkdown(body: string): string {
	const lines = body.replace(/\r\n?/g, "\n").split("\n").map((raw) => {
		const cells = raw.split("\t");
		while (cells.length > 1 && cells[cells.length - 1]!.trim() === "") cells.pop();
		return cells.map((cell) => cell.trim()).join(" | ");
	});
	const out: string[] = [];
	let previousTable = false;
	for (const line of lines) {
		const table = line.includes(" | ");
		if (!line) {
			if (out.length && out[out.length - 1] !== "") out.push("");
			previousTable = false;
			continue;
		}
		// Table rows follow each other directly; anything else is its own
		// paragraph with a blank line before it.
		if (previousTable && table) out.push(line);
		else {
			if (out.length && out[out.length - 1] !== "") out.push("");
			out.push(line);
		}
		previousTable = table;
	}
	return out.join("\n").trim();
}

export async function docContent(bytes: Uint8Array): Promise<{ markdown: string; images: OfficeImage[] }> {
	const document = await new WordExtractor().extract(Buffer.from(bytes));
	return { markdown: docMarkdown(document.getBody()), images: [] };
}
