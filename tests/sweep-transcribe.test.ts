/**
 * Task 4 — enumerate + transcribe. Fixtures are built in a temp dir per test:
 * PDFs from the tiny-pdf helper, pptx/docx/odt as JSZip archives. Vision is the
 * injected `describe` stub; the renderer is the headlessOverride seam.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import JSZip from "jszip";
import type { walkFiles } from "../src/agent/tools/fs-shared.ts";
import { headlessOverride, type HeadlessApi } from "../src/agent/subagents/headless.ts";
import {
	enumerateFolder,
	transcribeFile,
	type Describe,
	type SweepFile,
} from "../src/agent/subagents/sweep/transcribe.ts";
import { pdfExtract, pdfInfo } from "../src/agent/subagents/pdf-ops.ts";
import { VISION_SLOTS } from "../src/agent/subagents/sweep/vision-slots.ts";
import { docMarkdown } from "../src/agent/subagents/sweep/office.ts";
import { tinyPdf, type Run } from "./helpers/tiny-pdf.ts";

const LONG_TEXT =
	"Photosynthesis converts light energy into chemical energy stored in glucose and releases oxygen as a byproduct " +
	"of the light dependent reactions that happen inside the chloroplast thylakoid membranes of every plant cell. " +
	"Chlorophyll absorbs red and blue wavelengths while reflecting green light back to the observer.";

const ONE_PX_PNG = Buffer.from(
	"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63640000000500015e2b4b3f0000000049454e44ae426082",
	"hex",
);

function crc32(bytes: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
	}
	return (crc ^ 0xffffffff) >>> 0;
}

/** A real PNG of the given size; `tag` makes each picture's bytes distinct so
 *  duplicate detection sees different pictures. */
