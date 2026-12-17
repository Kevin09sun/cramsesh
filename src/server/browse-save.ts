/**
 * Browser agent stage 4 — the small, testable pieces behind saving files and
 * problems (src/server/browse-page.ts owns the CDP flow):
 *
 * - Google editors are not files; their export address is what downloads.
 * - Chrome hands us the sender's suggested filename, which still has to be
 *   made legal on Windows and made unique in the save folder.
 * - A "successful download" is only accepted when its extension is one we
 *   allow AND its first bytes agree (a `.pdf` that is really HTML is refused
 *   and deleted).
 *
 * Nothing here talks to Chrome; it is filesystem + string work so the rules
 * can be unit-tested without a browser.
 */

import fs from "node:fs";
import path from "node:path";
import type { CopiedPages, FigureBox, PageCapture, SavedItem } from "../core/browse-agent.ts";

/** The largest file a run will save (50 MB). */
export const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

/** Extensions the agent may save, lower-case. */
export const ALLOWED_FILE_EXTENSIONS = new Set([
	"pdf", "docx", "pptx", "odt", "doc", "ppt", "xlsx",
	"png", "jpg", "jpeg", "gif", "webp",
	"txt", "md", "csv",
]);

/** A Docs editor path in any of its forms: an optional `/u/N` account and any
 *  tail (`/edit`, `/copy`, `/view`, `/template/preview`, …). `d/e/…` is a
 *  published copy, which has no export. */
const GOOGLE_EDITOR = /^\/(document|presentation|spreadsheets)\/(?:u\/(\d+)\/)?d\/(?!e\/)([\w-]+)/;
const GOOGLE_DRIVE_FILE = /^\/file\/(?:u\/(\d+)\/)?d\/([\w-]+)/;
const DRIVE_HOST = "drive.google.com";
const DOCS_HOST = "docs.google.com";
const EXPORT_PATH: Record<string, string> = {
	document: "export?format=pdf",
	presentation: "export/pptx",
	spreadsheets: "export?format=pdf",
};

/** `&authuser=N` (or `?authuser=N`) so an export runs as the account the link names. */
function withAccount(address: string, account: string | undefined): string {
	if (!account) return address;
	return `${address}${address.includes("?") ? "&" : "?"}authuser=${account}`;
}

/**
 * The address that actually downloads `href`. Google Docs/Slides/Sheets are
 * edited as pages, so export them (PDF for documents and sheets, PowerPoint
 * for slides) — a "make a copy" or preview link exports the original; a Drive
 * file downloads through its `uc` endpoint. Every other href is returned
 * unchanged.
 */
export function exportUrlFor(href: string): string {
	let url: URL;
	try {
		url = new URL(href);
	} catch {
		return href;
	}
	const host = url.hostname.toLowerCase();
	// Workspace links can carry the school's domain: /a/<domain>/document/d/…
	const pathname = url.pathname.replace(/^\/a\/[^/]+(?=\/)/, "");
	const account = url.searchParams.get("authuser") ?? undefined;
	if (host === DOCS_HOST) {
		const editor = GOOGLE_EDITOR.exec(pathname);
		if (!editor) return href;
		const [, kind, pathAccount, id] = editor;
		return withAccount(`https://docs.google.com/${kind}/d/${id}/${EXPORT_PATH[kind!]}`, pathAccount ?? account);
	}
	if (host === DRIVE_HOST) {
		const file = GOOGLE_DRIVE_FILE.exec(pathname);
		if (file?.[2]) return withAccount(`https://drive.google.com/uc?export=download&id=${file[2]}`, file[1] ?? account);
		const opened = pathname === "/open" ? url.searchParams.get("id") : null;
		if (opened && /^[\w-]+$/.test(opened)) return withAccount(`https://drive.google.com/uc?export=download&id=${opened}`, account);
	}
	return href;
}

// ─── Folder saves ───────────────────────────────────────────────────────────

/** How many folder levels below the starting folder a folder save goes. */
export const FOLDER_DEPTH = 2;

/** Canvas file pages ("/courses/1/files/22") download at ".../download". */
const CANVAS_FILE = /^(\/courses\/\d+)?\/files\/(\d+)(\/download|\/preview)?\/?$/;
/** Pages that hold one class item and its attached files. */
const ITEM_PAGE = [
	/\/materials\/gp\/\d+\/?$/, // Schoology material (file, page)
	/\/materials\/link\/view\/\d+\/?$/, // Schoology link material
	/\/assignment\/\d+\/?$/, // Schoology assignment
	/\/page\/\d+\/?$/, // Schoology page
	/^\/courses\/\d+\/(modules\/items|assignments|pages)\/[^/]+\/?$/, // Canvas
];

