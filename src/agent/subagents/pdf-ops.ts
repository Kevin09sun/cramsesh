import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { documentToMarkdown, type PdfPage } from "./pdf-markdown.ts";

/**
 * PDF plumbing for the pdf-reader sub-agent — sources v0 (2026-09): Node
 * ports of the four pdf-reader skill scripts (pdf_info / pdf_extract /
 * pdf_search / pdf_render), on the user-chosen hybrid stack:
 *
 * - TEXT (info / extract / search): pdfjs-dist — pure JS, no native deps.
 *   extract and search read pdf-markdown's Markdown, so words and lines
 *   survive (the raw text items glued "lecture" + "Plants").
 * - RENDER: subagents/headless.ts uses the same pdfjs engine with
 *   @napi-rs/canvas (Skia), in-process — no browser needed.
 *
 * Doctrine (the skill's reading strategy, mirrored in the sub-agent's system
 * prompt): triage with pdf_info FIRST, then size-based strategy — short PDFs
 * render all pages, medium render flagged (math/image-heavy) pages, long
 * ones search for targeted lookups before reading anything at length.
 *
 * These are pure library functions — no model in sight. The pdf-reader
 * agent (pdf-reader.ts) drives them through its own tool loop.
 */

export interface PdfPageInfo {
	page: number;
	text_length: number;
	image_count: number;
	/** Fraction of math-flavored chars — the render-this-page signal (port
	 *  of the skill's unicode-range density heuristic). */
	math_density: number;
}

export interface PdfInfo {
	path: string;
	page_count: number;
	/** Mean chars/page — the size class the strategy branches on. */
	mean_text_length: number;
	pages: PdfPageInfo[];
}

/** Load the legacy pdfjs build (runs headless in plain node, no worker). */
async function loadPdfjs() {
	const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
	return pdfjs;
}

/** Standard-font data dir (live-smoke finding 2026-09-19: without it pdfjs
 *  warns and falls back on non-embedded standard fonts — Helvetica, Times…).
 *  The node side takes a plain filesystem path, shared by text and rendering.
 *  pdfjs checks endsWith("/") even on Windows: use a literal trailing slash,
 *  NOT path.sep ("\\" on Windows). Node fs accepts this path on every OS. */
export function standardFontsDir(): string {
	return path.join(pdfjsDistDir(), "standard_fonts") + "/";
}

function pdfjsDistDir(): string {
	return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "node_modules", "pdfjs-dist");
}

/** The scanned-picture decoders (JBIG2 and CCITT fax, JPEG 2000), read by
 *  the node side like the standard fonts: plain path, literal trailing slash. */
function pdfjsWasmDir(): string {
	return path.join(pdfjsDistDir(), "wasm") + "/";
}

async function openDocument(filePath: string) {
	return openPdfDocument(new Uint8Array(await fs.readFile(filePath)));
}

type Pdfjs = Awaited<ReturnType<typeof loadPdfjs>>;

function documentOptions(data: Uint8Array) {
	// verbosity 0 = errors only.
	return { data, standardFontDataUrl: standardFontsDir(), wasmUrl: pdfjsWasmDir(), verbosity: 0 };
}

/** pdfjs fetches each picture decoder once per process, over a channel it
 *  keeps for every document: the most recently opened one. If that document
 *  is closed before the fetch is answered, the picture's page waits forever
 *  (a test plan sat on "Reading your materials" for good, 2026-12-17). So the
 *  decoders are fetched first, on a document of our own that stays open
 *  until both arrive; later documents reuse them and never ask. */
let decodersLoaded: Promise<void> | undefined;