function pngBytes(width: number, height: number, tag = 0): Buffer {
	const row = width * 3 + 1;
	const raw = Buffer.alloc(row * height, (tag % 200) + 20);
	for (let y = 0; y < height; y++) raw[y * row] = 0; // filter byte
	const chunk = (type: string, data: Buffer): Buffer => {
		const length = Buffer.alloc(4);
		length.writeUInt32BE(data.length);
		const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(body));
		return Buffer.concat([length, body, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // truecolour
	return Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

/** A Word 97-SR2 document (see word-97-simple.LICENSE.txt beside it). */
const DOC_FIXTURE = path.join(import.meta.dirname, "fixtures", "word-97-simple.doc");

function fakeHeadless(overrides: Partial<HeadlessApi> = {}): HeadlessApi {
	return {
		available: () => true,
		unavailableReason: () => null,
		runDemo: async () => {
			throw new Error("unused in this test");
		},
		renderSvg: async () => Buffer.alloc(0),
		renderPdfPages: async (_pdfPath, pages) => pages.map((page) => ({ page, png: Buffer.from("fake-png") })),
		...overrides,
	};
}

function sweepFile(abs: string, root: string): SweepFile {
	return {
		rel: path.relative(root, abs).split(path.sep).join("/"),
		abs,
		ext: path.extname(abs).toLowerCase(),
		hash: createHash("sha256").update(fs.readFileSync(abs)).digest("hex"),
	};
}

let root: string;
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-transcribe-"));
});
afterEach(() => {
	headlessOverride.current = undefined;
	fs.rmSync(root, { recursive: true, force: true });
});

function make(name: string, bytes: string | Uint8Array | Buffer): string {
	const abs = path.join(root, name);
	fs.mkdirSync(path.dirname(abs), { recursive: true });
	fs.writeFileSync(abs, bytes);
	return abs;
}

/** pdfjs skips glyphs that start past the page edge, so wrap long text into
 *  short placed lines — the fixture must really exceed 200 chars per page. */
function wrapRuns(text: string): Run[] {
	const lines: string[] = [];
	let line = "";
	for (const word of text.split(" ")) {
		if (line && line.length + word.length + 1 > 85) {
			lines.push(line);
			line = word;
		} else {
			line = line ? `${line} ${word}` : word;
		}
	}
	if (line) lines.push(line);
	return lines.map((text, index) => ({ text, x: 40, y: 700 - index * 18 }));
}

function imageAndTextPdf(): Uint8Array<ArrayBuffer> {
	return tinyPdf([
		{ image: true, runs: wrapRuns("Diagram of a cell") },
		{ runs: wrapRuns(LONG_TEXT) },
	]);
}

interface PptxSlideSpec {
	/** Paragraphs; a string is one run, an array splits one paragraph into runs. */
	paragraphs: Array<string | string[]>;
	notes?: string;
	/** Notes part number to attach; defaults to the slide's own number. */
	notesPart?: number;
	/** Marker bytes for this slide's embedded picture. */
	image?: Buffer;
}

function xmlText(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function paragraphsXml(paragraphs: PptxSlideSpec["paragraphs"]): string {
	return paragraphs
		.map((paragraph) => {
			const runs = (Array.isArray(paragraph) ? paragraph : [paragraph])
				.map((run) => `<a:r><a:t>${xmlText(run)}</a:t></a:r>`)
				.join("");
			return `<a:p>${runs}</a:p>`;
		})
		.join("");
}

/** Build a pptx. `listed` controls sldIdLst order/subset; every slide part is
 *  still written, so unreferenced files exercise orderedSlides' append path. */
async function pptxBytes(specs: PptxSlideSpec[], opts: { listed?: number[] } = {}): Promise<Uint8Array> {
	const zip = new JSZip();
	const listed = opts.listed ?? specs.map((_, index) => index + 1);
	zip.file(
		"ppt/presentation.xml",
		`<?xml version="1.0" encoding="UTF-8"?>
		<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
			<p:sldIdLst>${listed
				.map((slide, index) => `<p:sldId id="${255 + index}" r:id="rId${slide}"/>`)
				.join("")}</p:sldIdLst>
		</p:presentation>`,
	);
	zip.file(
		"ppt/_rels/presentation.xml.rels",
		`<?xml version="1.0" encoding="UTF-8"?>
		<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
			${specs
				.map(
					(_, index) =>
						`<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${index + 1}.xml"/>`,
				)
				.join("\n\t\t\t")}
		</Relationships>`,
	);
	for (const [index, spec] of specs.entries()) {
		const slide = index + 1;
		zip.file(
			`ppt/slides/slide${slide}.xml`,
			`<?xml version="1.0" encoding="UTF-8"?>
			<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
				<p:cSld><p:spTree><p:sp><p:txBody>${paragraphsXml(spec.paragraphs)}</p:txBody></p:sp></p:spTree></p:cSld>
			</p:sld>`,
		);
		const rels: string[] = [];
		if (spec.notes !== undefined) {
			rels.push(
				`<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${spec.notesPart ?? slide}.xml"/>`,
			);
		}
		if (spec.image) {
			rels.push(
				`<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image${slide}.png"/>`,
			);
			zip.file(`ppt/media/image${slide}.png`, spec.image);
		}
		if (rels.length) {
			zip.file(
				`ppt/slides/_rels/slide${slide}.xml.rels`,
				`<?xml version="1.0" encoding="UTF-8"?>
				<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join("")}</Relationships>`,
			);
		}
		if (spec.notes !== undefined) {
			zip.file(
				`ppt/notesSlides/notesSlide${spec.notesPart ?? slide}.xml`,
				`<?xml version="1.0" encoding="UTF-8"?>
				<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
					<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${xmlText(spec.notes)}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
				</p:notes>`,
			);
		}
	}
	return new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
}

async function odtBytes(): Promise<Uint8Array> {
	const zip = new JSZip();
	zip.file("mimetype", "application/vnd.oasis.opendocument.text");
	zip.file(
		"content.xml",
		`<?xml version="1.0" encoding="UTF-8"?>
		<office:document-content
			xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
			xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
			xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
			xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"
			xmlns:xlink="http://www.w3.org/1999/xlink">
			<office:body><office:text>
				<text:h text:outline-level="1">Cell Biology</text:h>
				<text:p>Cells are the <text:span>unit</text:span> of life.<text:s text:c="2"/>Review it.</text:p>
				<text:list><text:list-item><text:p>Mitochondria</text:p></text:list-item>
					<text:list-item><text:p>Ribosomes</text:p></text:list-item></text:list>
				<table:table>
					<table:table-row><table:table-cell><text:p>Organelle</text:p></table:table-cell>
						<table:table-cell><text:p>Job</text:p></table:table-cell></table:table-row>
					<table:table-row><table:table-cell><text:p>Nucleus</text:p></table:table-cell>
						<table:table-cell><text:p>Holds DNA</text:p></table:table-cell></table:table-row>
				</table:table>
				<text:p><draw:frame><draw:image xlink:href="Pictures/diagram.png"/></draw:frame></text:p>
			</office:text></office:body>
		</office:document-content>`,
	);
	zip.file("Pictures/diagram.png", pngBytes(200, 150, 7));
	return new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
}