export type FolderLinkKind = "file" | "subfolder" | "item";

function parseHttp(href: string): URL | null {
	try {
		const url = new URL(href);
		return url.protocol === "https:" || url.protocol === "http:" ? url : null;
	} catch {
		return null;
	}
}

/** A link's address without its #fragment, so one item is listed once. */
export function withoutFragment(href: string): string {
	const url = parseHttp(href);
	if (!url) return href;
	url.hash = "";
	return url.href;
}

/**
 * What a link on a folder page is, for a folder save: a file to save, a
 * subfolder to go into, an item page whose files are saved, or null (left
 * alone). Subfolders are only ever below the folder: a Schoology folder is the
 * same page with another `f`, a Canvas folder is a longer ".../folder/..." path.
 */
export function folderLinkKind(href: string, folderHref: string): FolderLinkKind | null {
	const url = parseHttp(href);
	const folder = parseHttp(folderHref);
	if (!url || !folder) return null;
	if (isFileAddress(url)) return "file";
	if (url.origin !== folder.origin) return null;
	const f = url.searchParams.get("f");
	if (url.pathname === folder.pathname && f && f !== folder.searchParams.get("f")) return "subfolder";
	const base = folder.pathname.replace(/\/+$/, "");
	if (/\/folder\//.test(url.pathname) && url.pathname.startsWith(`${base}/`)) return "subfolder";
	if (ITEM_PAGE.some((pattern) => pattern.test(url.pathname))) return "item";
	return null;
}

/** Whether a link points at a file by its address alone. */
export function isFileAddress(url: URL | string): boolean {
	const parsed = typeof url === "string" ? parseHttp(url) : url;
	if (!parsed) return false;
	if (exportUrlFor(parsed.href) !== parsed.href) return true;
	if (CANVAS_FILE.test(parsed.pathname)) return true;
	// A Schoology attachment, but not its viewer page (/attachment/<id>/docviewer),
	// which an item page embeds next to the file's own link.
	if (/\/attachment\/\d+\//.test(parsed.pathname)) return !/\/attachment\/\d+\/docviewer\/?$/i.test(parsed.pathname);
	return ALLOWED_FILE_EXTENSIONS.has(extensionOfAddress(parsed));
}

/** A link's last path segment, decoded when it can be. */
function extensionOfAddress(url: URL): string {
	let last = "";
	try {
		last = decodeURIComponent(url.pathname.split("/").pop() ?? "");
	} catch {
		last = url.pathname.split("/").pop() ?? "";
	}
	return last.includes(".") ? last.split(".").pop()!.toLowerCase() : "";
}

/** Whether an address is a page that holds one class item (a Schoology material, a Canvas file page). */
export function isItemPage(url: URL | string): boolean {
	const parsed = typeof url === "string" ? parseHttp(url) : url;
	if (!parsed) return false;
	return ITEM_PAGE.some((pattern) => pattern.test(parsed.pathname));
}

/** Extensions of pictures the agent may save. */
const PICTURE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

/** A file address that is a picture. */
export function isPictureAddress(url: URL | string): boolean {
	const parsed = typeof url === "string" ? parseHttp(url) : url;
	return parsed !== null && PICTURE_EXTENSIONS.has(extensionOfAddress(parsed));
}

/**
 * Name parts that mark a site's small copy of a picture: Schoology's image
 * item offers the real picture and, beside it, one saved as
 * "lightbox_preview.jpg" (seen live 2026-12-16).
 */
const PREVIEW_PICTURE = /(?:^|[._-])(?:lightbox[._-]?)?(?:preview|thumb(?:nail)?)(?:[._-]|$)/i;

/** Whether a picture's address names a site's small preview of it. */
export function isPreviewPicture(url: string): boolean {
	const parsed = parseHttp(url);
	if (!parsed || !isPictureAddress(parsed)) return false;
	let last = "";
	try {
		last = decodeURIComponent(parsed.pathname.split("/").pop() ?? "");
	} catch {
		last = parsed.pathname.split("/").pop() ?? "";
	}
	return PREVIEW_PICTURE.test(last.replace(/\.[^.]+$/, ""));
}

/** One file link on a page: its address and the text that names it. */
export interface FileLink {
	href: string;
	text: string;
}

/**
 * The files a page gives up for a save. When the page links its file outright,
 * that link is the file. When it links no real file but shows a picture — an
 * image item shows its own picture — the picture is the file, and the site's
 * small preview of it is left out. Only a preview-named picture gives way; a
 * page that has nothing else still gives that up.
 */
export function filesOnPage(links: FileLink[], pictures: FileLink[] = []): FileLink[] {
	const anchors: FileLink[] = [];
	const seen = new Set<string>();
	for (const link of links) {
		const href = withoutFragment(link.href);
		if (!isFileAddress(href) || seen.has(href)) continue;
		seen.add(href);
		anchors.push({ href, text: link.text });
	}
	if (anchors.some((link) => !isPreviewPicture(link.href))) return anchors;
	const found = [...anchors];
	for (const picture of pictures) {
		const href = withoutFragment(picture.href);
		if (!isFileAddress(href) || seen.has(href)) continue;
		seen.add(href);
		found.push({ href, text: picture.text });
	}
	const real = found.filter((link) => isPictureAddress(link.href) && !isPreviewPicture(link.href));
	return real.length > 0 ? found.filter((link) => !isPreviewPicture(link.href)) : found;
}

/** The address that downloads a file link: Google exports, Canvas ".../download". */
export function fileDownloadUrl(href: string): string {
	const url = parseHttp(href);
	if (!url) return href;
	const canvas = CANVAS_FILE.exec(url.pathname);
	if (canvas && canvas[3] !== "/download") {
		url.pathname = `${canvas[1] ?? ""}/files/${canvas[2]}/download`;
		url.search = "?download_frd=1";
		url.hash = "";
		return url.href;
	}
	return exportUrlFor(href);
}

/** Characters Windows forbids in a file name, control characters, and the
 *  invisible bidi overrides that make "gpj.exe" display as "exe.jpg". */
const ILLEGAL_NAME_CHARS = /[<>:"/\\|?*\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/g;
const MAX_NAME_LENGTH = 120;

/**
 * Make `raw` a legal Windows file name: strip forbidden and control
 * characters, trim leading/trailing dots and spaces, keep the extension, and
 * fit within 120 characters. Empty results fall back to "download".
 */
export function sanitizeWindowsFilename(raw: string): string {
	let name = raw.replace(ILLEGAL_NAME_CHARS, "");
	name = name.trim().replace(/^[. ]+|[. ]+$/g, "");
	if (!name) return "download";
	const dot = name.lastIndexOf(".");
	const hasExtension = dot > 0;
	let base = hasExtension ? name.slice(0, dot) : name;
	const extension = hasExtension ? name.slice(dot) : "";
	base = base.replace(/[. ]+$/g, "") || "download";
	const room = Math.max(1, MAX_NAME_LENGTH - extension.length);
	if (base.length > room) base = base.slice(0, room).replace(/[. ]+$/g, "") || "download";
	return `${base}${extension}`;
}

/** `name` if it is free in `dir`, else "name (2).ext", "name (3).ext"… */
export function uniqueFilename(dir: string, name: string): string {
	if (!fs.existsSync(path.join(dir, name))) return name;
	const dot = name.lastIndexOf(".");
	const base = dot > 0 ? name.slice(0, dot) : name;
	const extension = dot > 0 ? name.slice(dot) : "";
	for (let n = 2; n < 10_000; n++) {
		const suffix = ` (${n})`;
		const room = Math.max(1, MAX_NAME_LENGTH - extension.length - suffix.length);
		const trimmed = base.length > room ? base.slice(0, room).replace(/[. ]+$/g, "") || "download" : base;
		const candidate = `${trimmed}${suffix}${extension}`;
		if (!fs.existsSync(path.join(dir, candidate))) return candidate;
	}
	return `${base} (${Date.now()})${extension}`;
}

/** A title reduced to a short file-name slug ("Unit 4 Review!" → "unit-4-review"). */
export function slugForTitle(title: string): string {
	const slug = title
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[̀-ͯ]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40)
		.replace(/-+$/g, "");
	return slug || "page";
}

function two(n: number): string {
	return String(n).padStart(2, "0");
}

/** "problems-<slug>-<yyyymmdd-hhmmss>.md" for the current local time. */
export function problemsFilename(title: string, date: Date): string {
	const stamp = `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
	return `problems-${slugForTitle(title)}-${stamp}.md`;
}

function extensionOf(name: string): string {
	const dot = name.lastIndexOf(".");
	return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
}

function readFirstBytes(file: string, count: number): Buffer {
	const buffer = Buffer.alloc(count);
	let fd: number | null = null;
	try {
		fd = fs.openSync(file, "r");
		const read = fs.readSync(fd, buffer, 0, count, 0);
		return buffer.subarray(0, read);
	} finally {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch {
				/* best effort */
			}
		}
	}
}

function hasPrefix(bytes: Buffer, prefix: readonly number[]): boolean {
	if (bytes.length < prefix.length) return false;
	return prefix.every((value, index) => bytes[index] === value);
}

function hasAscii(bytes: Buffer, start: number, text: string): boolean {
	if (bytes.length < start + text.length) return false;
	for (let index = 0; index < text.length; index++) {
		if (bytes[start + index] !== text.charCodeAt(index)) return false;
	}
	return true;
}

const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;

/** OpenDocument's first ZIP entry is an uncompressed "mimetype" part, so the
 *  type sits in the file's opening bytes — that is what tells an .odt from
 *  any other ZIP. */
function hasOdfTextSignature(bytes: Buffer): boolean {
	const head = bytes.subarray(0, 160);
	return head.includes("mimetype") && head.includes("application/vnd.oasis.opendocument.text");
}

/** Does the file's first bytes agree with its extension? */
function magicMatches(extension: string, bytes: Buffer): boolean {
	switch (extension) {
		case "pdf":
			return hasAscii(bytes, 0, "%PDF");
		case "docx":
		case "pptx":
		case "xlsx":
			return hasPrefix(bytes, [0x50, 0x4b]);
		case "odt":
			return hasPrefix(bytes, [0x50, 0x4b]) && hasOdfTextSignature(bytes);
		case "doc":
		case "ppt":
			return hasPrefix(bytes, OLE_MAGIC);
		case "png":
			return hasPrefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		case "jpg":
		case "jpeg":
			return hasPrefix(bytes, [0xff, 0xd8, 0xff]);
		case "gif":
			return hasAscii(bytes, 0, "GIF8");
		case "webp":
			return hasAscii(bytes, 0, "RIFF") && hasAscii(bytes, 8, "WEBP");
		case "txt":
		case "md":
		case "csv":
			// Plain text has no signature; the extension is the whole rule.
			return true;
		default:
			return false;
	}
}

// ─── Network-layer saves (Fetch interception) ──────────────────────────────

/** Content types that name exactly one allowed extension. */
const CONTENT_TYPE_EXTENSION: Record<string, string> = {
	"application/pdf": "pdf",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
	"application/vnd.oasis.opendocument.text": "odt",
	"application/msword": "doc",
	"application/vnd.ms-powerpoint": "ppt",
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/jpg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
	"text/plain": "txt",
	"text/markdown": "md",
	"text/csv": "csv",
};

/** One CDP response header ({name,value}), or any equivalent shape. */
export function headerValue(headers: unknown, name: string): string {
	if (!Array.isArray(headers)) return "";
	const wanted = name.toLowerCase();
	for (const entry of headers) {
		if (entry === null || typeof entry !== "object") continue;
		const record = entry as Record<string, unknown>;
		if (typeof record.name === "string" && record.name.toLowerCase() === wanted) {
			return typeof record.value === "string" ? record.value : "";
		}
	}
	return "";
}

/** The `filename` / RFC 5987 `filename*` from a Content-Disposition header. */
export function contentDispositionName(header: string): string {
	if (!header) return "";
	const extended = /filename\*\s*=\s*([^;]+)/i.exec(header);
	if (extended?.[1]) {
		let value = extended[1].trim().replace(/^"|"$/g, "");
		const parts = /^([^']*)'([^']*)'(.*)$/.exec(value);
		if (parts) value = parts[3]!;
		try {
			return decodeURIComponent(value);
		} catch {
			return value;
		}
	}
	const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(header);
	if (!plain) return "";
	return (plain[1] ?? plain[2] ?? "").trim().replace(/\\(.)/g, "$1");
}

export function isHtmlContentType(contentType: string): boolean {
	const value = contentType.split(";")[0]!.trim().toLowerCase();
	return value === "text/html" || value === "application/xhtml+xml";
}

/** True when the bytes look like an HTML document (a sign-in or viewer page). */
export function looksLikeHtml(bytes: Buffer): boolean {
	const head = bytes.subarray(0, 64).toString("utf8").trimStart().toLowerCase();
	return head.startsWith("<!doctype html") || head.startsWith("<html");
}

export type ResponseFileKind =
	| { kind: "file"; extension: string; name: string }
	| { kind: "html" }
	| { kind: "other" };

/** Replace a disallowed extension with `extension`, or append it. */
function nameWithExtension(candidate: string, extension: string): string {
	const clean = sanitizeWindowsFilename(candidate || "download");
	const found = extensionOf(clean);
	if (found && ALLOWED_FILE_EXTENSIONS.has(found)) return clean;
	const dot = clean.lastIndexOf(".");
	const base = (dot > 0 ? clean.slice(0, dot) : clean).replace(/[. ]+$/g, "") || "download";
	return `${base}.${extension}`;
}

/**
 * Decide what a Document response is from its headers and address:
 * a savable file (with a final name), an HTML page, or something we can't save.
 * A Content-Disposition name wins, then the URL's last segment, then the page
 * title; the extension comes from that name when allowed, else the content type.
 */
export function classifyResponseFile(url: string, contentType: string, contentDisposition: string, pageTitle: string): ResponseFileKind {
	if (isHtmlContentType(contentType)) return { kind: "html" };
	const typeExtension = CONTENT_TYPE_EXTENSION[contentType.split(";")[0]!.trim().toLowerCase()] ?? "";
	let urlName = "";
	try {
		const last = new URL(url).pathname.split("/").pop() ?? "";
		urlName = decodeURIComponent(last);
	} catch {
		urlName = "";
	}
	// Some sites (Schoology) send names form-encoded: "Chapter+3+Test.pdf".
	// A name with no spaces but pluses gets its spaces back.
	const spaced = (name: string) => (name.includes(" ") || !name.includes("+") ? name : name.replaceAll("+", " "));
	const candidates = [spaced(contentDispositionName(contentDisposition)), urlName, pageTitle.trim()].filter((name) => name.length > 0);
	let extension = "";
	let source = candidates[0] ?? "";
	for (const candidate of candidates) {
		const found = extensionOf(sanitizeWindowsFilename(candidate));
		if (found && ALLOWED_FILE_EXTENSIONS.has(found)) {
			extension = found;
			source = candidate;
			break;
		}
	}
	if (!extension && typeExtension) extension = typeExtension;
	if (!extension || !ALLOWED_FILE_EXTENSIONS.has(extension)) return { kind: "other" };
	return { kind: "file", extension, name: nameWithExtension(source || "download", extension) };
}

export type FileVerdict = { ok: true; extension: string } | { ok: false; reason: string };

/**
 * Check a downloaded file before it is moved into the save folder: an
 * allowed extension, at most `maxBytes`, non-empty, and a signature that
 * agrees with the extension where one exists.
 */
export function validateDownloadedFile(file: string, name: string, maxBytes = MAX_DOWNLOAD_BYTES): FileVerdict {
	const extension = extensionOf(name);
	if (!extension || !ALLOWED_FILE_EXTENSIONS.has(extension)) {
		return { ok: false, reason: "That file type can't be saved." };
	}
	let size: number;
	try {
		size = fs.statSync(file).size;
	} catch {
		return { ok: false, reason: "The download didn't finish." };
	}
	if (!Number.isFinite(size) || size === 0) return { ok: false, reason: "The file was empty." };
	if (size > maxBytes) return { ok: false, reason: "That file is too large to save (over 50 MB)." };
	let bytes: Buffer;
	try {
		bytes = readFirstBytes(file, 160);
	} catch {
		return { ok: false, reason: "The download couldn't be read." };
	}
	if (!magicMatches(extension, bytes)) return { ok: false, reason: `That file doesn't look like a real ${extension.toUpperCase()} file.` };
	return { ok: true, extension };
}
// ─── Copied e-book pages ────────────────────────────────────────────────────

/** Smallest figure crop kept, in pixels of the captured picture. */
const MIN_FIGURE_PIXELS = 12;

/** A figure box clamped to the picture, in whole pixels; null when it is too small or not a box. */
export function figureRect(box: FigureBox, imageWidth: number, imageHeight: number): { x: number; y: number; width: number; height: number } | null {
	const values = [box?.left, box?.top, box?.width, box?.height];
	if (!values.every((value) => typeof value === "number" && Number.isFinite(value))) return null;
	const left = Math.min(1, Math.max(0, box.left));
	const top = Math.min(1, Math.max(0, box.top));
	const right = Math.min(1, Math.max(left, box.left + box.width));
	const bottom = Math.min(1, Math.max(top, box.top + box.height));
	const x = Math.round(left * imageWidth);
	const y = Math.round(top * imageHeight);
	const width = Math.round(right * imageWidth) - x;
	const height = Math.round(bottom * imageHeight) - y;
	return width >= MIN_FIGURE_PIXELS && height >= MIN_FIGURE_PIXELS ? { x, y, width, height } : null;
}

/**
 * Write what a copier read off a page picture: a problems Markdown file (the
 * same shape save_problems writes), the page picture beside it, and each
 * figure cropped from that picture. Nothing is written when there are no
 * problems. A figure that can't be cropped points at the page picture instead.
 */
export async function writeCopiedProblems(
	dir: string,
	capture: PageCapture,
	copied: CopiedPages,
	date: Date,
): Promise<{ item: SavedItem; markdown: string } | null> {
	const problems = copied.problems.filter((problem) => typeof problem?.text === "string" && problem.text.trim().length > 0);
	if (problems.length === 0) return null;
	fs.mkdirSync(dir, { recursive: true });
	const pages = copied.pages.trim();
	const finalName = uniqueFilename(dir, problemsFilename(pages ? `${capture.title} pages ${pages}` : capture.title, date));
	const base = finalName.slice(0, -3); // strip ".md"
	const pageImage = Buffer.from(capture.png, "base64");
	const files: Array<{ path: string; data: Buffer }> = [{ path: path.join(dir, `${base}-pages.png`), data: pageImage }];

	let cropper: ((rect: { x: number; y: number; width: number; height: number }) => Buffer) | null = null;
	let imageSize = { width: 0, height: 0 };
	try {
		const { createCanvas, loadImage } = await import("@napi-rs/canvas");
		const image = await loadImage(pageImage);
		imageSize = { width: image.width, height: image.height };
		cropper = (rect) => {
			const canvas = createCanvas(rect.width, rect.height);
			canvas.getContext("2d").drawImage(image, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
			return canvas.toBuffer("image/png");
		};
	} catch {
		cropper = null;
	}

	const parts: string[] = [];
	let figureNumber = 0;
	problems.forEach((problem, index) => {
		const heading = problem.label?.trim() || `Problem ${index + 1}`;
		parts.push(`## ${heading}\n\n${problem.text.trim()}\n`);
		for (const box of problem.figures ?? []) {
			const rect = figureRect(box, imageSize.width, imageSize.height);
			if (!rect) continue;
			figureNumber++;
			let png: Buffer | null = null;
			try {
				png = cropper ? cropper(rect) : null;
			} catch {
				png = null;
			}
			if (png) {
				const figureName = `${base}-fig-${figureNumber}.png`;
				files.push({ path: path.join(dir, figureName), data: png });
				parts.push(`![Figure ${figureNumber}](${figureName})\n`);
			} else {
				parts.push(`(Figure ${figureNumber}: see the page picture.)\n`);
			}
		}
	});

	const title = capture.title.trim() || "the e-book";
	const heading = pages ? `# Problems from ${title}, pages ${pages}` : `# Problems from ${title}`;
	const markdown = `${heading}\n\nSource: ${capture.url}\nSaved: ${date.toISOString()}\nPage picture: ![Pages](${base}-pages.png)\n\n${parts.join("\n")}`.trimEnd() + "\n";
	const mdPath = path.join(dir, finalName);
	const written: string[] = [];
	try {
		for (const file of files) {
			fs.writeFileSync(file.path, file.data);
			written.push(file.path);
		}
		fs.writeFileSync(mdPath, markdown, "utf-8");
	} catch (error) {
		for (const file of written) fs.rmSync(file, { force: true });
		fs.rmSync(mdPath, { force: true });
		throw error;
	}
	return { item: { kind: "problems", name: finalName, path: mdPath, source: capture.url }, markdown };
}