async function loadPictureDecoders(pdfjs: Pdfjs): Promise<void> {
	let task: ReturnType<Pdfjs["getDocument"]> | undefined;
	try {
		task = pdfjs.getDocument(documentOptions(decoderWarmupPdf()));
		const doc = await task.promise;
		const page = await doc.getPage(1);
		const { createCanvas } = await import("@napi-rs/canvas");
		const canvas = createCanvas(8, 8);
		// Drawing waits for every picture on the page, so both decoders have
		// been fetched (and the dummy pictures refused) once it is done.
		await page.render({
			canvasContext: canvas.getContext("2d") as unknown as CanvasRenderingContext2D,
			canvas: canvas as unknown as HTMLCanvasElement,
			viewport: page.getViewport({ scale: 1 }),
		}).promise;
	} catch {
		// A failed warm-up only means pictures may not decode later.
	} finally {
		await task?.destroy().catch(() => {});
	}
}

/** One 8×8 pt page drawing a fax picture and a JPEG 2000 picture: just
 *  enough of each for pdfjs to fetch its decoder. */
function decoderWarmupPdf(): Uint8Array {
	const fax = Buffer.from([0xff, 0x00, 0x10, 0x01]);
	// A JPEG 2000 codestream start and size marker (8×8, one component).
	const jpx = Buffer.from("ff4fff51002900000000000800000008000000000000000000000008000000080000000000000000000107010100", "hex");
	const content = "q 8 0 0 8 0 0 cm /Fax Do /Jpx Do Q\n";
	const image = (filter: string, extra: string, body: Buffer) => ({
		head: `<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray ${extra} /Filter /${filter} /Length ${body.length} >>\nstream\n`,
		body,
	});
	const objects: Array<string | { head: string; body: Buffer }> = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 8 8] /Resources << /XObject << /Fax 5 0 R /Jpx 6 0 R >> >> /Contents 4 0 R >>",
		`<< /Length ${content.length} >>\nstream\n${content}endstream`,
		image("CCITTFaxDecode", "/BitsPerComponent 1 /DecodeParms << /K -1 /Columns 8 /Rows 8 >>", fax),
		image("JPXDecode", "/BitsPerComponent 8", jpx),
	];
	const parts: Buffer[] = [];
	let length = 0;
	const push = (chunk: string | Buffer): void => {
		const buffer = typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk;
		parts.push(buffer);
		length += buffer.length;
	};
	push("%PDF-1.7\n");
	const offsets: number[] = [];
	for (const [index, object] of objects.entries()) {
		offsets.push(length);
		push(`${index + 1} 0 obj\n`);
		if (typeof object === "string") push(object);
		else {
			push(object.head);
			push(object.body);
			push("\nendstream");
		}
		push("\nendobj\n");
	}
	const xref = length;
	push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
	for (const offset of offsets) push(`${String(offset).padStart(10, "0")} 00000 n \n`);
	push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
	return new Uint8Array(Buffer.concat(parts));
}

/** Open a PDF with pdfjs. Every pdfjs document in this process must be
 *  opened here (tests/pdf-scanned-images.test.ts enforces it): the first
 *  call fetches the picture decoders before any document is open (see
 *  loadPictureDecoders). The legacy build in plain node runs on a
 *  main-thread fake worker (no workerSrc needed); teardown is the loading
 *  task's destroy(). */
export async function openPdfDocument(data: Uint8Array) {
	const pdfjs = await loadPdfjs();
	await (decodersLoaded ??= loadPictureDecoders(pdfjs));
	const task = pdfjs.getDocument(documentOptions(data));
	return { doc: await task.promise, task };
}

/** Concatenate a page's text items into a body string. */
function itemsToText(items: unknown[]): string {
	let out = "";
	for (const it of items) {
		if (it && typeof it === "object" && "str" in (it as Record<string, unknown>)) {
			const str = (it as { str?: unknown }).str;
			if (typeof str === "string") out += str;
		}
	}
	return out;
}

