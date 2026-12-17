/**
 * Saving a whole folder (fake transport): which links count as files,
 * subfolders and item pages; the walk two levels down; menus and breadcrumbs
 * left alone; off-limits pages refused. Runtime.enable is never sent.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import type { CdpConnection, CdpParams, CdpResult } from "../src/server/cdp-client.ts";

const testData = fs.mkdtempSync(path.join(os.tmpdir(), "lh-browse-folder-data-"));
process.env.LH_DATA_DIR = testData;
after(() => fs.rmSync(testData, { recursive: true, force: true }));

const { agentBrowser, contentFilesFromHtml, resetBrowserRunQueueForTests } = await import("../src/server/browse-page.ts");
const { folderLinkKind, isFileAddress, fileDownloadUrl, withoutFragment, filesOnPage, isPreviewPicture } = await import("../src/server/browse-save.ts");
const { setBrowserDriverForTests, setBrowserConnectionForTests, resetBrowserForTests } = await import("../src/server/browser-session.ts");
const { BrowseRefusal } = await import("../src/core/browse-agent.ts");

const PDF = Buffer.from("%PDF-1.4\n% fake\n");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const SITE = "https://school.example";

// ─── Link rules ─────────────────────────────────────────────────────────────

test("folder links: Schoology subfolders, items and attachments", () => {
	const folder = `${SITE}/course/8531363512/materials?f=1037900398`;
	assert.equal(folderLinkKind(`${SITE}/course/8531363512/materials?f=1037900402`, folder), "subfolder");
	assert.equal(folderLinkKind(folder, folder), null, "the folder itself is not its own subfolder");
	assert.equal(folderLinkKind(`${SITE}/course/8531363512/materials`, folder), null, "the course root is not below the folder");
	assert.equal(folderLinkKind(`${SITE}/course/8531363504/materials/gp/8545946809`, folder), "item");
	assert.equal(folderLinkKind(`${SITE}/assignment/77`, folder), "item");
	assert.equal(folderLinkKind(`${SITE}/attachment/3543233284/source/0a1b.pdf`, folder), "file");
	assert.equal(folderLinkKind(`${SITE}/course/8531363512/updates`, folder), null);
	assert.equal(folderLinkKind("https://other.example/course/1/materials/gp/5", folder), null, "other sites' pages are left alone");
	assert.equal(folderLinkKind("https://docs.google.com/document/d/DOC1/edit", folder), "file", "Google Docs are files");
});

test("folder links: Canvas folders go down only; file pages download", () => {
	const folder = "https://canvas.example/courses/1/files/folder/Unit%203";
	assert.equal(folderLinkKind("https://canvas.example/courses/1/files/folder/Unit%203/Labs", folder), "subfolder");
	assert.equal(folderLinkKind("https://canvas.example/courses/1/files/folder/Unit%204", folder), null, "a sibling folder is not below");
	assert.equal(folderLinkKind("https://canvas.example/courses/1/files", folder), null, "the parent is not below");
	assert.equal(folderLinkKind("https://canvas.example/courses/1/files/22", folder), "file");
	assert.equal(folderLinkKind("https://canvas.example/courses/1/modules/items/9", folder), "item");
	assert.equal(fileDownloadUrl("https://canvas.example/courses/1/files/22?wrap=1"), "https://canvas.example/courses/1/files/22/download?download_frd=1");
	assert.equal(fileDownloadUrl("https://canvas.example/courses/1/files/22/preview"), "https://canvas.example/courses/1/files/22/download?download_frd=1");
	assert.equal(fileDownloadUrl("https://canvas.example/files/22/download?verifier=x"), "https://canvas.example/files/22/download?verifier=x");
	assert.equal(fileDownloadUrl("https://docs.google.com/document/d/DOC1/edit"), "https://docs.google.com/document/d/DOC1/export?format=pdf");
});

test("file addresses: by extension, attachments, Google; pages are not files", () => {
	assert.ok(isFileAddress(`${SITE}/files/Unit%204%20Guide.PDF`));
	assert.ok(isFileAddress(`${SITE}/x/notes.pptx?download=1`));
	assert.ok(!isFileAddress(`${SITE}/course/1/materials/gp/5`));
	assert.ok(!isFileAddress(`${SITE}/attachment/3545085122/docviewer`), "a Schoology attachment's viewer page is not the file");
	assert.ok(isFileAddress(`${SITE}/attachment/3545085122/source/37a05a5e.docx`));
	assert.ok(!isFileAddress(`${SITE}/run.exe`), "only allowed file types");
	assert.ok(!isFileAddress("javascript:alert(1)"));
	assert.equal(withoutFragment(`${SITE}/a/b#comments`), `${SITE}/a/b`);
});

test("an image item gives up its real picture, not the site's lightbox preview", () => {
	const preview = { href: `${SITE}/attachment/700/lightbox_preview.jpg`, text: "Open the picture" };
	const picture = { href: `${SITE}/attachment/700/source/board.jpg`, text: "The board" };
	const pdf = { href: `${SITE}/attachment/701/source/notes.pdf`, text: "Notes" };
	assert.ok(isPreviewPicture(preview.href));
	assert.ok(!isPreviewPicture(picture.href));
	assert.deepEqual(filesOnPage([preview], [picture]).map((link) => link.href), [picture.href], "the real picture wins over the preview");
	assert.deepEqual(filesOnPage([preview]).map((link) => link.href), [preview.href], "a page with only the preview still gives it up");
	assert.deepEqual(filesOnPage([pdf], [picture]).map((link) => link.href), [pdf.href], "a page that links its file outright keeps to that link");
	assert.deepEqual(filesOnPage([pdf, preview]).map((link) => link.href), [pdf.href, preview.href], "a preview is left out only when a real picture is there too");
	assert.deepEqual(filesOnPage([pdf, { href: `${SITE}/attachment/701/source/notes.pdf`, text: "Notes again" }]).map((link) => link.href), [pdf.href], "one file is listed once");
});

// ─── A fake browser with hidden tabs, pages and files ───────────────────────

interface FakeLink {
	href: string;
	text: string;
	/** Put the link inside site chrome (a menu, breadcrumbs, or Schoology's Prev/Next toolbar). */
	inside?: "nav" | "breadcrumb" | "toolbar";
}