async function docxBytes(imageCount = 1, pictures?: Buffer[]): Promise<Uint8Array> {
	const zip = new JSZip();
	const drawings = Array.from({ length: imageCount }, (_, index) => index + 1)
		.map(
			(n) => `<w:p><w:r><w:drawing>
					<wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
						<wp:docPr id="${n}" name="Picture ${n}"/>
						<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
							<pic:pic><pic:blipFill><a:blip r:embed="img${n}"/></pic:blipFill></pic:pic>
						</a:graphicData></a:graphic>
					</wp:inline>
				</w:drawing></w:r></w:p>`,
		)
		.join("");
	const imageRels = Array.from({ length: imageCount }, (_, index) => index + 1)
		.map(
			(n) =>
				`<Relationship Id="img${n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${n}.png"/>`,
		)
		.join("");
	zip.file(
		"[Content_Types].xml",
		`<?xml version="1.0" encoding="UTF-8"?>
		<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
			<Default Extension="xml" ContentType="application/xml"/>
			<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
			<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
		</Types>`,
	);
	zip.file(
		"word/document.xml",
		`<?xml version="1.0" encoding="UTF-8"?>
		<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
			xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
			xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
			xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
			<w:body>
				<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Chapter One</w:t></w:r></w:p>
				<w:p><w:r><w:t>Cells are the unit of life.</w:t></w:r></w:p>
				${drawings}
			</w:body>
		</w:document>`,
	);
	zip.file(
		"word/_rels/document.xml.rels",
		`<?xml version="1.0" encoding="UTF-8"?>
		<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
			<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
			${imageRels}
		</Relationships>`,
	);
	for (let n = 1; n <= imageCount; n++) zip.file(`word/media/image${n}.png`, pictures?.[n - 1] ?? pngBytes(200, 120, n));
	zip.file(
		"word/styles.xml",
		`<?xml version="1.0" encoding="UTF-8"?>
		<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
			<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
		</w:styles>`,
	);
	return new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
}

describe("enumerateFolder", () => {
	it("lists supported files with hashes and unsupported separately", async () => {
		const pdfBytes = tinyPdf([{ runs: wrapRuns(LONG_TEXT) }]);
		make("a.pdf", pdfBytes);
		make("notes.md", "# Notes\n");
		make("sub/ch1.txt", "chapter one");
		make("image.png", ONE_PX_PNG);
		make("outline.odt", await odtBytes());
		make("chapter-notes.doc", fs.readFileSync(DOC_FIXTURE));
		make("data.bin", Buffer.from([0, 1, 2, 3]));

		const { files, unsupported, timedOut } = await enumerateFolder(root);
		assert.deepEqual(
			files.map((f) => f.rel),
			["a.pdf", "chapter-notes.doc", "image.png", "notes.md", "outline.odt", "sub/ch1.txt"],
		);
		assert.deepEqual(unsupported, ["data.bin"]);
		assert.equal(timedOut, false);
		const pdf = files.find((f) => f.rel === "a.pdf")!;
		assert.equal(pdf.ext, ".pdf");
		assert.equal(pdf.abs, path.join(root, "a.pdf"));
		assert.equal(pdf.hash, createHash("sha256").update(pdfBytes).digest("hex"));
		assert.ok(files.every((f) => f.hash.length === 64));
	});

	it("reports a timed-out walk instead of silently listing a partial folder", async () => {
		const pdfBytes = tinyPdf([{ runs: wrapRuns(LONG_TEXT) }]);
		make("a.pdf", pdfBytes);
		const realRoot = fs.realpathSync(root);
		const fakeWalk: typeof walkFiles = async (_dir, visit) => {
			await visit(path.join(realRoot, "a.pdf"));
			return { timedOut: true, aborted: false };
		};

		const result = await enumerateFolder(root, fakeWalk);

		assert.equal(result.timedOut, true);
		assert.deepEqual(result.files.map((f) => f.rel), ["a.pdf"]);
		assert.equal(result.files[0]!.hash, createHash("sha256").update(pdfBytes).digest("hex"));
	});

	it("a file that cannot be read is reported unreadable, not fatal (I10)", async () => {
		make("a.pdf", tinyPdf([{ runs: wrapRuns(LONG_TEXT) }]));
		const realRoot = fs.realpathSync(root);
		const fakeWalk: typeof walkFiles = async (_dir, visit) => {
			await visit(path.join(realRoot, "a.pdf"));
			await visit(path.join(realRoot, "ghost.md"));
			return { timedOut: false, aborted: false };
		};

		const result = await enumerateFolder(root, fakeWalk);

		assert.deepEqual(result.files.map((f) => f.rel), ["a.pdf"], "the readable file is still listed");
		assert.deepEqual(result.unreadable, ["ghost.md (could not read file)"]);
	});

	it("passes the abort signal to the walk", async () => {
		const controller = new AbortController();
		let seen: AbortSignal | undefined;
		const fakeWalk: typeof walkFiles = async (_dir, _visit, signal) => {
			seen = signal;
			return { timedOut: false, aborted: false };
		};

		await enumerateFolder(root, fakeWalk, controller.signal);

		assert.equal(seen, controller.signal);
	});
});