/** Math-flavored char fraction — the skill's heuristic, verbatim ranges. */
function mathDensity(text: string): number {
	let mathChars = 0;
	for (const c of text) {
		const code = c.codePointAt(0)!;
		if (
			(code >= 0x2200 && code <= 0x22ff) || // Mathematical Operators
			(code >= 0x2100 && code <= 0x214f) || // Letterlike Symbols
			(code >= 0x2190 && code <= 0x21ff) || // Arrows
			(code >= 0x27c0 && code <= 0x27ef) || // Misc Mathematical Symbols-A
			(code >= 0x2980 && code <= 0x29ff) || // Misc Mathematical Symbols-B
			(code >= 0x2a00 && code <= 0x2aff) || // Supplemental Mathematical Operators
			(code >= 0x0370 && code <= 0x03ff) || // Greek
			(code >= 0x1d400 && code <= 0x1d7ff) || // Mathematical Alphanumeric Symbols
			"∫∑∏√∂∇∞≈≠≤≥±×÷∈∉⊂⊃∪∩∧∨¬∀∃∅".includes(c)
		) {
			mathChars++;
		}
	}
	return mathChars / Math.max(text.length, 1);
}

/** Cheap validity probe: getDocument resolves only for parseable PDFs —
 *  no page walk, no text extraction (unlike pdfInfo). The reader's upfront
 *  unreadable-source gate; garbage files throw pdfjs's precise error. */
export async function pdfProbe(filePath: string): Promise<void> {
	const { task } = await openDocument(filePath);
	await task.destroy();
}

/** The page count alone — same open as pdfInfo, but no page walk and no
 *  text extraction. The AP extract cap's cheap gate on long documents. */
export async function pdfPageCount(filePath: string): Promise<number> {
	const { doc, task } = await openDocument(filePath);
	try {
		return doc.numPages;
	} finally {
		await task.destroy();
	}
}

/** pdf_info: page count + per-page triage signals. ALWAYS run first. */
export async function pdfInfo(filePath: string): Promise<PdfInfo> {
	const pdfjs = await loadPdfjs(); // OPS constant for the operator-list scan
	const { doc, task } = await openDocument(filePath);
	try {
		const pages: PdfPageInfo[] = [];
		let totalText = 0;
		for (let i = 1; i <= doc.numPages; i++) {
			const page = await doc.getPage(i);
			const content = await page.getTextContent();
			const text = itemsToText(content.items as unknown[]);
			// count page images: paintImageXObject ops in the operator list
			const ops = await page.getOperatorList();
			let imageCount = 0;
			for (const fn of ops.fnArray) {
				if (fn === pdfjs.OPS.paintImageXObject) imageCount++;
			}
			totalText += text.length;
			pages.push({
				page: i,
				text_length: text.length,
				image_count: imageCount,
				math_density: Math.round(mathDensity(text) * 10000) / 10000,
			});
		}
		return {
			path: filePath,
			page_count: doc.numPages,
			mean_text_length: Math.round(totalText / Math.max(doc.numPages, 1)),
			pages,
		};
	} finally {
		// Every openDocument opens a pdfjs loading task; without destroy() the
		// worker/document leaks across a long sweep.
		await task.destroy();
	}
}

/** Parse 'all' | '1-5' | '1,3,7' | '3' into a sorted 1-indexed page list. */
export function parsePageSpec(spec: string, total: number): number[] {
	const trimmed = spec.trim().toLowerCase();
	if (trimmed === "all") return Array.from({ length: total }, (_, i) => i + 1);
	const pages = new Set<number>();
	for (const part of spec.split(",")) {
		const p = part.trim();
		if (!p) continue;
		if (p.includes("-")) {
			const [startRaw, endRaw] = p.split("-", 2) as [string, string];
			const start = Math.max(1, parseInt(startRaw, 10));
			const end = Math.min(total, parseInt(endRaw, 10));
			for (let pg = start; pg <= end; pg++) pages.add(pg);
		} else {
			const pg = parseInt(p, 10);
			if (pg >= 1 && pg <= total) pages.add(pg);
		}
	}
	return [...pages].sort((a, b) => a - b);
}

