/**
 * Phone uploads: a browser with no local file paths sends each file here;
 * the server saves it in local app data (uploads/<YYYY-MM-DD>/) and returns
 * the saved absolute path, which the client then attaches like any local
 * file path. Same-origin only; the body is bounded before multipart parsing.
 */
import fs from "node:fs";
import path from "node:path";
import { uploadsLocation } from "../../config.ts";
import { MAX_IMPORT_BODY_BYTES } from "../../lib/notes-import-limits.ts";
import { MAX_UPLOAD_BYTES, UPLOAD_TOO_LARGE } from "../../lib/upload-limits.ts";
import { isScratchPage } from "../../lib/scratch-page.ts";
import { sameOriginAuthorized } from "./same-origin.ts";

const HEADERS = { "Cache-Control": "no-store" };

function error(message: string, status: number): Response {
	return Response.json({ error: message }, { status, headers: HEADERS });
}

class UploadBodyLimitError extends Error {}

/** Bound actual body bytes before multipart parsing, including requests without
 * a trustworthy Content-Length (same discipline as the notes import route). */
async function readUploadForm(request: Request): Promise<FormData> {
	if (Number(request.headers.get("content-length")) > MAX_IMPORT_BODY_BYTES) {
		void request.body?.cancel().catch(() => undefined);
		throw new UploadBodyLimitError();
	}
	const reader = request.body?.getReader();
	if (!reader) throw new SyntaxError("Missing upload body");
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > MAX_IMPORT_BODY_BYTES) throw new UploadBodyLimitError();
			chunks.push(value);
		}
		const body = new Uint8Array(bytes);
		let offset = 0;
		for (const chunk of chunks) {
			body.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return await new Response(body, { headers: { "Content-Type": request.headers.get("content-type") ?? "" } }).formData();
	} finally {
		// Do not wait for a tee's other consumer to finish before refusing an upload.
		void reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}

const RESERVED_BASE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** A safe single file name for the uploads folder: no path, no control or
 * reserved characters, bounded length keeping the extension. */
export function safeUploadName(name: string): string {
	const leaf = name.split(/[\\/]/).pop() ?? "";
	let clean = leaf
		.replace(/[\x00-\x1f\x7f]/g, "")
		.replace(/[\\/:*?"<>|]/g, "")
		.replace(/\s+/g, " ")
		.replace(/^[ .]+|[ .]+$/g, "");
	if (!clean) return "file";
	const stem = clean.split(".")[0] ?? "";
	if (RESERVED_BASE.test(stem)) clean = `file-${clean}`;
	if (clean.length > 120) {
		const match = /(\.[^.]{1,9})$/.exec(clean);
		const ext = match ? match[1]! : "";
		const base = (ext ? clean.slice(0, -ext.length) : clean).slice(0, 120 - ext.length).replace(/[ .]+$/g, "");
		clean = `${base || "file"}${ext}`;
	}
	return clean || "file";
}

function splitExtension(name: string): { stem: string; ext: string } {
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return { stem: name, ext: "" };
	const ext = name.slice(dot);
	return /^\.[^.]{1,9}$/.test(ext) ? { stem: name.slice(0, dot), ext } : { stem: name, ext: "" };
}

function localDate(now = new Date()): string {
	return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export async function uploadResponse(request: Request): Promise<Response> {
	if (!sameOriginAuthorized(request)) return error("Uploads require a same-origin Cramsesh request.", 403);
	const contentType = request.headers.get("content-type") ?? "";
	if (!contentType.toLowerCase().startsWith("multipart/form-data")) return error("Expected a file upload.", 415);

	let form: FormData;
	try {
		form = await readUploadForm(request);
	} catch (err) {
		if (err instanceof UploadBodyLimitError) return error(UPLOAD_TOO_LARGE, 413);
		return error("The upload was incomplete. Try again.", 400);
	}

	const entries = form.getAll("file");
	if (entries.length !== 1 || !(entries[0] instanceof File)) return error("Choose one file to upload.", 400);
	const file = entries[0] as File;
	if (file.size > MAX_UPLOAD_BYTES) return error(UPLOAD_TOO_LARGE, 413);
	if (file.size === 0) return error("That file is empty.", 400);

	const folder = path.join(uploadsLocation(), localDate());
	await fs.promises.mkdir(folder, { recursive: true });
	const bytes = new Uint8Array(await file.arrayBuffer());
	const name = safeUploadName(file.name);
	const { stem, ext } = splitExtension(name);
	for (let n = 1; n <= 1000; n++) {
		const target = path.join(folder, n === 1 ? name : `${stem} (${n})${ext}`);
		try {
			await fs.promises.writeFile(target, bytes, { flag: "wx" });
			return Response.json({ path: target }, { headers: HEADERS });
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
			return error("Could not save the file. Try again.", 500);
		}
	}
	return error("Could not save the file. Try again.", 500);
}

/** A sent scratch page's picture. Only names the pad itself makes are served:
 * the uploads folder also holds the learner's other files. */
export async function scratchPageResponse(date: string, name: string): Promise<Response> {
	if (!isScratchPage(date, name)) return error("Not found", 404);
	try {
		const bytes = await fs.promises.readFile(path.join(uploadsLocation(), date, name));
		return new Response(new Uint8Array(bytes), {
			headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=31536000, immutable" },
		});
	} catch {
		return error("Not found", 404);
	}
}