describe("transcribeFile — pdf", () => {
	it("pdf page with an image is described and marked", async () => {
		const pdf = make("book.pdf", imageAndTextPdf());
		const calls: Array<{ images: Array<{ png: Buffer; mime: string }>; hint: string }> = [];
		const rendered: number[] = [];
		headlessOverride.current = fakeHeadless({
			renderPdfPages: async (_p, pages) => {
				rendered.push(...pages);
				return pages.map((page) => ({ page, png: Buffer.from("fake-png") }));
			},
		});
		const describeStub: Describe = async (images, hint) => {
			calls.push({ images, hint });
			return "A labelled cell diagram.";
		};

		const transcript = await transcribeFile(sweepFile(pdf, root), { describe: describeStub });

		assert.equal(calls.length, 1, "only the image page goes to vision");
		assert.equal(calls[0]!.images.length, 1);
		assert.equal(calls[0]!.images[0]!.mime, "image/png");
		assert.match(calls[0]!.hint, /labels|axes|captions/i);
		assert.deepEqual(rendered, [1]);
		assert.match(transcript.markdown, /<!-- source: book\.pdf p\. 1 -->/);
		assert.match(transcript.markdown, /A labelled cell diagram\./);
		assert.match(transcript.markdown, /<!-- source: book\.pdf p\. 2 -->/);
		assert.match(transcript.markdown, /Photosynthesis converts/);
		assert.equal(transcript.pages, 2);
		assert.equal(transcript.visionPages, 1);
		assert.deepEqual(transcript.unreadable, []);
	});

	it("text-only pdf page is not sent to describe", async () => {
		const pdf = make("clean.pdf", tinyPdf([{ runs: wrapRuns(LONG_TEXT) }]));
		let callCount = 0;
		headlessOverride.current = fakeHeadless();
		const describeStub: Describe = async () => {
			callCount++;
			return "should not run";
		};

		const transcript = await transcribeFile(sweepFile(pdf, root), { describe: describeStub });

		assert.equal(callCount, 0);
		assert.equal(transcript.visionPages, 0);
		assert.match(transcript.markdown, /<!-- source: clean\.pdf p\. 1 -->/);
		assert.match(transcript.markdown, /Photosynthesis converts/);
		assert.deepEqual(transcript.unreadable, []);
	});

	it("describe throwing records (vision failed) and keeps text", async () => {
		const pdf = make("diagram.pdf", imageAndTextPdf());
		headlessOverride.current = fakeHeadless();
		const describeStub: Describe = async () => {
			throw new Error("vision model unavailable");
		};

		const transcript = await transcribeFile(sweepFile(pdf, root), { describe: describeStub });

		assert.deepEqual(transcript.unreadable, ["diagram.pdf p. 1 (vision failed)"]);
		assert.equal(transcript.visionPages, 0);
		assert.match(transcript.markdown, /Diagram of a cell/);
		assert.match(transcript.markdown, /Photosynthesis converts/);
	});

	it("renderer failure -> vision page is unreadable but text is kept", async () => {
		const pdf = make("noeyes.pdf", imageAndTextPdf());
		let callCount = 0;
		headlessOverride.current = fakeHeadless({
			renderPdfPages: async () => {
				throw new Error("render engine exploded");
			},
		});
		const describeStub: Describe = async () => {
			callCount++;
			return "should not run";
		};

		const transcript = await transcribeFile(sweepFile(pdf, root), { describe: describeStub });

		assert.equal(callCount, 0);
		assert.deepEqual(transcript.unreadable, ["noeyes.pdf p. 1 (vision failed)"]);
		assert.match(transcript.markdown, /Diagram of a cell/);
		assert.match(transcript.markdown, /Photosynthesis converts/);
		assert.equal(transcript.visionPages, 0);
	});

	it("corrupt pdf -> unreadable with reason, no throw", async () => {
		const pdf = make("bad.pdf", Buffer.from("this is definitely not a pdf"));
		const describeStub: Describe = async () => "unused";

		const transcript = await transcribeFile(sweepFile(pdf, root), { describe: describeStub });

		assert.equal(transcript.markdown, "");
		assert.equal(transcript.unreadable.length, 1);
		assert.match(transcript.unreadable[0]!, /^bad\.pdf \(.+\)$/);
		assert.equal(transcript.pages, 0);
		assert.equal(transcript.visionPages, 0);
	});

	it("parses the whole PDF once, not once per page (I5)", async () => {
		const pdf = make("once.pdf", imageAndTextPdf());
		headlessOverride.current = fakeHeadless();
		const specs: string[] = [];
		const describeStub: Describe = async () => "A labelled diagram.";

		const transcript = await transcribeFile(sweepFile(pdf, root), {
			describe: describeStub,
			pdf: {
				info: pdfInfo,
				extract: async (abs, spec) => {
					specs.push(spec);
					return pdfExtract(abs, spec);
				},
			},
		});

		assert.deepEqual(specs, ["1-2"], "one full-document extraction for the whole file");
		assert.match(transcript.markdown, /<!-- source: once\.pdf p\. 1 -->/);
		assert.match(transcript.markdown, /Diagram of a cell/);
		assert.match(transcript.markdown, /<!-- source: once\.pdf p\. 2 -->/);
		assert.match(transcript.markdown, /Photosynthesis converts/);
		assert.equal(transcript.pages, 2);
	});

	it("a text-only read takes the text in one pass, without the picture scan or any description", async () => {
		const pdf = make("look.pdf", imageAndTextPdf());
		const specs: string[] = [];
		let describeCalls = 0;

		const transcript = await transcribeFile(sweepFile(pdf, root), {
			describe: async () => {
				describeCalls++;
				return "unused";
			},
			hasReader: false,
			textOnly: true,
			pdf: {
				info: async () => {
					throw new Error("the picture scan must not run for a text-only read");
				},
				extract: async (abs, spec) => {
					specs.push(spec);
					return pdfExtract(abs, spec);
				},
			},
		});

		assert.deepEqual(specs, ["all"]);
		assert.equal(describeCalls, 0);
		assert.match(transcript.markdown, /<!-- source: look\.pdf p\. 1 -->/);
		assert.match(transcript.markdown, /Diagram of a cell/);
		assert.match(transcript.markdown, /<!-- source: look\.pdf p\. 2 -->/);
		assert.match(transcript.markdown, /Photosynthesis converts/);
		assert.equal(transcript.pages, 2);
		assert.deepEqual(transcript.unreadable, []);
	});

	it("renders vision pages in batches of eight (I5)", async () => {
		const pdf = make("many.pdf", tinyPdf(Array.from({ length: 10 }, (_, i) => ({
			image: true,
			runs: wrapRuns(`${LONG_TEXT} page ${i + 1}`),
		}))));
		const batches: number[][] = [];
		headlessOverride.current = fakeHeadless({
			renderPdfPages: async (_p, pages) => {
				batches.push([...pages]);
				return pages.map((page) => ({ page, png: Buffer.from("fake-png") }));
			},
		});
		const describeStub: Describe = async () => "described";

		const transcript = await transcribeFile(sweepFile(pdf, root), { describe: describeStub });

		assert.deepEqual(batches, [[1, 2, 3, 4, 5, 6, 7, 8], [9, 10]], "one render per batch of eight");
		assert.equal(transcript.visionPages, 10);
	});

	it("with no reader, vision pages are marked failed without rendering (I5)", async () => {
		const pdf = make("noreader.pdf", imageAndTextPdf());
		let renders = 0;
		headlessOverride.current = fakeHeadless({
			renderPdfPages: async (_p, pages) => {
				renders++;
				return pages.map((page) => ({ page, png: Buffer.from("fake-png") }));
			},
		});
		let describes = 0;
		const describeStub: Describe = async () => {
			describes++;
			throw new Error("no reader");
		};

		const transcript = await transcribeFile(sweepFile(pdf, root), {
			describe: describeStub,
			hasReader: false,
		});

		assert.equal(renders, 0, "nothing is rendered when nobody can read it");
		assert.equal(describes, 0);
		assert.deepEqual(transcript.unreadable, ["noreader.pdf p. 1 (vision failed)"]);
		assert.match(transcript.markdown, /Diagram of a cell/, "the page's text still transcribes");
	});
});

