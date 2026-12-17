/**
 * Browser agent stage 4 — the save mechanics (fake transport): Google export
 * mapping, the download's allow→deny window, type/size/signature checks,
 * Windows filename rules, and the problems Markdown with figure PNGs.
 * Runtime.enable is never sent (the fake throws on it).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import type { CdpConnection, CdpParams, CdpResult } from "../src/server/cdp-client.ts";

const testData = fs.mkdtempSync(path.join(os.tmpdir(), "lh-browse-save-data-"));
process.env.LH_DATA_DIR = testData;
after(() => fs.rmSync(testData, { recursive: true, force: true }));

const { agentBrowser, resetBrowserRunQueueForTests } = await import("../src/server/browse-page.ts");
const { BrowseRefusal } = await import("../src/server/browse-page.contract.ts");
type SaveTarget = import("../src/server/browse-page.contract.ts").SaveTarget;
const {
	exportUrlFor,
	problemsFilename,
	sanitizeWindowsFilename,
	uniqueFilename,
} = await import("../src/server/browse-save.ts");
const {
	setBrowserDriverForTests,
	setBrowserConnectionForTests,
	resetBrowserForTests,
} = await import("../src/server/browser-session.ts");

// ─── A fake CDP connection with a scripted download ─────────────────────────

interface FakeTarget {
	targetId: string;
	type: string;
	title: string;
	url: string;
}

interface DownloadPlan {
	outcome: "completed" | "canceled" | "none" | "offlimits";
	suggestedFilename?: string;
	bytes?: Buffer;
}

interface FetchStep {
	status: number;
	/** The request address for this step (defaults to the navigation URL). */
	url?: string;
	contentType?: string;
	contentDisposition?: string;
	contentLength?: number;
	location?: string;
	body?: Buffer;
}

interface FetchPlan {
	steps: FetchStep[];
}

const PDF_BYTES = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from("% fake pdf body\n")]);

/** An ODF archive's opening bytes: a stored "mimetype" part as the first ZIP
 *  entry, then the document type (the layout every ODF producer writes). */
function odfBytes(mime = "application/vnd.oasis.opendocument.text"): Buffer {
	const head = Buffer.alloc(38);
	head.writeUInt32LE(0x04034b50, 0);
	head.writeUInt16LE(20, 4);
	head.writeUInt16LE(8, 26); // file name length
	head.write("mimetype", 30, "latin1");
	return Buffer.concat([head, Buffer.from(mime, "latin1")]);
}
const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString("base64");

const allConnections: FakeConnection[] = [];

class FakeConnection implements CdpConnection {
	connected = true;
	sent: Array<{ method: string; params: CdpParams; sessionId?: string }> = [];
	targets: FakeTarget[];
	sessions = new Map<string, string>();
	doc: { title: string; url: string };
	axNodes: unknown[] = [];
	domNodes = new Map<number, { nodeName: string; attributes: string[] }>();
	quads = new Map<number, number[][]>();
	boxModels = new Map<number, number[]>();
	screenshot = PNG_BASE64;
	history = { currentIndex: 0, entries: [{ id: 100, url: "https://canvas.example/courses/1" }] };
	windowId = 1;
	windowBounds: Record<string, unknown> = { left: 80, top: 60, width: 1280, height: 900 };
	blockerFlag = false;
	blockerIds = 0;

	/** The download the next Target.createTarget should perform. */
	plan: DownloadPlan | null = null;
	downloadPath = "";
	lastGuid = "";
	/** Responses the Fetch path sees, in order (null = no Document response). */
	fetchPlan: FetchPlan | null = null;
	fetchSession = "";
	fetchIndex = 0;
	fetchUrl = "";
	fetchRequestId = "";
	fetchStepBody = "";
	fetchContinues = 0;
	fetchBodies = 0;
	fetchFailed = "";

	private handlers: Array<{ method: string; sessionId?: string; handler: (params: CdpResult, sessionId?: string) => void }> = [];
	private closeHandlers = new Set<() => void>();
	private nextId = 0;
	private guidCounter = 0;
	activeTargetId: string;

	constructor(targets: FakeTarget[]) {
		this.targets = targets;
		this.activeTargetId = targets[0]?.targetId ?? "";
		this.doc = { title: targets[0]?.title ?? "", url: targets[0]?.url ?? "" };
		allConnections.push(this);
	}