/** A picture a page shows (an image item's own picture), from its HTML. */
interface FakeImage {
	src: string;
	alt: string;
}

class FolderFake implements CdpConnection {
	connected = true;
	sent: Array<{ method: string; params: CdpParams; sessionId?: string }> = [];
	pages = new Map<string, { title: string; links: FakeLink[]; images?: FakeImage[] }>();
	files = new Map<string, Buffer>();
	/** How many more times a file answers 429 (too many requests) before it is served. */
	busy = new Map<string, number>();
	/** Addresses opened in hidden tabs to read their links. */
	pagesRead: string[] = [];
	/** Pages come whole in their HTML, as a server-drawn site's do (Schoology). */
	serveHtml = false;
	mainUrl: string;
	private nextId = 0;
	private handlers: Array<{ method: string; sessionId?: string; handler: (params: CdpResult, sessionId?: string) => void }> = [];
	private stage = new Map<string, string>();
	private sessionTarget = new Map<string, string>();
	private sessionDoc = new Map<string, string>();
	private pending = new Map<string, { sessionId: string; url: string }>();
	private body = new Map<string, Buffer>();

	constructor(mainUrl: string) {
		this.mainUrl = mainUrl;
	}

	async send(method: string, params: CdpParams = {}, sessionId?: string): Promise<CdpResult> {
		if (method === "Runtime.enable") throw new Error("Runtime.enable must never be sent");
		this.sent.push({ method, params, ...(sessionId ? { sessionId } : {}) });
		switch (method) {
			case "Target.getTargets":
				return { targetInfos: [{ targetId: "main", type: "page", title: "Chapter 3", url: this.mainUrl }] };
			case "Target.createTarget":
				return { targetId: `hidden-${++this.nextId}` };
			case "Target.attachToTarget": {
				const id = `session-${++this.nextId}`;
				this.sessionTarget.set(id, String(params.targetId));
				return { sessionId: id };
			}
			case "Fetch.enable": {
				const patterns = params.patterns as Array<{ requestStage?: string }> | undefined;
				this.stage.set(sessionId ?? "", patterns?.[0]?.requestStage ?? "Request");
				return {};
			}
			case "Page.navigate": {
				const url = String(params.url ?? "");
				if (!sessionId || !this.sessionTarget.has(sessionId)) return {};
				const requestId = `req-${++this.nextId}`;
				this.pending.set(requestId, { sessionId, url });
				const frameId = this.sessionTarget.get(sessionId);
				if (this.stage.get(sessionId) === "Response") {
					const file = this.files.get(url);
					const page = this.pages.get(url);
					const busy = this.busy.get(url) ?? 0;
					if (busy > 0) this.busy.set(url, busy - 1);
					if (file) this.body.set(requestId, file);
					else if (page && this.serveHtml) this.body.set(requestId, Buffer.from(this.htmlFor(url)));
					setTimeout(() => this.emit("Fetch.requestPaused", {
						requestId,
						frameId,
						request: { url, method: "GET" },
						responseStatusCode: busy > 0 ? 429 : file || page ? 200 : 404,
						responseHeaders: [{ name: "content-type", value: file ? (/\.jpe?g$/i.test(url) ? "image/jpeg" : "application/pdf") : "text/html" }],
					}, sessionId), 0);
				} else {
					setTimeout(() => this.emit("Fetch.requestPaused", { requestId, frameId, request: { url, method: "GET" } }, sessionId), 0);
				}
				return {};
			}
			case "Fetch.continueRequest": {
				const request = this.pending.get(String(params.requestId));
				if (request) {
					this.sessionDoc.set(request.sessionId, request.url);
					this.pagesRead.push(request.url);
					setTimeout(() => this.emit("Page.loadEventFired", {}, request.sessionId), 0);
				}
				return {};
			}
			case "Fetch.getResponseBody": {
				const bytes = this.body.get(String(params.requestId)) ?? Buffer.alloc(0);
				return { body: bytes.toString("base64"), base64Encoded: true };
			}
			case "DOM.getDocument":
				return { root: this.documentFor(this.sessionDoc.get(sessionId ?? "") ?? (this.sessionTarget.get(sessionId ?? "") === "main" ? this.mainUrl : "")) };
			case "Accessibility.getFullAXTree": {
				// The agent's own tab: the main page's links, numbered like its DOM.
				const page = this.pages.get(this.mainUrl) ?? { title: "", links: [] };
				const links = page.links.map((link, index) => ({ nodeId: `l${index}`, parentId: "root", role: { value: "link" }, name: { value: link.text }, backendDOMNodeId: 1000 + index, childIds: [] }));
				return { nodes: [{ nodeId: "root", role: { value: "RootWebArea" }, name: { value: page.title }, childIds: links.map((node) => node.nodeId) }, ...links] };
			}
			case "Page.addScriptToEvaluateOnNewDocument":
				return { identifier: "script-1" };
			case "Browser.getWindowForTarget":
				return { windowId: 1, bounds: { left: 0, top: 0, width: 1280, height: 900 } };
			case "Runtime.evaluate": {
				const expression = String(params.expression ?? "");
				if (expression.includes("__cramseshAgentBlocker")) return { result: { value: true } };
				return { result: { value: { title: "Chapter 3", url: this.mainUrl } } };
			}
			default:
				return {};
		}
	}

