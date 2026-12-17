import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { walkFiles } from "../../tools/fs-shared.ts";
import { getHeadless } from "../headless.ts";
import { pdfExtract, pdfInfo, type PdfPageInfo } from "../pdf-ops.ts";
import { docContent, docxContent, mimeForImage, odtContent, pptxSlides, type OfficeImage } from "./office.ts";
import { withVisionSlot } from "./vision-slots.ts";

/**
 * Test-material sweep, stage 1 (Task 4): enumerate a learner's materials
 * folder and transcribe every supported file to Markdown carrying
 * `<!-- source: … -->` markers. Vision descriptions come from the injected
 * `describe` callback (wired to the vision model by a later task), so this
 * module holds no model call of its own.
 *
 * Failures never escape `transcribeFile` except on abort: a whole file that
 * cannot be read becomes one `unreadable` entry with a reason, and a failed
 * vision call records `(vision failed)` while keeping the page's text.
 */

const TEXT_EXTENSIONS = new Set([".md", ".markdown", ".txt"]);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);

export const SWEEP_EXTENSIONS: ReadonlySet<string> = new Set([
	".pdf",
	".pptx",
	".docx",
	".doc",
	".odt",
	...TEXT_EXTENSIONS,
	...IMAGE_EXTENSIONS,
]);

export interface SweepFile {
	rel: string;
	abs: string;
	ext: string;
	hash: string;
}

export type Describe = (
	images: Array<{ png: Buffer; mime: string }>,
	hint: string,
) => Promise<string>;

export interface Transcript {
	rel: string;
	markdown: string;
	pages: number;
	visionPages: number;
	unreadable: string[];
}

export interface TranscribeDeps {
	describe: Describe;
	signal?: AbortSignal;
	onActivity?: (line: string) => void;
	/** False when no vision reader is configured (the orchestrator's default
	 *  reader throws on every call): vision pages are reported failed without
	 *  rendering anything. Omitted = true. */
	hasReader?: boolean;
	/** Only the text is wanted (the browsing agent checking a document): a PDF
	 *  is read in one text pass, without the per-page picture scan. */
	textOnly?: boolean;
	/** Test seam for the pdfjs plumbing, so a test can count the single
	 *  full-document extraction. Production uses pdfInfo/pdfExtract. */
	pdf?: { info: typeof pdfInfo; extract: typeof pdfExtract };
}

/** Exact routing rule: a page also goes to vision when it has any image,
 *  is math-heavy, or carries too little text to stand on its own. */
export function needsVision(page: PdfPageInfo): boolean {
	return page.image_count > 0 || page.math_density >= 0.15 || page.text_length < 200;
}

const VISION_HINT =
	"Describe this material faithfully: figures, diagrams, tables and pictures — " +
	"include labels, axes, captions and values, and keep the reading order. " +
	"If it is a scanned page, transcribe the text instead of summarizing it.";

const DPI = 150;
/** Pages per renderPdfPages call: one Skia render pass per batch, not per
 *  page — a 300-page PDF means ~38 renders, not 300. Descriptions themselves
 *  are bounded process-wide by the shared vision pool (vision-slots.ts), not
 *  per batch or per file. */
const VISION_BATCH = 8;
/** A picture smaller than 64×64 cannot carry test content (an icon, emoji or
 *  a decorative rule); its description is not worth a model call. */
const ICON_AREA = 64 * 64;

interface PixelSize {
	width: number;
	height: number;
}

/** Width/height from an image header, or null when the format does not say
 *  (EMF/WMF/SVG and friends): only a size we can read is evidence of a
 *  decorative picture, so unknown formats are always described. */