	async send(method: string, params: CdpParams = {}, sessionId?: string): Promise<CdpResult> {
		if (method === "Runtime.enable") throw new Error("Runtime.enable must never be sent");
		this.sent.push({ method, params, ...(sessionId ? { sessionId } : {}) });
		switch (method) {
			case "Target.getTargets":
				return { targetInfos: [...this.targets].reverse() };
			case "Target.attachToTarget": {
				const targetId = String(params.targetId);
				let id = this.sessions.get(targetId);
				if (!id) {
					id = `session-${++this.nextId}`;
					this.sessions.set(targetId, id);
				}
				return { sessionId: id };
			}
			case "Target.createTarget": {
				const targetId = `created-${++this.nextId}`;
				const url = typeof params.url === "string" ? params.url : "about:blank";
				this.targets.push({ targetId, type: "page", title: "", url });
				// The Fetch path opens about:blank first; the download plan
				// belongs to the fallback's direct-download target.
				if (this.plan && url !== "about:blank") {
					const plan = this.plan;
					// Let createTarget resolve (so the target id is known) before
					// the events arrive, like a real browser.
					setTimeout(() => this.runDownload(targetId, plan), 0);
					this.plan = null;
				}
				return { targetId };
			}
			case "Fetch.enable":
				this.fetchSession = sessionId ?? "";
				return {};
			case "Fetch.disable":
				this.fetchSession = "";
				return {};
			case "Fetch.continueRequest":
				this.fetchContinues++;
				this.fetchIndex++;
				setTimeout(() => this.emitFetchPaused(), 0);
				return {};
			case "Fetch.getResponseBody":
				this.fetchBodies++;
				return { body: this.fetchStepBody, base64Encoded: true };
			case "Fetch.failRequest":
				this.fetchFailed = String(params.errorReason ?? "");
				return {};
			case "Target.closeTarget":
				this.targets = this.targets.filter((target) => target.targetId !== params.targetId);
				return { success: true };
			case "Target.activateTarget": {
				const targetId = String(params.targetId);
				const target = this.targets.find((candidate) => candidate.targetId === targetId);
				this.activeTargetId = targetId;
				if (target) this.doc = { title: target.title, url: target.url };
				return {};
			}
			case "Browser.getWindowForTarget":
				return { windowId: this.windowId, bounds: this.windowBounds };
			case "Browser.setDownloadBehavior":
				if (typeof params.downloadPath === "string") this.downloadPath = params.downloadPath;
				return {};
			case "Browser.setWindowBounds":
			case "Page.enable":
			case "Accessibility.enable":
			case "DOM.scrollIntoViewIfNeeded":
			case "Runtime.addBinding":
			case "Page.removeScriptToEvaluateOnNewDocument":
				return {};
			case "Page.addScriptToEvaluateOnNewDocument":
				return { identifier: `script-${++this.blockerIds}` };
			case "Accessibility.getFullAXTree":
				return { nodes: this.axNodes };
			case "DOM.describeNode": {
				const node = this.domNodes.get(Number(params.backendNodeId));
				return { node: node ?? { nodeName: "DIV", attributes: [] } };
			}
			case "DOM.getContentQuads":
				return { quads: this.quads.get(Number(params.backendNodeId)) ?? [] };
			case "DOM.getBoxModel": {
				const border = this.boxModels.get(Number(params.backendNodeId));
				return border ? { model: { border } } : {};
			}
			case "Page.captureScreenshot":
				return { data: this.screenshot };
			case "Page.getLayoutMetrics":
				return { cssVisualViewport: { clientWidth: 1280, clientHeight: 900 } };
			case "Page.navigate": {
				const url = String(params.url ?? "");
				if (sessionId && sessionId === this.fetchSession) {
					// The Fetch path navigates its own background target.
					this.fetchUrl = url;
					this.fetchIndex = 0;
					setTimeout(() => this.emitFetchPaused(), 0);
					return {};
				}
				this.doc = { url, title: this.doc.title };
				return {};
			}
			case "Page.getNavigationHistory":
				return { currentIndex: this.history.currentIndex, entries: this.history.entries };
			case "Runtime.evaluate": {
				const expression = String(params.expression ?? "");
				if (expression.includes("__cramseshAgentBlocker")) return { result: { value: true } };
				return { result: { value: { title: this.doc.title, url: this.doc.url } } };
			}
			default:
				return {};
		}
	}

	on(method: string, handler: (params: CdpResult, sessionId?: string) => void, sessionId?: string): () => void {
		const subscription = { method, handler, ...(sessionId ? { sessionId } : {}) };
		this.handlers.push(subscription);
		return () => {
			const index = this.handlers.indexOf(subscription);
			if (index >= 0) this.handlers.splice(index, 1);
		};
	}

	onClose(handler: () => void): () => void {
		this.closeHandlers.add(handler);
		return () => this.closeHandlers.delete(handler);
	}

	close(): void {
		if (!this.connected) return;
		this.connected = false;
		for (const handler of [...this.closeHandlers]) handler();
		this.closeHandlers.clear();
	}

	emit(method: string, params: CdpResult = {}, sessionId?: string): void {
		for (const subscription of [...this.handlers]) {
			if (subscription.method !== method) continue;
			if (subscription.sessionId !== undefined && subscription.sessionId !== sessionId) continue;
			subscription.handler(params, sessionId);
		}
	}

	methods(): string[] {
		return this.sent.map((entry) => entry.method);
	}

	sentOf(method: string): Array<{ method: string; params: CdpParams; sessionId?: string }> {
		return this.sent.filter((entry) => entry.method === method);
	}