	/** The page as its server sends it: the same parts as its DOM. */
	htmlFor(url: string): string {
		const page = this.pages.get(url) ?? { title: "", links: [] };
		const anchors = (where?: FakeLink["inside"]) => page.links.filter((link) => link.inside === where).map((link) => `<a href="${link.href}">${link.text}</a>`).join("");
		const pictures = (page.images ?? []).map((image) => `<img src="${image.src}" alt="${image.alt}">`).join("");
		return `<!DOCTYPE html><html><head><title>${page.title}</title></head><body><nav>${anchors("nav")}</nav><div class="folder-breadcrumbs">${anchors("breadcrumb")}</div><div class="course-material-navigator"><div class="navigator-buttons">${anchors("toolbar")}</div></div><div id="main">${anchors(undefined)}${pictures}</div></body></html>`;
	}

	private documentFor(url: string): Record<string, unknown> {
		const page = this.pages.get(url) ?? { title: "", links: [] };
		const anchor = (link: FakeLink) => ({ nodeType: 1, nodeName: "A", backendNodeId: 1000 + page.links.indexOf(link), attributes: ["href", link.href], children: [{ nodeType: 3, nodeName: "#text", nodeValue: link.text }] });
		const content = page.links.filter((link) => !link.inside).map(anchor);
		const menu = page.links.filter((link) => link.inside === "nav").map(anchor);
		const crumbs = page.links.filter((link) => link.inside === "breadcrumb").map(anchor);
		const pager = page.links.filter((link) => link.inside === "toolbar").map(anchor);
		return {
			nodeType: 9,
			nodeName: "#document",
			documentURL: url,
			children: [{
				nodeType: 1,
				nodeName: "HTML",
				attributes: [],
				children: [
					{ nodeType: 1, nodeName: "HEAD", attributes: [], children: [{ nodeType: 1, nodeName: "TITLE", attributes: [], children: [{ nodeType: 3, nodeName: "#text", nodeValue: page.title }] }] },
					{
						nodeType: 1,
						nodeName: "BODY",
						attributes: [],
						children: [
							{ nodeType: 1, nodeName: "NAV", attributes: [], children: menu },
							{ nodeType: 1, nodeName: "DIV", attributes: ["class", "folder-breadcrumbs"], children: crumbs },
							{ nodeType: 1, nodeName: "DIV", attributes: ["class", "course-material-navigator"], children: [{ nodeType: 1, nodeName: "DIV", attributes: ["class", "navigator-buttons"], children: pager }] },
							{ nodeType: 1, nodeName: "DIV", attributes: ["id", "main"], children: content },
						],
					},
				],
			}],
		};
	}