function pixelSize(bytes: Buffer): PixelSize | null {
	// PNG: 8-byte signature, then IHDR's width/height at 16/20.
	if (bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47) {
		return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
	}
	// GIF: logical screen descriptor.
	if (bytes.length >= 10 && bytes.toString("ascii", 0, 3) === "GIF") {
		return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
	}
	// BMP: 32-bit width/height (a negative height is a top-down bitmap).
	if (bytes.length >= 26 && bytes.toString("ascii", 0, 2) === "BM") {
		return { width: Math.abs(bytes.readInt32LE(18)), height: Math.abs(bytes.readInt32LE(22)) };
	}
	// WEBP: VP8X says the canvas, VP8/VP8L say the frame.
	if (bytes.length >= 30 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
		const chunk = bytes.toString("ascii", 12, 16);
		if (chunk === "VP8X") {
			return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
		}
		if (chunk === "VP8L" && bytes[20] === 0x2f) {
			const bits = bytes.readUInt32LE(21);
			return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
		}
		if (chunk === "VP8 " && bytes.length >= 30 && bytes.readUIntBE(23, 3) === 0x9d012a) {
			return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
		}
	}
	// JPEG: walk the marker segments to the first frame header (SOF).
	if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
		let offset = 2;
		while (offset + 9 < bytes.length) {
			if (bytes[offset] !== 0xff) {
				offset++;
				continue;
			}
			let marker = bytes[offset + 1]!;
			while (marker === 0xff && offset + 2 < bytes.length) marker = bytes[++offset + 1]!;
			// Standalone markers carry no length.
			if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
				offset += 2;
				continue;
			}
			const length = bytes.readUInt16BE(offset + 2);
			if (length < 2) return null;
			const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
			if (isFrame) {
				if (offset + 9 >= bytes.length) return null;
				return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
			}
			offset += 2 + length;
		}
	}
	return null;
}

/** The pictures in a document worth a vision call: exact repeats of an image
 *  already sent are dropped (a header logo repeated on every page costs one
 *  description, not twenty) and icon-sized pictures are skipped. `seen`
 *  carries across a deck's slides; pass a fresh set per document. */
export function contentPictures(images: readonly OfficeImage[], seen: Set<string> = new Set()): OfficeImage[] {
	const kept: OfficeImage[] = [];
	for (const image of images) {
		const hash = createHash("sha256").update(image.data).digest("hex");
		if (seen.has(hash)) continue;
		seen.add(hash);
		const size = pixelSize(image.data);
		if (size && size.width * size.height < ICON_AREA) continue;
		kept.push(image);
	}
	return kept;
}

function marker(rel: string, unit?: string): string {
	return unit ? `<!-- source: ${rel} ${unit} -->` : `<!-- source: ${rel} -->`;
}

function reasonOf(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const flat = message.replace(/\s+/g, " ").trim();
	if (!flat) return "unknown error";
	return flat.length > 200 ? `${flat.slice(0, 197)}…` : flat;
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
	}
}

function failed(file: SweepFile, error: unknown, signal?: AbortSignal): Transcript {
	if (signal?.aborted) throw error;
	return {
		rel: file.rel,
		markdown: "",
		pages: 0,
		visionPages: 0,
		unreadable: [`${file.rel} (${reasonOf(error)})`],
	};
}


/** pdfExtract prefixes each page with `--- Page N ---`; split one full-document
 *  extraction back into page texts (I5: one parse per file, not one per page). */
function splitExtractedPages(text: string): Map<number, string> {
	const pages = new Map<number, string>();
	const header = /^--- Page (\d+) ---$/gm;
	const matches = [...text.matchAll(header)];
	for (let index = 0; index < matches.length; index++) {
		const match = matches[index]!;
		const number = Number(match[1]);
		const start = (match.index ?? 0) + match[0].length;
		const end = index + 1 < matches.length ? (matches[index + 1]!.index ?? text.length) : text.length;
		pages.set(number, text.slice(start, end).replace(/^\n/, ""));
	}
	return pages;
}

/** Describe each vision page with the bounded pool, rendering in page
 *  batches. A failed batch (or a batch entry with no image) is per-page
 *  "no description" — the same outcome as a failed describe call. */