	private emitFetchPaused(): void {
		if (!this.fetchSession || !this.fetchPlan) return;
		const step = this.fetchPlan.steps[this.fetchIndex];
		if (!step) return;
		const body = step.body ?? Buffer.alloc(0);
		this.fetchRequestId = `fetch-${++this.nextId}`;
		this.fetchStepBody = body.toString("base64");
		const headers: Array<{ name: string; value: string }> = [];
		if (step.contentType) headers.push({ name: "content-type", value: step.contentType });
		if (step.contentDisposition) headers.push({ name: "content-disposition", value: step.contentDisposition });
		if (step.contentLength !== undefined) headers.push({ name: "content-length", value: String(step.contentLength) });
		if (step.location) headers.push({ name: "location", value: step.location });
		this.emit(
			"Fetch.requestPaused",
			{
				requestId: this.fetchRequestId,
				request: { url: step.url ?? this.fetchUrl, method: "GET" },
				responseStatusCode: step.status,
				responseHeaders: headers,
			},
			this.fetchSession,
		);
	}

	private runDownload(targetId: string, plan: DownloadPlan): void {
		if (plan.outcome === "none") return;
		if (plan.outcome === "offlimits") {
			this.emit("Target.targetInfoChanged", {
				targetInfo: { targetId, type: "page", title: "Sign in", url: "https://accounts.google.com/signin" },
			});
			return;
		}
		const guid = `guid-${++this.guidCounter}`;
		this.lastGuid = guid;
		this.emit("Browser.downloadWillBegin", {
			guid,
			url: "https://example.test/file",
			suggestedFilename: plan.suggestedFilename ?? "download.pdf",
		});
		if (plan.outcome === "canceled") {
			this.emit("Browser.downloadProgress", { guid, state: "canceled" });
			return;
		}
		if (this.downloadPath) fs.writeFileSync(path.join(this.downloadPath, guid), plan.bytes ?? PDF_BYTES);
		this.emit("Browser.downloadProgress", { guid, state: "completed" });
	}
}

function pageTarget(id: string, title: string, url: string): FakeTarget {
	return { targetId: id, type: "page", title, url };
}

interface AxOptions {
	id?: string;
	parent?: string;
	backend?: number;
	children?: string[];
	ignored?: boolean;
	props?: Array<{ name: string; value: unknown }>;
}

let axCounter = 0;

function ax(role: string, name = "", options: AxOptions = {}): Record<string, unknown> {
	const id = options.id ?? `ax-${++axCounter}`;
	return {
		nodeId: id,
		ignored: options.ignored === true,
		role: { type: "role", value: role },
		name: { type: "computedString", value: name },
		...(options.backend !== undefined ? { backendDOMNodeId: options.backend } : {}),
		...(options.parent ? { parentId: options.parent } : {}),
		...(options.children ? { childIds: options.children } : {}),
		properties: (options.props ?? []).map((prop) => ({ name: prop.name, value: { type: "boolean", value: prop.value } })),
	};
}

function savedTree(): Record<string, unknown>[] {
	return [
		ax("RootWebArea", "Stoichiometry", { id: "root", children: ["pdf", "figure"] }),
		ax("link", "Study Guide.pdf", { id: "pdf", parent: "root", backend: 15 }),
		ax("link", "Equation graph", { id: "figure", parent: "root", backend: 20 }),
	];
}

function connect(): FakeConnection {
	const connection = new FakeConnection([pageTarget("t1", "Stoichiometry", "https://canvas.example/courses/1")]);
	connection.axNodes = savedTree();
	connection.domNodes.set(15, { nodeName: "A", attributes: ["href", "/files/study-guide.pdf"] });
	connection.domNodes.set(20, { nodeName: "A", attributes: ["href", "/files/graph.png"] });
	connection.quads.set(20, [[10, 20, 110, 20, 110, 70, 10, 70]]);
	return connection;
}

async function start(
	connection: FakeConnection,
	save: SaveTarget | null,
	options: import("../src/server/browse-page.ts").AgentBrowserOptions = {},
) {
	setBrowserDriverForTests(null);
	resetBrowserForTests();
	resetBrowserRunQueueForTests();
	setBrowserConnectionForTests(connection);
	const browser = agentBrowser(new AbortController().signal, {
		// The Fetch path has no response in the fallback tests; time it out
		// quickly so the download-manager path runs.
		fetchTimeoutMs: 150,
		pageLoadTimeoutMs: 100,
		downloadStartTimeoutMs: 250,
		downloadCompleteTimeoutMs: 1_000,
		...options,
	});
	await browser.begin("chat-1", "save the material", save);
	return browser;
}

function tempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "lh-browse-save-"));
}

// ─── Google export mapping ──────────────────────────────────────────────────