describe("transcribeFile — office", () => {
	it("pptx slide text, notes and image description land under slide markers", async () => {
		// sldIdLst order is slide 2 then slide 1; notes parts are cross-numbered.
		const pptx = make(
			"deck.pptx",
			await pptxBytes(
				[
					{ paragraphs: ["Cell theory"], notes: "Cell theory speaker note", notesPart: 2 },
					{
						paragraphs: [["Photo", "synthesis"], "Second paragraph"],
						notes: "Mitosis speaker note",
						notesPart: 1,
						image: pngBytes(180, 140, 2),
					},
				],
				{ listed: [2, 1] },
			),
		);
		const calls: Array<{ images: Array<{ png: Buffer; mime: string }>; hint: string }> = [];
		const describeStub: Describe = async (images, hint) => {
			calls.push({ images, hint });
			return "A labelled mitosis diagram.";
		};

		const transcript = await transcribeFile(sweepFile(pptx, root), { describe: describeStub });

		const slide1At = transcript.markdown.indexOf("<!-- source: deck.pptx slide 1 -->");
		const slide2At = transcript.markdown.indexOf("<!-- source: deck.pptx slide 2 -->");
		assert.ok(slide1At >= 0 && slide2At > slide1At, "slide markers in presentation order");
		const first = transcript.markdown.slice(slide1At, slide2At);
		const second = transcript.markdown.slice(slide2At);
		// Displayed slide 1 = slide2.xml, with its cross-numbered notes.
		assert.match(first, /Photosynthesis\nSecond paragraph/, "word runs join; paragraphs break");
		assert.ok(!/Photo\nsynthesis/.test(first), "a word split across runs stays whole");
		assert.match(first, /Mitosis speaker note/);
		assert.match(first, /A labelled mitosis diagram\./);
		// Displayed slide 2 = slide1.xml, with its own notes.
		assert.match(second, /Cell theory/);
		assert.match(second, /Cell theory speaker note/);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.images.length, 1);
		assert.equal(calls[0]!.images[0]!.mime, "image/png");
		assert.equal(transcript.pages, 2);
		assert.equal(transcript.visionPages, 1);
		assert.deepEqual(transcript.unreadable, []);
	});

	it("pptx image descriptions run in the shared vision pool and land in slide order", async () => {
		const specs = Array.from({ length: 16 }, (_, index) => ({
			paragraphs: [`Slide ${index + 1}`],
			image: Buffer.from(`image-${index + 1}`),
		}));
		const pptx = make("sixteen.pptx", await pptxBytes(specs));
		let active = 0;
		let maxActive = 0;
		const describeStub: Describe = async (images) => {
			active++;
			maxActive = Math.max(maxActive, active);
			await new Promise((resolve) => setTimeout(resolve, 10));
			active--;
			return `described ${images[0]!.png.toString()}`;
		};

		const transcript = await transcribeFile(sweepFile(pptx, root), { describe: describeStub });

		assert.equal(maxActive, VISION_SLOTS, "one shared bound across the whole read, not four per document");
		for (let slide = 1; slide <= 16; slide++) {
			const start = transcript.markdown.indexOf(`<!-- source: sixteen.pptx slide ${slide} -->`);
			const next = transcript.markdown.indexOf(`<!-- source: sixteen.pptx slide ${slide + 1} -->`);
			const section = transcript.markdown.slice(start, next === -1 ? undefined : next);
			assert.match(section, new RegExp(`described image-${slide}`), `description for slide ${slide}`);
		}
		assert.equal(transcript.visionPages, 16);
		assert.deepEqual(transcript.unreadable, []);
	});

	it("a logo repeated across slides is described once", async () => {
		const logo = pngBytes(160, 60, 1);
		const diagram = pngBytes(400, 300, 2);
		const pptx = make(
			"deck-logo.pptx",
			await pptxBytes([
				{ paragraphs: ["One"], image: logo },
				{ paragraphs: ["Two"], image: logo },
				{ paragraphs: ["Three"], image: diagram },
			]),
		);
		const calls: string[] = [];
		const describeStub: Describe = async (images) => {
			calls.push(images[0]!.png.toString("hex"));
			return "described";
		};

		const transcript = await transcribeFile(sweepFile(pptx, root), { describe: describeStub });

		assert.deepEqual(calls, [logo.toString("hex"), diagram.toString("hex")], "the repeated logo is skipped");
		assert.equal(transcript.visionPages, 2);
		assert.deepEqual(transcript.unreadable, []);
	});

	it("pptx slides missing from sldIdLst are appended in filename order", async () => {
		const pptx = make(
			"partial.pptx",
			await pptxBytes(
				[{ paragraphs: ["One"] }, { paragraphs: ["Two"] }, { paragraphs: ["Three"] }],
				{ listed: [3, 1] },
			),
		);
		const describeStub: Describe = async () => "unused";

		const transcript = await transcribeFile(sweepFile(pptx, root), { describe: describeStub });

		const order = ["Three", "One", "Two"].map((text) =>
			transcript.markdown.indexOf(text),
		);
		assert.ok(order.every((at) => at >= 0), "all slides transcribed");
		assert.deepEqual([...order].sort((a, b) => a - b), order, "listed order then appended file");
		assert.match(transcript.markdown, /<!-- source: partial\.pptx slide 3 -->/);
		assert.equal(transcript.pages, 3);
	});

	it("docx headings become markdown", async () => {
		const docx = make("notes.docx", await docxBytes());
		const calls: Array<{ images: Array<{ png: Buffer; mime: string }>; hint: string }> = [];
		const describeStub: Describe = async (images, hint) => {
			calls.push({ images, hint });
			return "A labelled diagram of a plant cell.";
		};

		const transcript = await transcribeFile(sweepFile(docx, root), { describe: describeStub });

		assert.match(transcript.markdown, /<!-- source: notes\.docx -->/);
		assert.match(transcript.markdown, /^# Chapter One/m);
		assert.match(transcript.markdown, /Cells are the unit of life\./);
		assert.equal(calls.length, 1, "the embedded image is described");
		assert.equal(calls[0]!.images[0]!.mime, "image/png");
		assert.match(transcript.markdown, /A labelled diagram of a plant cell\./);
		assert.equal(transcript.pages, 1);
		assert.equal(transcript.visionPages, 1);
		assert.deepEqual(transcript.unreadable, []);
	});

	it("docx pictures are described in parallel across one shared pool, in document order", async () => {
		// Distinct heights make every picture's size (and so its description) unique.
		const pictures = Array.from({ length: 15 }, (_, index) => pngBytes(200, 120 + index, index + 1));
		const docx = make("picture-heavy.docx", await docxBytes(pictures.length, pictures));
		let active = 0;
		let maxActive = 0;
		const describeStub: Describe = async (images) => {
			active++;
			maxActive = Math.max(maxActive, active);
			await new Promise((resolve) => setTimeout(resolve, 15));
			active--;
			return `described ${images[0]!.png.length}`;
		};

		const transcript = await transcribeFile(sweepFile(docx, root), { describe: describeStub });

		assert.equal(maxActive, VISION_SLOTS, "every picture draws from one shared pool");
		assert.equal(transcript.visionPages, 1);
		assert.deepEqual(transcript.unreadable, []);
		const at = pictures.map((png) => transcript.markdown.indexOf(`described ${png.length}`));
		assert.ok(at.every((index) => index >= 0), "every picture is described");
		assert.deepEqual([...at].sort((a, b) => a - b), at, "descriptions keep document order");
	});

	it("docx icons and repeated pictures are not sent to vision", async () => {
		const diagram = pngBytes(200, 120, 1);
		const other = pngBytes(180, 140, 4);
		const docx = make(
			"mixed.docx",
			await docxBytes(5, [
				diagram,
				pngBytes(24, 24, 2), // icon
				diagram, // exact repeat (a header logo on another page)
				pngBytes(300, 4, 3), // a decorative rule
				other,
			]),
		);
		const calls: string[] = [];
		const describeStub: Describe = async (images) => {
			calls.push(images[0]!.png.toString("hex"));
			return "described";
		};

		const transcript = await transcribeFile(sweepFile(docx, root), { describe: describeStub });

		assert.deepEqual(calls, [diagram.toString("hex"), other.toString("hex")], "only the two content pictures");
		assert.match(transcript.markdown, /Cells are the unit of life\./);
		assert.equal(transcript.visionPages, 1);
		assert.deepEqual(transcript.unreadable, []);
	});

	it("docx records one (vision failed) entry for multiple failed images", async () => {
		const docx = make("dup.docx", await docxBytes(2));
		const describeStub: Describe = async () => {
			throw new Error("vision down");
		};

		const transcript = await transcribeFile(sweepFile(docx, root), { describe: describeStub });

		assert.deepEqual(transcript.unreadable, ["dup.docx (vision failed)"]);
		assert.match(transcript.markdown, /Cells are the unit of life\./);
		assert.equal(transcript.visionPages, 0);
	});

	it("odt headings, lists and tables become markdown", async () => {
		const odt = make("biology.odt", await odtBytes());
		const calls: Array<{ images: Array<{ png: Buffer; mime: string }> }> = [];
		const describeStub: Describe = async (images) => {
			calls.push({ images });
			return "A labelled plant cell diagram.";
		};

		const transcript = await transcribeFile(sweepFile(odt, root), { describe: describeStub });

		assert.match(transcript.markdown, /<!-- source: biology\.odt -->/);
		assert.match(transcript.markdown, /^# Cell Biology$/m);
		assert.match(transcript.markdown, /Cells are the unit of life\. {2}Review it\./);
		assert.match(transcript.markdown, /^- Mitochondria$/m);
		assert.match(transcript.markdown, /^- Ribosomes$/m);
		assert.match(transcript.markdown, /\| Organelle \| Job \|/);
		assert.match(transcript.markdown, /\| Nucleus \| Holds DNA \|/);
		assert.equal(calls.length, 1, "the referenced picture is described");
		assert.equal(calls[0]!.images[0]!.mime, "image/png");
		assert.match(transcript.markdown, /A labelled plant cell diagram\./);
		assert.equal(transcript.pages, 1);
		assert.deepEqual(transcript.unreadable, []);
	});

	it("legacy .doc text is transcribed under its file marker", async () => {
		const doc = make("chapter-notes.doc", fs.readFileSync(DOC_FIXTURE));

		const transcript = await transcribeFile(sweepFile(doc, root), { describe: async () => "unused" });

		assert.match(transcript.markdown, /^<!-- source: chapter-notes\.doc -->/);
		assert.match(transcript.markdown, /This is a simple file created with Word 97-SR2\./);
		assert.equal(transcript.pages, 1);
		assert.equal(transcript.visionPages, 0);
		assert.deepEqual(transcript.unreadable, []);
	});

	it("doc table rows become pipe-separated lines; paragraphs get a blank line", () => {
		// Word marks a paragraph end with \r and a table cell end with \x07;
		// word-extractor maps those to a newline and a tab.
		const body = "Chapter 1\rLight reactions\tChlorophyll\t\rCalvin cycle\tStroma\t\rSecond paragraph\r";

		assert.equal(
			docMarkdown(body),
			"Chapter 1\n\nLight reactions | Chlorophyll\nCalvin cycle | Stroma\n\nSecond paragraph",
		);
	});

	it("corrupt doc -> unreadable with reason, no throw", async () => {
		const bad = make("broken.doc", Buffer.from("not a Word file"));

		const transcript = await transcribeFile(sweepFile(bad, root), { describe: async () => "unused" });

		assert.equal(transcript.markdown, "");
		assert.equal(transcript.unreadable.length, 1);
		assert.match(transcript.unreadable[0]!, /^broken\.doc \(.+\)$/);
	});

	it("corrupt pptx -> unreadable with reason, no throw", async () => {
		const bad = make("broken.pptx", Buffer.from("not a zip"));
		const describeStub: Describe = async () => "unused";

		const transcript = await transcribeFile(sweepFile(bad, root), { describe: describeStub });

		assert.equal(transcript.markdown, "");
		assert.equal(transcript.unreadable.length, 1);
		assert.match(transcript.unreadable[0]!, /^broken\.pptx \(.+\)$/);
	});
});

describe("transcribeFile — image and text", () => {
	it("an image file is described once under its file marker", async () => {
		const img = make("cells.png", ONE_PX_PNG);
		const calls: Array<{ images: Array<{ png: Buffer; mime: string }>; hint: string }> = [];
		const describeStub: Describe = async (images, hint) => {
			calls.push({ images, hint });
			return "A microscope photo of onion cells.";
		};

		const transcript = await transcribeFile(sweepFile(img, root), { describe: describeStub });

		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.images[0]!.mime, "image/png");
		assert.match(transcript.markdown, /<!-- source: cells\.png -->/);
		assert.match(transcript.markdown, /A microscope photo of onion cells\./);
		assert.equal(transcript.visionPages, 1);
		assert.deepEqual(transcript.unreadable, []);
	});

	it("a text file is read as-is under its file marker", async () => {
		const txt = make("summary.md", "# Summary\n\nAll living things are made of cells.");
		const describeStub: Describe = async () => "unused";

		const transcript = await transcribeFile(sweepFile(txt, root), { describe: describeStub });

		assert.match(transcript.markdown, /^<!-- source: summary\.md -->/);
		assert.match(transcript.markdown, /All living things are made of cells\./);
		assert.equal(transcript.visionPages, 0);
		assert.deepEqual(transcript.unreadable, []);
	});
});