async function describeVisionPages(
	file: SweepFile,
	targets: PdfPageInfo[],
	totalPages: number,
	deps: TranscribeDeps,
): Promise<Array<{ page: number; description: string | null }>> {
	const outcomes: Array<{ page: number; description: string | null }> = [];
	for (let start = 0; start < targets.length; start += VISION_BATCH) {
		throwIfAborted(deps.signal);
		const batch = targets.slice(start, start + VISION_BATCH);
		const numbers = batch.map((page) => page.page);
		let rendered: Array<{ page: number; png: Buffer }>;
		try {
			// renderPdfPages is native (pdfjs + Skia) — no browser gate.
			rendered = await getHeadless().renderPdfPages(file.abs, numbers, { dpi: DPI });
		} catch (error) {
			if (deps.signal?.aborted) throw error;
			for (const page of numbers) outcomes.push({ page, description: null });
			continue;
		}
		const byPage = new Map(rendered.map((entry) => [entry.page, entry.png]));
		// Descriptions of one batch all start together; the shared vision pool
		// decides how many reach the provider at once, and outcomes keep page order.
		const batchOutcomes = await Promise.all(batch.map(async (page) => {
			throwIfAborted(deps.signal);
			try {
				const png = byPage.get(page.page);
				if (!png) throw new Error("renderer returned no image");
				deps.onActivity?.(`Describing ${file.rel} — page ${page.page}/${totalPages}`);
				return {
					page: page.page,
					description: await withVisionSlot(deps.signal, () =>
						deps.describe([{ png, mime: "image/png" }], VISION_HINT),
					),
				};
			} catch (error) {
				if (deps.signal?.aborted) throw error;
				return { page: page.page, description: null };
			}
		}));
		outcomes.push(...batchOutcomes);
	}
	return outcomes;
}

async function transcribePdf(file: SweepFile, deps: TranscribeDeps): Promise<Transcript> {
	const unreadable: string[] = [];
	try {
		const pdf = deps.pdf ?? { info: pdfInfo, extract: pdfExtract };
		if (deps.textOnly) {
			const pageText = splitExtractedPages(await pdf.extract(file.abs, "all"));
			const sections = [...pageText].map(([page, text]) => {
				const parts = [marker(file.rel, `p. ${page}`)];
				if (text.trim()) parts.push(text.trim());
				return parts.join("\n\n");
			});
			return { rel: file.rel, markdown: sections.join("\n\n"), pages: pageText.size, visionPages: 0, unreadable };
		}
		const info = await pdf.info(file.abs);
		throwIfAborted(deps.signal);
		const descriptions = new Map<number, string>();
		const visionTargets = info.pages.filter(needsVision);
		if (visionTargets.length) {
			if (deps.hasReader === false) {
				// No reader exists: rendering could only produce images nobody
				// can describe. Report the same per-page outcome directly.
				for (const page of visionTargets) unreadable.push(`${file.rel} p. ${page.page} (vision failed)`);
			} else {
				for (const outcome of await describeVisionPages(file, visionTargets, info.page_count, deps)) {
					if (outcome.description === null) unreadable.push(`${file.rel} p. ${outcome.page} (vision failed)`);
					else descriptions.set(outcome.page, outcome.description);
				}
			}
		}

		// ONE parse for the whole document; the pages are split from its
		// `--- Page N ---` headers.
		const pageText = splitExtractedPages(await pdf.extract(file.abs, `1-${info.page_count}`));
		const sections: string[] = [];
		for (const page of info.pages) {
			throwIfAborted(deps.signal);
			deps.onActivity?.(`Reading ${file.rel} — page ${page.page}/${info.page_count}`);
			const text = (pageText.get(page.page) ?? "").trim();
			const parts = [marker(file.rel, `p. ${page.page}`)];
			if (text) parts.push(text);
			const description = descriptions.get(page.page);
			if (description) parts.push(description);
			sections.push(parts.join("\n\n"));
		}

		return {
			rel: file.rel,
			markdown: sections.join("\n\n"),
			pages: info.page_count,
			visionPages: descriptions.size,
			unreadable,
		};
	} catch (error) {
		return failed(file, error, deps.signal);
	}
}