test("Google editors map to their export addresses; other links are unchanged", () => {
	const table: Array<[string, string]> = [
		["https://docs.google.com/document/d/DOC1/edit", "https://docs.google.com/document/d/DOC1/export?format=pdf"],
		["https://docs.google.com/document/d/DOC1/edit?usp=sharing", "https://docs.google.com/document/d/DOC1/export?format=pdf"],
		["https://docs.google.com/presentation/d/SLIDES1/edit#slide=id.p", "https://docs.google.com/presentation/d/SLIDES1/export/pptx"],
		["https://docs.google.com/spreadsheets/d/SHEET1/edit", "https://docs.google.com/spreadsheets/d/SHEET1/export?format=pdf"],
		["https://drive.google.com/file/d/DRIVE1/view?usp=sharing", "https://drive.google.com/uc?export=download&id=DRIVE1"],
		// "Make a copy" and preview links export the original.
		["https://docs.google.com/document/d/DOC1/copy", "https://docs.google.com/document/d/DOC1/export?format=pdf"],
		["https://docs.google.com/document/d/DOC1/template/preview", "https://docs.google.com/document/d/DOC1/export?format=pdf"],
		["https://docs.google.com/presentation/d/SLIDES1/copy?usp=sharing", "https://docs.google.com/presentation/d/SLIDES1/export/pptx"],
		// The account a link names stays the account that exports.
		["https://docs.google.com/document/u/1/d/DOC1/edit", "https://docs.google.com/document/d/DOC1/export?format=pdf&authuser=1"],
		["https://docs.google.com/document/d/DOC1/edit?authuser=2", "https://docs.google.com/document/d/DOC1/export?format=pdf&authuser=2"],
		["https://docs.google.com/a/school.org/document/d/DOC1/copy", "https://docs.google.com/document/d/DOC1/export?format=pdf"],
		["https://drive.google.com/file/u/0/d/DRIVE1/view", "https://drive.google.com/uc?export=download&id=DRIVE1&authuser=0"],
		["https://drive.google.com/open?id=DRIVE1", "https://drive.google.com/uc?export=download&id=DRIVE1"],
		// A published copy has no export.
		["https://docs.google.com/document/d/e/2PACX-PUB/pub", "https://docs.google.com/document/d/e/2PACX-PUB/pub"],
		["https://canvas.example/files/1/guide.pdf", "https://canvas.example/files/1/guide.pdf"],
		["not a url", "not a url"],
	];
	for (const [href, expected] of table) assert.equal(exportUrlFor(href), expected, href);
});

