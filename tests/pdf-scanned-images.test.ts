/**
 * Scanned pictures in PDFs (CCITT fax, JBIG2, JPEG 2000) go through pdfjs's
 * picture decoders. Without the decoder options pdfjs dropped those pictures
 * from rendered pages, and once another document had been opened and closed
 * it waited forever on them: a test's plan sat on "Reading your materials"
 * for good (2026-12-17). The synthetic page paints a red square, then an
 * all-white fax picture over it: white means the picture was drawn.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { realHeadless } from "../src/agent/subagents/headless.ts";
import { openPdfDocument } from "../src/agent/subagents/pdf-ops.ts";

/** One 100×100 pt page: a red square under an 8×8 all-white CCITT G4 picture
 *  (each row is a single vertical-0 code, then end-of-block). */
function faxPdf(): Buffer {
	const fax = Buffer.from([0xff, 0x00, 0x10, 0x01]);
	const content = "1 0 0 rg 0 0 100 100 re f\nq 100 0 0 100 0 0 cm /Im1 Do Q\n";
	const objects: Array<string | { head: string; body: Buffer }> = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>",
		`<< /Length ${content.length} >>\nstream\n${content}endstream`,
		{
			head: `<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns 8 /Rows 8 >> /Length ${fax.length} >>\nstream\n`,
			body: fax,
		},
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
	return Buffer.concat(parts);
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const limit = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
	});
	return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

function isWhite(pixel: Uint8ClampedArray): boolean {
	return pixel[0]! > 200 && pixel[1]! > 200 && pixel[2]! > 200;
}

describe("scanned pictures in PDFs", () => {
	it("draws a fax-encoded picture instead of dropping it", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-fax-"));
		try {
			const file = path.join(dir, "fax.pdf");
			fs.writeFileSync(file, faxPdf());
			const [page] = await within(realHeadless.renderPdfPages(file, [1], { dpi: 72 }), 20_000, "Rendering the fax page");
			const image = await loadImage(page!.png);
			const canvas = createCanvas(image.width, image.height);
			const context = canvas.getContext("2d");
			context.drawImage(image, 0, 0);
			const centre = context.getImageData(Math.floor(image.width / 2), Math.floor(image.height / 2), 1, 1).data;
			assert.ok(isWhite(centre), "the white fax picture must cover the red square (red = picture dropped)");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("a document closed beside another never strands the other's picture", async () => {
		const first = await openPdfDocument(new Uint8Array(faxPdf()));
		try {
			const second = await openPdfDocument(new Uint8Array(faxPdf()));
			await second.task.destroy();
			const page = await first.doc.getPage(1);
			const viewport = page.getViewport({ scale: 1 });
			const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
			await within(
				page.render({
					canvasContext: canvas.getContext("2d") as unknown as CanvasRenderingContext2D,
					canvas: canvas as unknown as HTMLCanvasElement,
					viewport,
				}).promise,
				10_000,
				"Rendering after another document closed",
			);
			const centre = canvas.getContext("2d").getImageData(50, 50, 1, 1).data;
			assert.ok(isWhite(centre), "the fax picture must be drawn");
		} finally {
			await first.task.destroy();
		}
	});

	it("a non-embedded standard font is drawn from pdfjs's font data, not a stand-in", async () => {
		const content = "BT /F1 24 Tf 10 40 Td (Hello Helvetica) Tj ET\n";
		const objects = [
			"<< /Type /Catalog /Pages 2 0 R >>",
			"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
			"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 80] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
			`<< /Length ${content.length} >>\nstream\n${content}endstream`,
			"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		];
		let pdf = "%PDF-1.7\n";
		const offsets: number[] = [];
		for (const [index, object] of objects.entries()) {
			offsets.push(pdf.length);
			pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
		}
		const xref = pdf.length;
		pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
		pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

		const { doc, task } = await openPdfDocument(new TextEncoder().encode(pdf));
		try {
			const page = await doc.getPage(1);
			const canvas = createCanvas(240, 80);
			await page.render({
				canvasContext: canvas.getContext("2d") as unknown as CanvasRenderingContext2D,
				canvas: canvas as unknown as HTMLCanvasElement,
				viewport: page.getViewport({ scale: 1 }),
			}).promise;
			const fonts = [...page.commonObjs]
				.map(([, data]) => data as { name?: string; missingFile?: boolean } | null)
				.filter((data): data is { name?: string; missingFile?: boolean } => !!data && typeof data === "object" && "missingFile" in data);
			assert.deepEqual(fonts.map((font) => [font.name, font.missingFile]), [["Helvetica", false]]);
		} finally {
			await task.destroy();
		}
	});

	it("every pdfjs document is opened through openPdfDocument", () => {
		const root = path.join(import.meta.dirname, "..", "src");
		const allowed = path.join(root, "agent", "subagents", "pdf-ops.ts");
		const offenders: string[] = [];
		const walk = (dir: string): void => {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) walk(full);
				else if (/\.(ts|tsx|mts|mjs|js)$/.test(entry.name) && full !== allowed && /\bgetDocument\s*\(/.test(fs.readFileSync(full, "utf8"))) {
					offenders.push(path.relative(root, full));
				}
			}
		};
		walk(root);
		assert.deepEqual(
			offenders,
			[],
			"Open PDFs with openPdfDocument() from src/agent/subagents/pdf-ops.ts instead of calling pdfjs getDocument() directly: " +
				"it sets the decoder options that stop scanned pictures from hanging or disappearing.",
		);
	});
});