async function transcribePptx(file: SweepFile, deps: TranscribeDeps): Promise<Transcript> {
	const unreadable: string[] = [];
	try {
		const slides = await pptxSlides(await fs.readFile(file.abs));
		const descriptions = new Map<number, string>();
		// A logo repeated on every slide (or an icon) costs no second call.
		const seen = new Set<string>();
		const imageSlides = slides
			.map((slide) => ({ ...slide, images: contentPictures(slide.images, seen) }))
			.filter((slide) => slide.images.length > 0);
		// Slides describe side by side; the shared vision pool bounds the calls
		// and assembly below keeps slide order.
		const outcomes = await Promise.all(imageSlides.map(async (slide) => {
			throwIfAborted(deps.signal);
			deps.onActivity?.(`Describing ${file.rel} — slide ${slide.slide}/${slides.length}`);
			try {
				return {
					slide: slide.slide,
					description: await withVisionSlot(deps.signal, () =>
						deps.describe(
							slide.images.map((image) => ({ png: image.data, mime: image.mime })),
							VISION_HINT,
						),
					),
				};
			} catch (error) {
				if (deps.signal?.aborted) throw error;
				return { slide: slide.slide, description: null };
			}
		}));
		for (const outcome of outcomes) {
			if (outcome.description === null) unreadable.push(`${file.rel} slide ${outcome.slide} (vision failed)`);
			else descriptions.set(outcome.slide, outcome.description);
		}

		const sections: string[] = [];
		for (const slide of slides) {
			throwIfAborted(deps.signal);
			deps.onActivity?.(`Reading ${file.rel} — slide ${slide.slide}/${slides.length}`);
			const parts = [marker(file.rel, `slide ${slide.slide}`)];
			if (slide.text) parts.push(slide.text);
			if (slide.notes) parts.push(`Speaker notes: ${slide.notes}`);
			const description = descriptions.get(slide.slide);
			if (description) parts.push(description);
			sections.push(parts.join("\n\n"));
		}
		const describedSlides = descriptions.size;
		return {
			rel: file.rel,
			markdown: sections.join("\n\n"),
			pages: slides.length,
			visionPages: describedSlides,
			unreadable,
		};
	} catch (error) {
		return failed(file, error, deps.signal);
	}
}

async function transcribeDocument(
	file: SweepFile,
	deps: TranscribeDeps,
	read: (bytes: Uint8Array) => Promise<{ markdown: string; images: OfficeImage[] }>,
): Promise<Transcript> {
	const unreadable: string[] = [];
	try {
		const content = await read(await fs.readFile(file.abs));
		const parts = [marker(file.rel)];
		if (content.markdown) parts.push(content.markdown);
		// Icons and repeated pictures (a header logo on every page) are not
		// content; everything else is described side by side under the shared
		// vision pool, and descriptions stay in document order.
		const pictures = contentPictures(content.images);
		const descriptions = await Promise.all(pictures.map(async (image) => {
			throwIfAborted(deps.signal);
			try {
				return await withVisionSlot(deps.signal, () =>
					deps.describe([{ png: image.data, mime: image.mime }], VISION_HINT),
				);
			} catch (error) {
				if (deps.signal?.aborted) throw error;
				return null;
			}
		}));
		let described = 0;
		for (const description of descriptions) {
			if (description === null) {
				const entry = `${file.rel} (vision failed)`;
				if (!unreadable.includes(entry)) unreadable.push(entry);
				continue;
			}
			parts.push(`${marker(file.rel)}\n\n${description}`);
			described++;
		}
		return {
			rel: file.rel,
			markdown: parts.join("\n\n"),
			pages: 1,
			visionPages: described > 0 ? 1 : 0,
			unreadable,
		};
	} catch (error) {
		return failed(file, error, deps.signal);
	}
}