test("saveFile downloads a Google Doc through its export address", async () => {
	const connection = connect();
	connection.domNodes.set(15, { nodeName: "A", attributes: ["href", "https://docs.google.com/document/d/DOC1/edit"] });
	const dir = tempDir();
	const browser = await start(connection, { dir });
	try {
		connection.plan = { outcome: "completed", suggestedFilename: "Unit 4 Notes.pdf", bytes: PDF_BYTES };
		await browser.snapshot();
		const item = (await browser.saveFile(1))[0]!;
		const created = connection.sentOf("Target.createTarget").at(-1);
		assert.equal(created?.params.url, "https://docs.google.com/document/d/DOC1/export?format=pdf");
		assert.equal(created?.params.background, true);
		assert.equal(item.name, "Unit 4 Notes.pdf");
		assert.equal(item.source, "https://docs.google.com/document/d/DOC1/edit");
		assert.equal(fs.readFileSync(item.path).subarray(0, 4).toString(), "%PDF");
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// ─── The network path (Fetch interception) ─────────────────────────────────

test("an inline PDF is read at the network layer and saved (no download manager)", async () => {
	const connection = connect();
	const dir = tempDir();
	const browser = await start(connection, { dir });
	try {
		connection.fetchPlan = { steps: [{ status: 200, contentType: "application/pdf", body: PDF_BYTES }] };
		await browser.snapshot();
		const item = (await browser.saveFile(1))[0]!;
		assert.equal(item.name, "study-guide.pdf", "the name comes from the address when there is no Content-Disposition");
		assert.equal(fs.readFileSync(item.path).subarray(0, 4).toString(), "%PDF");
		assert.equal(connection.fetchBodies, 1);
		assert.equal(connection.fetchFailed, "Aborted", "the response is aborted so the page never renders it");
		assert.equal(connection.sentOf("Fetch.disable").length, 1);
		assert.ok(connection.sentOf("Target.closeTarget").length >= 1, "the background target is closed");
		assert.equal(
			connection.sentOf("Browser.setDownloadBehavior").some((entry) => entry.params.behavior === "allowAndName"),
			false,
			"the download manager is not needed",
		);
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a Content-Disposition filename names the saved file", async () => {
	const connection = connect();
	const dir = tempDir();
	const browser = await start(connection, { dir });
	try {
		connection.fetchPlan = {
			steps: [{ status: 200, contentType: "application/pdf", contentDisposition: 'attachment; filename="Unit 4 Guide.pdf"', body: PDF_BYTES }],
		};
		await browser.snapshot();
		const item = (await browser.saveFile(1))[0]!;
		assert.equal(item.name, "Unit 4 Guide.pdf");
		assert.ok(fs.existsSync(item.path));
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a 302 SSO redirect is followed and the final file saved", async () => {
	const connection = connect();
	const dir = tempDir();
	const browser = await start(connection, { dir });
	try {
		connection.fetchPlan = {
			steps: [
				{ status: 302, location: "https://canvas.example/files/final.pdf" },
				{ status: 200, url: "https://canvas.example/files/final.pdf", contentType: "application/pdf", body: PDF_BYTES },
			],
		};
		await browser.snapshot();
		const item = (await browser.saveFile(1))[0]!;
		assert.equal(connection.fetchContinues, 1, "the redirect was continued");
		assert.equal(item.name, "final.pdf");
		assert.equal(fs.readFileSync(item.path).subarray(0, 4).toString(), "%PDF");
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a redirect to an off-limits or attempt address is refused", async () => {
	const cases: Array<[string, RegExp]> = [
		["https://mail.google.com/mail/u/0", /off-limits/],
		["https://canvas.example/courses/1/quizzes/3/take", /starts an attempt/],
	];
	for (const [location, expected] of cases) {
		const connection = connect();
		const dir = tempDir();
		const browser = await start(connection, { dir });
		try {
			connection.fetchPlan = { steps: [{ status: 302, location }] };
			await browser.snapshot();
			await assert.rejects(browser.saveFile(1), (error: unknown) => error instanceof BrowseRefusal && expected.test(error.message), location);
			assert.equal(connection.fetchBodies, 0, "the redirect target was never read");
			assert.equal(connection.fetchFailed, "Aborted");
			assert.equal(connection.sentOf("Fetch.disable").length, 1);
			assert.ok(connection.sentOf("Target.closeTarget").length >= 1);
		} finally {
			await browser.end();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("an HTML response (sign-in or viewer page) is refused with the sign-in hint", async () => {
	const connection = connect();
	const dir = tempDir();
	const browser = await start(connection, { dir });
	try {
		connection.fetchPlan = {
			steps: [{ status: 200, contentType: "text/html; charset=utf-8", body: Buffer.from("<!doctype html><html>Sign in</html>") }],
		};
		await browser.snapshot();
		await assert.rejects(
			browser.saveFile(1),
			(error: unknown) => error instanceof BrowseRefusal && error.message === "That link opened a page, not a file. If it needs a sign-in, ask the learner.",
		);
		assert.equal(connection.fetchBodies, 1, "an HTML page is read once, only for its links, never saved as a file");
		assert.equal(connection.fetchFailed, "Aborted");
		assert.deepEqual(fs.readdirSync(dir), []);
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("an oversized Content-Length is refused before the body is read", async () => {
	const connection = connect();
	const dir = tempDir();
	const browser = await start(connection, { dir });
	try {
		connection.fetchPlan = {
			steps: [{ status: 200, contentType: "application/pdf", contentLength: 50 * 1024 * 1024 + 1, body: PDF_BYTES }],
		};
		await browser.snapshot();
		await assert.rejects(browser.saveFile(1), (error: unknown) => error instanceof BrowseRefusal && /too large/.test(error.message));
		assert.equal(connection.fetchBodies, 0, "the body was never requested");
		assert.equal(connection.fetchFailed, "Aborted");
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a non-2xx response is refused with its status", async () => {
	const connection = connect();
	const dir = tempDir();
	const browser = await start(connection, { dir });
	try {
		connection.fetchPlan = { steps: [{ status: 404, contentType: "text/html" }] };
		await browser.snapshot();
		await assert.rejects(browser.saveFile(1), (error: unknown) => error instanceof BrowseRefusal && /answered 404/.test(error.message));
		assert.equal(connection.fetchFailed, "Aborted");
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// ─── The allow → deny window ────────────────────────────────────────────────

test("a save allows downloads only for its own download, then restores deny; end restores the owner's default", async () => {
	const connection = connect();
	const dir = tempDir();
	const browser = await start(connection, { dir });
	try {
		connection.plan = { outcome: "completed", suggestedFilename: "guide.pdf", bytes: PDF_BYTES };
		await browser.snapshot();
		await browser.saveFile(1);

		const calls = connection.sentOf("Browser.setDownloadBehavior").map((entry) => entry.params);
		assert.deepEqual(calls.map((params) => params.behavior), ["deny", "allowAndName", "deny"]);
		const allow = calls[1]!;
		assert.equal(allow.eventsEnabled, true);
		assert.equal(typeof allow.downloadPath, "string", "downloads go to a staging folder");
		assert.equal((allow.downloadPath as string).startsWith(os.tmpdir()), true);

		await browser.end();
		const restored = connection.sentOf("Browser.setDownloadBehavior").at(-1);
		assert.deepEqual(restored?.params, { behavior: "default" }, "the owner's own downloads work again after the run");
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a canceled download is refused and deny is restored", async () => {
	const connection = connect();
	const dir = tempDir();
	const browser = await start(connection, { dir });
	try {
		connection.plan = { outcome: "canceled", suggestedFilename: "guide.pdf" };
		await browser.snapshot();
		await assert.rejects(browser.saveFile(1), (error: unknown) => error instanceof BrowseRefusal && /couldn't be downloaded/.test(error.message));
		assert.deepEqual(connection.sentOf("Browser.setDownloadBehavior").map((entry) => entry.params.behavior), ["deny", "allowAndName", "deny"]);
		assert.deepEqual(fs.readdirSync(dir), [], "nothing lands in the save folder");
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("no download starting in time is refused and deny is restored", async () => {
	const connection = connect();
	const dir = tempDir();
	const browser = await start(connection, { dir }, { downloadStartTimeoutMs: 30 });
	try {
		connection.plan = { outcome: "none" };
		await browser.snapshot();
		await assert.rejects(browser.saveFile(1), (error: unknown) => error instanceof BrowseRefusal && /No download started/.test(error.message));
		assert.equal(connection.sentOf("Browser.setDownloadBehavior").at(-1)?.params.behavior, "deny");
		assert.deepEqual(fs.readdirSync(dir), []);
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a target that lands on an off-limits page is refused", async () => {
	const connection = connect();
	const dir = tempDir();
	const browser = await start(connection, { dir }, { downloadStartTimeoutMs: 500 });
	try {
		connection.plan = { outcome: "offlimits" };
		await browser.snapshot();
		await assert.rejects(browser.saveFile(1), (error: unknown) => error instanceof BrowseRefusal && /off-limits/.test(error.message));
		assert.equal(connection.sentOf("Browser.setDownloadBehavior").at(-1)?.params.behavior, "deny");
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// ─── Type / size / signature validation ─────────────────────────────────────

test("disallowed extensions, a signature mismatch and an oversized file are deleted and refused", async () => {
	const cases: Array<{ name: string; bytes: Buffer; options: { maxDownloadBytes?: number } }> = [
		{ name: "installer.exe", bytes: Buffer.from("MZ"), options: {} },
		{ name: "fake.pdf", bytes: Buffer.from("this is really HTML"), options: {} },
		// A ZIP that is not OpenDocument text: the mimetype says spreadsheet.
		{ name: "not-text.odt", bytes: odfBytes("application/vnd.oasis.opendocument.spreadsheet"), options: {} },
		{ name: "big.pdf", bytes: PDF_BYTES, options: { maxDownloadBytes: 4 } },
	];
	for (const entry of cases) {
		const connection = connect();
		const dir = tempDir();
		const browser = await start(connection, { dir }, entry.options);
		try {
			connection.plan = { outcome: "completed", suggestedFilename: entry.name, bytes: entry.bytes };
			await browser.snapshot();
			await assert.rejects(browser.saveFile(1), BrowseRefusal, entry.name);
			assert.deepEqual(fs.readdirSync(dir), [], `${entry.name}: nothing is kept`);
			const staged = path.join(connection.downloadPath, connection.lastGuid);
			assert.equal(fs.existsSync(staged), false, `${entry.name}: the rejected download is deleted`);
		} finally {
			await browser.end();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("allowed types pass extension + signature checks", async () => {
	const ok: Array<[string, Buffer]> = [
		["guide.pdf", PDF_BYTES],
		["slides.pptx", Buffer.from([0x50, 0x4b, 3, 4])],
		["sheet.xlsx", Buffer.from([0x50, 0x4b, 3, 4])],
		["biology-notes.odt", odfBytes()],
		["photo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
		["photo.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
		["notes.txt", Buffer.from("plain text")],
		["notes.md", Buffer.from("# heading")],
		["rows.csv", Buffer.from("a,b")],
	];
	for (const [name, bytes] of ok) {
		const connection = connect();
		const dir = tempDir();
		const browser = await start(connection, { dir });
		try {
			connection.plan = { outcome: "completed", suggestedFilename: name, bytes };
			await browser.snapshot();
			const item = (await browser.saveFile(1))[0]!;
			assert.equal(item.name, name);
			assert.ok(fs.existsSync(item.path), name);
		} finally {
			await browser.end();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
});

// ─── File names ─────────────────────────────────────────────────────────────

test("Windows filename sanitizing strips forbidden characters, trims dots/spaces and keeps the extension", () => {
	assert.equal(sanitizeWindowsFilename('a:b?c*.pdf'), "abc.pdf");
	assert.equal(sanitizeWindowsFilename("  ..name...pdf  "), "name.pdf");
	assert.equal(sanitizeWindowsFilename("bad\u0001name.txt"), "badname.txt");
	assert.equal(sanitizeWindowsFilename("///"), "download");
	const long = sanitizeWindowsFilename(`${"x".repeat(200)}.pdf`);
	assert.ok(long.length <= 120, long.length.toString());
	assert.ok(long.endsWith(".pdf"));
});

test("an existing name gets a numbered suffix instead of being overwritten", () => {
	const dir = tempDir();
	try {
		assert.equal(uniqueFilename(dir, "a.pdf"), "a.pdf");
		fs.writeFileSync(path.join(dir, "a.pdf"), "x");
		assert.equal(uniqueFilename(dir, "a.pdf"), "a (2).pdf");
		fs.writeFileSync(path.join(dir, "a (2).pdf"), "x");
		assert.equal(uniqueFilename(dir, "a.pdf"), "a (3).pdf");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("saving the same file twice keeps both with a numbered name", async () => {
	const connection = connect();
	const dir = tempDir();
	const browser = await start(connection, { dir });
	try {
		for (let index = 0; index < 2; index++) {
			connection.plan = { outcome: "completed", suggestedFilename: "Unit 4: Guide?.pdf", bytes: PDF_BYTES };
			await browser.snapshot();
			await browser.saveFile(1);
		}
		assert.deepEqual(fs.readdirSync(dir).sort(), ["Unit 4 Guide", "Unit 4 Guide (2)"].map((name) => `${name}.pdf`).sort());
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// ─── Problems ───────────────────────────────────────────────────────────────

test("saveProblems writes the Markdown header, each problem and its figure PNG", async () => {
	const connection = connect();
	const dir = tempDir();
	const when = new Date(2026, 10, 29, 14, 5, 9);
	const browser = await start(connection, { dir }, { now: () => when });
	try {
		await browser.snapshot();
		const item = await browser.saveProblems([
			{ label: "3", text: "Balance: H2 + O2 → H2O", figures: [2] },
			{ text: "How many moles are in 18 g of water?" },
		]);
		assert.equal(item.kind, "problems");
		assert.equal(item.name, "problems-stoichiometry-20261129-140509.md");
		assert.equal(item.source, "https://canvas.example/courses/1");

		const expected =
			`# Problems from Stoichiometry\n\nSource: https://canvas.example/courses/1\nSaved: ${when.toISOString()}\n\n` +
			"## 3\n\nBalance: H2 + O2 → H2O\n\n" +
			"![Figure 1](problems-stoichiometry-20261129-140509-fig-1.png)\n\n" +
			"## Problem 2\n\nHow many moles are in 18 g of water?\n";
		assert.equal(fs.readFileSync(item.path, "utf-8"), expected);

		const figurePath = path.join(dir, "problems-stoichiometry-20261129-140509-fig-1.png");
		assert.deepEqual(fs.readFileSync(figurePath), Buffer.from(PNG_BASE64, "base64"));

		const clip = connection.sentOf("Page.captureScreenshot").at(-1)?.params;
		assert.deepEqual(clip?.clip, { x: 10, y: 20, width: 100, height: 50, scale: 1 });
		assert.equal(clip?.captureBeyondViewport, true);
		assert.equal(clip?.format, "png");
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("saveProblems refuses an unknown figure ref and writes nothing", async () => {
	const connection = connect();
	const dir = tempDir();
	const browser = await start(connection, { dir });
	try {
		await browser.snapshot();
		await assert.rejects(
			browser.saveProblems([{ text: "Use the diagram", figures: [99] }]),
			(error: unknown) => error instanceof BrowseRefusal && /99/.test(error.message) && /latest snapshot/.test(error.message),
		);
		assert.deepEqual(fs.readdirSync(dir), [], "nothing is written");
		assert.equal(connection.sentOf("Page.captureScreenshot").filter((entry) => entry.params.format === "png").length, 0);
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("saveProblems validates the problem list", async () => {
	const connection = connect();
	const dir = tempDir();
	const browser = await start(connection, { dir });
	try {
		await browser.snapshot();
		await assert.rejects(browser.saveProblems([]), BrowseRefusal);
		await assert.rejects(browser.saveProblems([{ text: "   " }]), BrowseRefusal);
		await assert.rejects(browser.saveProblems([{ text: "x".repeat(8_001) }]), BrowseRefusal);
		const many = Array.from({ length: 41 }, (_, index) => ({ text: `Problem ${index}` }));
		await assert.rejects(browser.saveProblems(many), BrowseRefusal);
		assert.deepEqual(fs.readdirSync(dir), []);
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("problemsFilename slugs the title and stamps the local time", () => {
	assert.equal(problemsFilename("Unit 4 Review!", new Date(2026, 0, 2, 3, 4, 5)), "problems-unit-4-review-20260102-030405.md");
	assert.equal(problemsFilename("", new Date(2026, 0, 2, 3, 4, 5)), "problems-page-20260102-030405.md");
	const long = problemsFilename("A ".repeat(60), new Date(2026, 0, 2, 3, 4, 5));
	const slug = long.slice("problems-".length, long.lastIndexOf("-20260102"));
	assert.ok(slug.length <= 40);
});

// ─── Refusals and the hard rule ─────────────────────────────────────────────

test("saving is refused when the run was given no save folder", async () => {
	const connection = connect();
	const browser = await start(connection, null);
	try {
		await browser.snapshot();
		await assert.rejects(browser.saveFile(1), (error: unknown) => error instanceof BrowseRefusal && /Saving isn't available/.test(error.message));
		await assert.rejects(browser.saveProblems([{ text: "Problem" }]), (error: unknown) => error instanceof BrowseRefusal && /Saving isn't available/.test(error.message));
	} finally {
		await browser.end();
	}
});

test("saveFile refuses a number that is not on the latest snapshot", async () => {
	const connection = connect();
	const dir = tempDir();
	const browser = await start(connection, { dir });
	try {
		await assert.rejects(browser.saveFile(7), (error: unknown) => error instanceof BrowseRefusal && /latest snapshot/.test(error.message));
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("saveFile refuses an item that is not a file link", async () => {
	const connection = connect();
	connection.domNodes.set(15, { nodeName: "BUTTON", attributes: [] });
	connection.axNodes = [
		ax("RootWebArea", "Stoichiometry", { id: "r2", children: ["plain"] }),
		ax("button", "Unit 4", { id: "plain", parent: "r2", backend: 15 }),
	];
	const dir = tempDir();
	const browser = await start(connection, { dir });
	try {
		await browser.snapshot();
		await assert.rejects(browser.saveFile(1), (error: unknown) => error instanceof BrowseRefusal && /isn't a file link/.test(error.message));
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("no test sends Runtime.enable, and every Fetch.enable is disabled with its target closed", async () => {
	assert.ok(allConnections.length > 0);
	for (const connection of allConnections) {
		assert.ok(!connection.methods().includes("Runtime.enable"));
		if (connection.sentOf("Fetch.enable").length === 0) continue;
		assert.ok(connection.sentOf("Fetch.disable").length >= 1, "Fetch is always disabled");
		assert.ok(connection.sentOf("Target.closeTarget").length >= 1, "the background target is always closed");
	}
	await assert.rejects(new FakeConnection([]).send("Runtime.enable"), /must never be sent/);
});
test("file names lose invisible bidi overrides", async () => {
	const { sanitizeWindowsFilename } = await import("../src/server/browse-save.ts");
	const name = sanitizeWindowsFilename("study‮fdp.exe guide.pdf");
	assert.ok(!/[‪-‮⁦-⁩]/.test(name), name);
});

test("form-encoded names get their spaces back; real pluses next to spaces stay", async () => {
	const { classifyResponseFile } = await import("../src/server/browse-save.ts");
	const a = classifyResponseFile("https://s.example/attachment/1/source/abc.pdf", "application/pdf", 'attachment; filename="SPH4U+Chapter+3+Test+Outline.pdf"', "");
	assert.deepEqual(a, { kind: "file", extension: "pdf", name: "SPH4U Chapter 3 Test Outline.pdf" });
	const b = classifyResponseFile("https://s.example/f.pdf", "application/pdf", 'attachment; filename="3.2 + 3.3 Presentation.pdf"', "");
	assert.equal(b.kind === "file" && b.name, "3.2 + 3.3 Presentation.pdf");
});

test("a real plus in a web address stays", async () => {
	const { classifyResponseFile } = await import("../src/server/browse-save.ts");
	const c = classifyResponseFile("https://s.example/books/C++Primer.pdf", "application/pdf", "", "");
	assert.equal(c.kind === "file" && c.name, "C++Primer.pdf");
});

// ─── E-book page capture ────────────────────────────────────────────────────

test("capturePages captures the two page pictures of a spread together, at twice the detail; a small logo is left out", async () => {
	const connection = connect();
	connection.axNodes = [
		ax("RootWebArea", "Physics 12", { id: "root", children: ["left", "right", "logo"] }),
		ax("image", "", { id: "left", parent: "root", backend: 40 }),
		ax("image", "", { id: "right", parent: "root", backend: 41 }),
		ax("image", "Nelson", { id: "logo", parent: "root", backend: 42 }),
	];
	connection.boxModels.set(40, [40, 50, 640, 50, 640, 850, 40, 850]);
	connection.boxModels.set(41, [640, 50, 1240, 50, 1240, 850, 640, 850]);
	connection.boxModels.set(42, [0, 0, 60, 0, 60, 30, 0, 30]);
	const dir = tempDir();
	const browser = await start(connection, { dir });
	try {
		const capture = await browser.capturePages();
		assert.equal(capture.png, PNG_BASE64);
		const shot = connection.sentOf("Page.captureScreenshot").at(-1);
		assert.deepEqual(shot?.params.clip, { x: 40, y: 50, width: 1200, height: 800, scale: 2 });
		assert.equal(shot?.params.format, "png");
		assert.deepEqual(fs.readdirSync(dir), [], "capturing writes nothing; the copier's file comes later");
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("capturePages refuses a page with no page picture", async () => {
	const connection = connect();
	const dir = tempDir();
	const browser = await start(connection, { dir });
	try {
		await assert.rejects(browser.capturePages(), (error: unknown) => error instanceof BrowseRefusal && /no page picture/.test(error.message));
	} finally {
		await browser.end();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
