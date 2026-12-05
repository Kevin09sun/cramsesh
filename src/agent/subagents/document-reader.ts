import * as path from "node:path";
import type { ImageContent, TextContent, UserMessage, Usage } from "@earendil-works/pi-ai";
import { processImage } from "../image-processing/index.ts";
import type { PiEngine } from "../models.ts";
import { resolveSourcePath } from "../tools/fs-shared.ts";
import { runSubagent } from "./pi-run.ts";
import { SWEEP_EXTENSIONS, transcribeFile, type Describe, type SweepFile } from "./sweep/transcribe.ts";

/**
 * The document reader (one per saved document that is not a PDF).
 *
 * The browsing agent saves PDFs, slides, Word files, notes and scans; each
 * one is read by its own reader, in parallel with the others, so ten saves
 * are ten reads rather than one long pass. PDFs use the pdf-reader agent
 * (rendered pages); this reader handles the rest: it extracts the document's
 * text and describes its pictures with the same reader model, then asks for
 * one short brief with page or slide citations — the shape the tutor gets
 * from the PDF reader, so the readings of one run read alike.
 *
 * One document, one isolated run: no document sees another's content.
 */

const READER_SYSTEM = `You are a document reader for a test-prep study app. You are given one saved
document's text, with page or slide markers and descriptions of its pictures. Write the brief a tutor needs to
teach from it: what it covers, its key ideas and terms, and any problems or questions in it, with page or slide
citations. Reply with only the brief.`;

const VISION_SYSTEM = `You are a vision reader for a test-prep study app. Describe the supplied image(s) faithfully
so a teacher can build a test plan from them: transcribe visible text, name every figure, diagram, table, axis,
caption and value, and keep the reading order. For a scanned page, transcribe the text rather than summarizing it.
Reply with only the description.`;

/** Brief input cap: one very long document must not blow the reader's context. */
const MAX_BRIEF_INPUT = 60_000;

/** The extensions this reader can turn into text (PDFs go to the pdf agent). */
const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp|bmp)$/i;

export interface DocumentReaderOptions {
	engine?: PiEngine;
	abortSignal?: AbortSignal;
	onUsage?: (usage: Usage) => void;
	onActivity?: (line: string) => void;
	chatId?: string;
	/** Test seam for the extraction plumbing. */
	transcribe?: typeof transcribeFile;
}

export interface DocumentReading {
	path: string;
	name: string;
	brief: string;
}

/** Whether this reader handles the file (every supported type but PDF). */
export function isDocumentFile(filePath: string): boolean {
	const ext = path.extname(filePath).toLowerCase();
	return ext !== ".pdf" && SWEEP_EXTENSIONS.has(ext);
}

/** The reader model's picture descriptions for one document's images. */
function pictureDescriber(engine: PiEngine | undefined, opts: DocumentReaderOptions): Describe {
	return async (images, hint) => {
		if (!engine) throw new Error("no reader model configured");
		const content: Array<TextContent | ImageContent> = [{ type: "text", text: hint }];
		for (const image of images) {
			const processed = await processImage(image.png, image.mime, {
				resizeOptions: engine.model.inputLimits?.images?.resize,
			});
			if (processed.ok) {
				content.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
			} else {
				content.push({ type: "text", text: processed.message });
			}
		}
		const message: UserMessage = { role: "user", content, timestamp: Date.now() };
		const result = await runSubagent([], {
			role: "pdfReader",
			engine,
			systemPrompt: VISION_SYSTEM,
			messages: [message],
			maxTurns: 1,
			abortSignal: opts.abortSignal,
			onUsage: opts.onUsage,
			chatId: opts.chatId,
		});
		return result.text;
	};
}

/** Read one saved document into a short brief; failures come back in the
 *  same "Reading failed: …" shape the tutor already handles for PDFs. */
export async function runDocumentReaderAgent(
	input: { path: string },
	opts: DocumentReaderOptions = {},
): Promise<DocumentReading> {
	const name = path.basename(input.path);
	const failure = (reason: string): DocumentReading => ({
		path: input.path,
		name,
		brief: `Reading failed: ${reason}`,
	});
	try {
		if (!isDocumentFile(input.path)) return failure("this file type is not read");
		if (!opts.engine) return failure("no reader model is set up");
		const abs = resolveSourcePath(input.path);
		const hasReader = opts.engine.model.input.includes("image");
		if (!hasReader && IMAGE_EXTENSION.test(abs)) return failure("no picture-reading model is set up");
		const file: SweepFile = { rel: name, abs, ext: path.extname(abs).toLowerCase(), hash: "" };
		const transcript = await (opts.transcribe ?? transcribeFile)(file, {
			describe: pictureDescriber(opts.engine, opts),
			signal: opts.abortSignal,
			onActivity: opts.onActivity,
			hasReader,
		});
		const text = transcript.markdown.trim();
		if (!text) {
			return failure(transcript.unreadable.join("; ") || "the document could not be read");
		}
		const prompt = [
			`Document: ${name}`,
			"",
			text.length > MAX_BRIEF_INPUT ? `${text.slice(0, MAX_BRIEF_INPUT)}\n\n(rest cut — the document is longer)` : text,
		].join("\n");
		const result = await runSubagent([], {
			role: "pdfReader",
			engine: opts.engine,
			systemPrompt: READER_SYSTEM,
			prompt,
			maxTurns: 1,
			abortSignal: opts.abortSignal,
			onUsage: opts.onUsage,
			chatId: opts.chatId,
		});
		const brief = result.text.trim();
		return { path: input.path, name, brief: brief || "Reading failed: the reader returned nothing" };
	} catch (error) {
		return failure(error instanceof Error ? error.message : String(error));
	}
}