	on(method: string, handler: (params: CdpResult, sessionId?: string) => void, sessionId?: string): () => void {
		const subscription = { method, handler, ...(sessionId ? { sessionId } : {}) };
		this.handlers.push(subscription);
		return () => {
			const index = this.handlers.indexOf(subscription);
			if (index >= 0) this.handlers.splice(index, 1);
		};
	}

	onClose(): () => void {
		return () => {};
	}

	close(): void {
		this.connected = false;
	}

	emit(method: string, params: CdpResult, sessionId?: string): void {
		for (const subscription of [...this.handlers]) {
			if (subscription.method !== method) continue;
			if (subscription.sessionId !== undefined && subscription.sessionId !== sessionId) continue;
			subscription.handler(params, sessionId);
		}
	}
}

async function start(connection: FolderFake, dir: string) {
	setBrowserDriverForTests(null);
	resetBrowserForTests();
	resetBrowserRunQueueForTests();
	setBrowserConnectionForTests(connection);
	const browser = agentBrowser(new AbortController().signal, { fetchTimeoutMs: 1_000 });
	await browser.begin("chat-1", "save chapter 3", { dir });
	return browser;
}

/** A Schoology-shaped chapter: breadcrumbs, a menu, subfolders three deep, items and a direct file. */
function chapter(): FolderFake {
	const folder = (f: number) => `${SITE}/course/1/materials?f=${f}`;
	const item = (id: number) => `${SITE}/course/2/materials/gp/${id}`;
	const attachment = (id: number) => `${SITE}/attachment/${id}/source/f${id}.pdf`;
	const fake = new FolderFake(folder(10));
	fake.pages.set(folder(10), {
		title: "Chapter 3",
		links: [
			{ href: folder(1), text: "Materials", inside: "breadcrumb" },
			{ href: folder(99), text: "Other chapter", inside: "nav" },
			{ href: folder(98), text: "Next", inside: "toolbar" },
			{ href: folder(11), text: "3.1" },
			{ href: item(100), text: "3.1 textbook" },
			{ href: `${item(100)}#comments`, text: "Comments" },
			{ href: attachment(300), text: "Chapter 3 review.pdf" },
		],
	});
	fake.pages.set(folder(11), { title: "3.1", links: [{ href: folder(10), text: "Chapter 3", inside: "breadcrumb" }, { href: item(101), text: "3.1 answers" }, { href: folder(13), text: "Extra" }] });
	fake.pages.set(folder(13), { title: "Extra", links: [{ href: item(103), text: "Extra practice" }, { href: folder(14), text: "Deeper" }] });
	fake.pages.set(folder(14), { title: "Deeper", links: [{ href: item(104), text: "Too deep" }] });
	fake.pages.set(folder(98), { title: "Chapter 4", links: [{ href: item(105), text: "Next chapter's notes" }] });
	fake.pages.set(item(100), { title: "3.1 textbook", links: [{ href: attachment(200), text: "phys12_c03_3_1.pdf" }, { href: attachment(999), text: "Syllabus.pdf", inside: "nav" }] });
	fake.pages.set(item(101), { title: "3.1 answers", links: [{ href: attachment(201), text: "3.1 Answers.pdf" }] });
	fake.pages.set(item(103), { title: "Extra practice", links: [{ href: attachment(203), text: "extra.pdf" }] });
	fake.pages.set(item(104), { title: "Too deep", links: [{ href: attachment(204), text: "deep.pdf" }] });
	for (const id of [200, 201, 203, 204, 300, 999]) fake.files.set(attachment(id), PDF);
	return fake;
}