export type PdfConversion =
	| { kind: "converted"; pages: PdfPage[] }
	| { kind: "too-long"; pageCount: number }
	/** Broken, encrypted, or not a PDF at all: pdfjs could not read it. */
	| { kind: "unreadable" };

/** An uploaded PDF's pages as Markdown (the notes import's door). The page
 *  cap is checked before any page is read. */
export async function convertPdf(data: Uint8Array, maxPages: number): Promise<PdfConversion> {
	let opened: Awaited<ReturnType<typeof openPdfDocument>>;
	try {
		opened = await openPdfDocument(data);
	} catch {
		return { kind: "unreadable" };
	}
	try {
		if (opened.doc.numPages > maxPages) return { kind: "too-long", pageCount: opened.doc.numPages };
		return { kind: "converted", pages: await documentToMarkdown(opened.doc) };
	} catch {
		return { kind: "unreadable" };
	} finally {
		await opened.task.destroy();
	}
}

/** A page's Markdown, or "" for a page with no text (the agent renders those). */
function pageMarkdown(page: PdfPage): string {
	return page.kind === "text" ? page.markdown : "";
}

/** pdf_extract: Markdown of the requested pages, `--- Page N ---` headed. */
export async function pdfExtract(filePath: string, pageSpec: string): Promise<string> {
	const { doc, task } = await openDocument(filePath);
	try {
		const pages = parsePageSpec(pageSpec, doc.numPages);
		if (pages.length === 0) return "No pages selected — page spec matched nothing.";
		const converted = await documentToMarkdown(doc, pages);
		return converted.map((page) => `--- Page ${page.number} ---\n${pageMarkdown(page)}`).join("\n");
	} finally {
		await task.destroy();
	}
}

export interface PdfSearchHit {
	page: number;
	line: number;
	/** contextLines around the hit, `>>>` marking the hit line. */
	context: string;
}

/** pdf_search: keyword/regex across all pages with context lines.
 *  pageTexts rides along so the agent can extract a hit's full page without
 *  a second pass (the skill pipelines `search → extract` the same way). */
export async function pdfSearch(
	filePath: string,
	query: string,
	opts?: { contextLines?: number; literal?: boolean },
): Promise<{ hits: PdfSearchHit[]; pageTexts: Map<number, string> }> {
	const contextLines = opts?.contextLines ?? 3;
	const { doc, task } = await openDocument(filePath);
	try {
		let pattern: RegExp;
		if (opts?.literal) {
			pattern = new RegExp(escapeRegex(query), "i");
		} else {
			try {
				pattern = new RegExp(query, "i");
			} catch (err) {
				throw new Error(`Invalid regex: ${(err as Error).message}`);
			}
		}
		const hits: PdfSearchHit[] = [];
		const pageTexts = new Map<number, string>();
		for (const page of await documentToMarkdown(doc)) {
			const i = page.number;
			const text = pageMarkdown(page);
			pageTexts.set(i, text);
			const lines = text.split("\n");
			for (let ln = 0; ln < lines.length; ln++) {
				if (!pattern.test(lines[ln]!)) continue;
				const start = Math.max(0, ln - contextLines);
				const end = Math.min(lines.length, ln + contextLines + 1);
				const context = lines
					.slice(start, end)
					.map((l, j) => `${start + j === ln ? ">>>" : "   "} ${l}`)
					.join("\n");
				hits.push({ page: i, line: ln + 1, context });
			}
		}
		return { hits, pageTexts };
	} finally {
		await task.destroy();
	}
}

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Where rendered pages land (mirrors the skill's /tmp convention). */
export function renderDir(filePath: string): string {
	// FNV-1a short hash of the absolute path — stable per file, no deps.
	const abs = path.resolve(filePath);
	let h = 0x811c9dc5;
	for (let i = 0; i < abs.length; i++) {
		h ^= abs.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return path.join("/tmp", `lh-pdf-${h.toString(16).padStart(8, "0")}`);
}