async function transcribeImage(file: SweepFile, deps: TranscribeDeps): Promise<Transcript> {
	try {
		const data = await fs.readFile(file.abs);
		try {
			const description = await withVisionSlot(deps.signal, () =>
				deps.describe([{ png: data, mime: mimeForImage(file.abs) }], VISION_HINT),
			);
			return {
				rel: file.rel,
				markdown: `${marker(file.rel)}\n\n${description}`,
				pages: 1,
				visionPages: 1,
				unreadable: [],
			};
		} catch (error) {
			if (deps.signal?.aborted) throw error;
			return {
				rel: file.rel,
				markdown: marker(file.rel),
				pages: 1,
				visionPages: 0,
				unreadable: [`${file.rel} (vision failed)`],
			};
		}
	} catch (error) {
		return failed(file, error, deps.signal);
	}
}

async function transcribeText(file: SweepFile): Promise<Transcript> {
	try {
		const text = (await fs.readFile(file.abs, "utf8")).trim();
		return {
			rel: file.rel,
			markdown: text ? `${marker(file.rel)}\n\n${text}` : marker(file.rel),
			pages: 1,
			visionPages: 0,
			unreadable: [],
		};
	} catch (error) {
		return failed(file, error);
	}
}

export async function transcribeFile(file: SweepFile, deps: TranscribeDeps): Promise<Transcript> {
	throwIfAborted(deps.signal);
	switch (file.ext.toLowerCase()) {
		case ".pdf":
			return transcribePdf(file, deps);
		case ".pptx":
			return transcribePptx(file, deps);
		case ".docx":
			return transcribeDocument(file, deps, docxContent);
		case ".doc":
			return transcribeDocument(file, deps, docContent);
		case ".odt":
			return transcribeDocument(file, deps, odtContent);
		default:
			if (IMAGE_EXTENSIONS.has(file.ext.toLowerCase())) return transcribeImage(file, deps);
			if (TEXT_EXTENSIONS.has(file.ext.toLowerCase())) return transcribeText(file);
			return {
				rel: file.rel,
				markdown: "",
				pages: 0,
				visionPages: 0,
				unreadable: [`${file.rel} (unsupported type)`],
			};
	}
}

/** Walk budget for a materials folder — generous because OneDrive trees can
 *  be deep. Hashing happens only after the walk, so it cannot eat this. */
const WALK_BUDGET_MS = 120_000;

type EnumerateWalk = typeof walkFiles;

export async function enumerateFolder(
	folder: string,
	walk: EnumerateWalk = walkFiles,
	signal?: AbortSignal,
): Promise<{ files: SweepFile[]; unsupported: string[]; unreadable: string[]; timedOut: boolean }> {
	const resolved = path.resolve(folder);
	let root = resolved;
	try {
		root = await fs.realpath(resolved);
	} catch {
		// Missing/unreadable folder: walkFiles yields nothing anyway.
	}
	const supported: Array<{ rel: string; abs: string; ext: string }> = [];
	const unsupported: string[] = [];
	const { timedOut } = await walk(
		root,
		(abs) => {
			const rel = path.relative(root, abs).split(path.sep).join("/");
			const ext = path.extname(abs).toLowerCase();
			if (SWEEP_EXTENSIONS.has(ext)) supported.push({ rel, abs, ext });
			else unsupported.push(rel);
			return false;
		},
		signal,
		{ deadline: Date.now() + WALK_BUDGET_MS },
	);
	// Hash after the walk: a partial list from a timed-out walk is still
	// listed and flagged, never silently reported as complete. One file that
	// cannot be read (a OneDrive placeholder, a permissions edge) is reported
	// unreadable instead of failing the whole enumeration (I10).
	const files: SweepFile[] = [];
	const unreadable: string[] = [];
	for (const entry of supported) {
		try {
			const bytes = await fs.readFile(entry.abs);
			files.push({ ...entry, hash: createHash("sha256").update(bytes).digest("hex") });
		} catch {
			unreadable.push(`${entry.rel} (could not read file)`);
		}
	}
	files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
	unreadable.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	unsupported.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	return { files, unsupported, unreadable, timedOut };
}