test("saveFolder saves every file two levels down, in one call, skipping menus and breadcrumbs", async () => {
	const fake = chapter();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-browse-folder-"));
	const browser = await start(fake, dir);
	try {
		const result = await browser.saveFolder();
		assert.equal(result.folder, "Chapter 3");
		assert.deepEqual(result.failed, []);
		const names = result.saved.map((item) => item.name).sort();
		assert.deepEqual(names, ["f200.pdf", "f201.pdf", "f203.pdf", "f300.pdf"]);
		for (const item of result.saved) assert.equal(fs.readFileSync(item.path).subarray(0, 4).toString(), "%PDF");
		const read = new Set(fake.pagesRead);
		assert.ok(!read.has(`${SITE}/course/1/materials?f=1`), "breadcrumbs are not followed up");
		assert.ok(!read.has(`${SITE}/course/1/materials?f=99`), "menu links are not followed");
		assert.ok(!read.has(`${SITE}/course/1/materials?f=98`), "Prev/Next to the neighbouring folder is not followed");
		assert.ok(!read.has(`${SITE}/course/1/materials?f=14`), "three levels down is too deep");
		assert.equal(fake.pagesRead.filter((url) => url.endsWith("/gp/100")).length, 1, "an item linked twice is read once");
		assert.ok(!fake.sent.some((entry) => entry.method === "Runtime.enable"));
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a folder page's view lists what is inside its folders, numbered after the page, without menus or Prev/Next", async () => {
	const fake = chapter();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-browse-folder-"));
	const browser = await start(fake, dir);
	try {
		const snap = await browser.snapshot();
		const peeks = await browser.peekFolders();
		assert.deepEqual(peeks.map((peek) => peek.folder), ["3.1"], "only the page's own subfolder; not the menu, breadcrumbs or Next");
		const items = peeks[0]!.items;
		assert.deepEqual(items.map((item) => [item.role, item.name]), [["link", "3.1 answers"], ["folder", "Extra"]], "the breadcrumb back up is left out");
		const first = Math.max(...snap.elements.map((element) => element.ref)) + 1;
		assert.deepEqual(items.map((item) => item.ref), [first, first + 1]);
		assert.ok(!fake.pagesRead.some((url) => url.endsWith("f=13")), "one level down only when the pages are drawn by scripts");

		const saved = await browser.saveFile(first);
		assert.deepEqual(saved.map((item) => item.name), ["f201.pdf"], "a listed item is saved without opening its folder");

		const readsBefore = fake.pagesRead.filter((url) => url.endsWith("f=11")).length;
		await browser.snapshot();
		const again = await browser.peekFolders();
		assert.deepEqual(again[0]!.items.map((item) => item.name), ["3.1 answers", "Extra"]);
		assert.equal(fake.pagesRead.filter((url) => url.endsWith("f=11")).length, readsBefore, "a folder is read once per run");

		await browser.snapshot();
		await assert.rejects(browser.saveFile(first + 5), BrowseRefusal, "numbers past the list are refused");
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("pages that come whole in their HTML are read without loading them: two folder levels listed, a file page saved directly", async () => {
	const fake = chapter();
	fake.serveHtml = true;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-browse-folder-"));
	const browser = await start(fake, dir);
	try {
		const snap = await browser.snapshot();
		const peeks = await browser.peekFolders();
		assert.deepEqual(peeks.map((peek) => peek.folder), ["3.1", "3.1 › Extra"], "a folder's own folders are listed too, under it");
		assert.deepEqual(peeks[1]!.items.map((item) => [item.role, item.name]), [["link", "Extra practice"], ["folder", "Deeper"]]);
		const first = Math.max(...snap.elements.map((element) => element.ref)) + 1;
		assert.deepEqual(peeks.flatMap((peek) => peek.items.map((item) => item.ref)), [first, first + 1, first + 2, first + 3], "numbered after the page, in order");
		assert.ok(!fake.pagesRead.some((url) => url.endsWith("f=14")), "two levels only");

		const saved = await browser.saveFile(first + 2);
		assert.deepEqual(saved.map((item) => item.name), ["f203.pdf"], "an item two levels down is saved from the list");
		assert.deepEqual(fake.pagesRead, [], "no page was loaded in a hidden tab");
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("an image item saves its own picture through the page's HTML, not the lightbox preview, without loading the page", async () => {
	const site = chapter();
	site.serveHtml = true;
	const itemUrl = `${SITE}/course/2/materials/gp/700`;
	const preview = `${SITE}/attachment/700/lightbox_preview.jpg`;
	const picture = `${SITE}/attachment/700/source/board.jpg`;
	site.pages.get(`${SITE}/course/1/materials?f=10`)!.links.push({ href: itemUrl, text: "Photo of the board" });
	// A Schoology image item: the content links the site's small preview, and the
	// HTML shows the real picture (seen live 2026-12-16: saves came out as lightbox_preview.jpg).
	site.pages.set(itemUrl, {
		title: "Photo of the board",
		links: [{ href: preview, text: "Open the picture" }],
		images: [{ src: picture, alt: "The board" }],
	});
	site.files.set(preview, JPEG);
	site.files.set(picture, JPEG);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-browse-folder-"));
	const browser = await start(site, dir);
	try {
		const result = await browser.saveFolder();
		assert.deepEqual(result.failed, []);
		const names = result.saved.map((item) => item.name).sort();
		assert.deepEqual(names, ["board.jpg", "f200.pdf", "f201.pdf", "f203.pdf", "f300.pdf"], "the real picture, not its preview");
		assert.ok(!site.pagesRead.includes(itemUrl), "the image item page was never loaded in a hidden tab");
		assert.equal(result.pages.loaded, 0, "every page came from its own HTML");
		const image = result.saved.find((item) => item.name === "board.jpg")!;
		assert.equal(image.timing?.page, "html", "the picture's save says its page came from the HTML");
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a file read without saving lands outside the save folder and is gone when the run ends", async () => {
	const fake = chapter();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-browse-folder-"));
	const browser = await start(fake, dir);
	let readPath = "";
	try {
		const snap = await browser.snapshot();
		await browser.peekFolders();
		const first = Math.max(...snap.elements.map((element) => element.ref)) + 1;
		const read = await browser.readFile(first);
		assert.deepEqual(read.map((item) => item.name), ["f201.pdf"]);
		readPath = read[0]!.path;
		assert.ok(fs.existsSync(readPath), "the copy is there to read");
		assert.ok(!path.resolve(readPath).startsWith(path.resolve(dir)), "never in the save folder");
		assert.deepEqual(fs.readdirSync(dir), [], "nothing saved");
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
	assert.ok(!fs.existsSync(readPath), "the run's scratch copies are removed when it ends");
});

test("contentFilesFromHtml reads a page's content links and pictures, never its menus, toolbars, dropdowns or templates", () => {
	const html = `<html><head><title> Unit 2 | School </title></head><body>
		<header><a href="/home">Home</a><img src="/logo.png" alt="Logo"></header>
		<div class="dropdown-view course-materials-folders"><a href="/course/1/materials?f=7">Unit 3</a></div>
		<span id="toolbar-folder-up"><a href="/course/1/materials">Up</a></span>
		<template><a href="/course/1/materials?f=9">Drawn later</a><img src="/late.jpg" alt="Late"></template>
		<div id="main"><a href="/course/1/materials?f=8">Test   Outline</a><a href="gp/5">Notes.docx</a><img src="/course/1/photo.jpg" alt=" The board "></div>
	</body></html>`;
	const read = contentFilesFromHtml(html, `${SITE}/course/1/materials?f=2`);
	assert.equal(read.title, "Unit 2 | School");
	assert.deepEqual(read.links, [
		{ href: `${SITE}/course/1/materials?f=8`, text: "Test Outline" },
		{ href: `${SITE}/course/1/gp/5`, text: "Notes.docx" },
	]);
	assert.deepEqual(read.pictures, [{ href: `${SITE}/course/1/photo.jpg`, text: "The board" }], "only pictures in the page's content count");
});

test("saveFolder refuses to start on an off-limits page and reports pages it couldn't read", async () => {
	const fake = chapter();
	fake.mainUrl = "https://accounts.google.com/signin";
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-browse-folder-"));
	const browser = await start(fake, dir);
	try {
		await assert.rejects(browser.saveFolder(), /off-limits|sign/i);
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}

	const site = chapter();
	// An item that sends the hidden tab to a sign-in page.
	site.pages.get(`${SITE}/course/1/materials?f=10`)!.links.push({ href: `${SITE}/course/2/materials/gp/500`, text: "Locked" });
	const original = site.send.bind(site);
	site.send = async (method, params = {}, sessionId) => {
		if (method === "Page.navigate" && String(params.url).endsWith("/gp/500")) {
			return original(method, { ...params, url: "https://accounts.google.com/ServiceLogin" }, sessionId);
		}
		return original(method, params, sessionId);
	};
	const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "lh-browse-folder-"));
	const browser2 = await start(site, dir2);
	try {
		const result = await browser2.saveFolder();
		assert.equal(result.saved.length, 4, "the other files still save");
		assert.equal(result.failed.length, 1);
		assert.match(result.failed[0]!, /^Locked: /);
		assert.ok(!site.pagesRead.includes("https://accounts.google.com/ServiceLogin"), "the sign-in page never loaded");
	} finally {
		await browser2.end();
		fs.rmSync(dir2, { recursive: true, force: true });
	}
});

test("a Schoology item page whose viewer links come before the file still gives up the file", async () => {
	const site = chapter();
	// Live Schoology (2026-12-14): the embedded viewer's "Skip to Content" and
	// the VIEW button link to /attachment/<id>/docviewer, ahead of the file.
	const page = site.pages.get(`${SITE}/course/2/materials/gp/100`)!;
	page.links.unshift({ href: `${SITE}/attachment/200/docviewer#main-content-wrapper`, text: "Skip to Content" });
	page.links.push({ href: `${SITE}/attachment/200/docviewer`, text: "VIEW" });
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-browse-folder-"));
	const browser = await start(site, dir);
	try {
		const result = await browser.saveFolder();
		assert.deepEqual(result.failed, []);
		assert.deepEqual(result.saved.map((item) => item.name).sort(), ["f200.pdf", "f201.pdf", "f203.pdf", "f300.pdf"]);
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a file the site answers 429 for is tried again and saved; one that stays busy is reported", async () => {
	const site = chapter();
	site.busy.set(`${SITE}/attachment/300/source/f300.pdf`, 1);
	site.busy.set(`${SITE}/attachment/201/source/f201.pdf`, 99);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-browse-folder-"));
	const browser = await start(site, dir);
	try {
		const result = await browser.saveFolder();
		assert.deepEqual(result.saved.map((item) => item.name).sort(), ["f200.pdf", "f203.pdf", "f300.pdf"], "the once-busy file is saved on its retry");
		assert.equal(result.failed.length, 1);
		assert.match(result.failed[0]!, /busy \(too many requests\)/);
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a link material that heads to a Google Doc saves the Doc's export without loading the editor", async () => {
	const site = chapter();
	const linkItem = `${SITE}/course/2/materials/link/view/600`;
	const editor = "https://docs.google.com/document/d/DOC600/copy";
	site.pages.get(`${SITE}/course/1/materials?f=10`)!.links.push({ href: linkItem, text: "Jim and Andy Worksheet" });
	site.files.set("https://docs.google.com/document/d/DOC600/export?format=pdf", PDF);
	const original = site.send.bind(site);
	site.send = async (method, params = {}, sessionId) => {
		// The link material redirects its hidden tab to Google's make-a-copy page.
		if (method === "Page.navigate" && String(params.url) === linkItem) {
			return original(method, { ...params, url: editor }, sessionId);
		}
		return original(method, params, sessionId);
	};
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-browse-folder-"));
	const browser = await start(site, dir);
	try {
		const result = await browser.saveFolder();
		assert.deepEqual(result.failed, []);
		assert.equal(result.saved.length, 5, "the four chapter files and the Doc");
		assert.ok(result.saved.some((item) => item.source === editor), "the Doc is saved from its own address");
		assert.ok(!site.pagesRead.includes(editor), "the editor page never loaded");
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// ─── Copied e-book pages: the problems file, the page picture, figure crops ─

const { writeCopiedProblems, figureRect } = await import("../src/server/browse-save.ts");

test("figure boxes are clamped to the picture and tiny boxes dropped", () => {
	assert.deepEqual(figureRect({ left: 0.1, top: 0.2, width: 0.5, height: 0.5 }, 200, 100), { x: 20, y: 20, width: 100, height: 50 });
	assert.deepEqual(figureRect({ left: 0.8, top: 0.8, width: 0.5, height: 0.5 }, 200, 100), { x: 160, y: 80, width: 40, height: 20 }, "clamped at the edge");
	assert.equal(figureRect({ left: 0.5, top: 0.5, width: 0.01, height: 0.01 }, 200, 100), null, "too small");
	assert.equal(figureRect({ left: Number.NaN, top: 0, width: 1, height: 1 }, 200, 100), null);
});

test("writeCopiedProblems writes the Markdown, the page picture and each figure crop; nothing when there are no problems", async () => {
	const { createCanvas } = await import("@napi-rs/canvas");
	const canvas = createCanvas(200, 100);
	const ctx = canvas.getContext("2d");
	ctx.fillStyle = "#fff";
	ctx.fillRect(0, 0, 200, 100);
	ctx.fillStyle = "#000";
	ctx.fillRect(20, 20, 100, 50);
	const png = canvas.toBuffer("image/png").toString("base64");
	const capture = { png, url: "https://www.mynelson.com/book", title: "Physics 12" };
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-copy-"));
	try {
		const date = new Date("2026-12-01T15:00:00Z");
		assert.equal(await writeCopiedProblems(dir, capture, { pages: "142–143", problems: [] }, date), null);
		assert.deepEqual(fs.readdirSync(dir), []);

		const written = await writeCopiedProblems(dir, capture, {
			pages: "142–143",
			problems: [
				{ label: "12", text: "A 1200 kg car rounds a curve.", figures: [{ left: 0.1, top: 0.2, width: 0.5, height: 0.5 }] },
				{ text: "Explain why the passenger feels pushed outward." },
			],
		}, date);
		assert.ok(written);
		assert.equal(written.item.kind, "problems");
		const md = fs.readFileSync(written.item.path, "utf8");
		assert.match(md, /^# Problems from Physics 12, pages 142–143\n\nSource: https:\/\/www\.mynelson\.com\/book\n/);
		assert.match(md, /## 12\n\nA 1200 kg car rounds a curve\.\n/);
		assert.match(md, /## Problem 2\n\nExplain why/);
		const base = written.item.name.slice(0, -3);
		assert.ok(md.includes(`Page picture: ![Pages](${base}-pages.png)`));
		assert.ok(md.includes(`![Figure 1](${base}-fig-1.png)`));
		const { loadImage } = await import("@napi-rs/canvas");
		const figure = await loadImage(fs.readFileSync(path.join(dir, `${base}-fig-1.png`)));
		assert.equal(figure.width, 100);
		assert.equal(figure.height, 50);
		assert.ok(fs.existsSync(path.join(dir, `${base}-pages.png`)));
		assert.equal(written.markdown, md);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
