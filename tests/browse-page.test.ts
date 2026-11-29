import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { CdpConnection, CdpParams, CdpResult } from "../src/server/cdp-client.ts";

const testData = mkdtempSync(join(tmpdir(), "lh-browse-data-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true }));

const { agentBrowser, resetBrowserRunQueueForTests } = await import("../src/server/browse-page.ts");
const { BrowseRefusal, BrowseStopped } = await import("../src/server/browse-page.contract.ts");
const {
	setBrowserDriverForTests,
	setBrowserConnectionForTests,
	resetBrowserForTests,
	browserDriver,
	agentState,
} = await import("../src/server/browser-session.ts");

// ─── A fake CDP connection (same shape as tests/browser-session.test.ts) ────

interface FakeTarget {
	targetId: string;
	type: string;
	title: string;
	url: string;
}

interface FakeNode {
	nodeName: string;
	attributes: string[];
}

interface ClickRedirect {
	url: string;
	title: string;
	safeEntryId: number;
	safeUrl: string;
}

const allConnections: FakeConnection[] = [];

class FakeConnection implements CdpConnection {
	connected = true;
	sent: Array<{ method: string; params: CdpParams; sessionId?: string }> = [];
	targets: FakeTarget[];
	sessions = new Map<string, string>();
	history: { currentIndex: number; entries: Array<{ id: number; url: string }> } = {
		currentIndex: 0,
		entries: [{ id: 100, url: "https://canvas.example/courses/1" }],
	};
	windowId = 1;
	windowBounds: Record<string, unknown> = { left: 80, top: 60, width: 1280, height: 900 };
	doc: { title: string; url: string };
	axNodes: unknown[] = [];
	domNodes = new Map<number, FakeNode>();
	quads = new Map<number, number[][]>();
	screenshot = "";
	blockerFlag = false;
	blockerIds = 0;
	scriptSources = new Map<string, string>();
	activeTargetId: string;
	clickRedirect: ClickRedirect | null = null;

	private handlers: Array<{ method: string; sessionId?: string; handler: (params: CdpResult, sessionId?: string) => void }> = [];
	private closeHandlers = new Set<() => void>();
	private nextSession = 0;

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
					id = `session-${++this.nextSession}`;
					this.sessions.set(targetId, id);
				}
				return { sessionId: id };
			}
			case "Target.createTarget": {
				const targetId = `created-${++this.nextSession}`;
				const url = typeof params.url === "string" ? params.url : "about:blank";
				this.targets.push({ targetId, type: "page", title: "", url });
				return { targetId };
			}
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
			case "Browser.setWindowBounds":
			case "Browser.setDownloadBehavior":
			case "Page.enable":
			case "Accessibility.enable":
			case "DOM.scrollIntoViewIfNeeded":
			case "Runtime.addBinding":
			case "Page.removeScriptToEvaluateOnNewDocument":
				return {};
			case "Page.addScriptToEvaluateOnNewDocument": {
				const identifier = `script-${++this.blockerIds}`;
				this.scriptSources.set(identifier, String(params.source ?? ""));
				return { identifier };
			}
			case "Accessibility.getFullAXTree":
				return { nodes: this.axNodes };
			case "DOM.describeNode": {
				const backendNodeId = Number(params.backendNodeId);
				const node = this.domNodes.get(backendNodeId) ?? { nodeName: "DIV", attributes: [] };
				return { node: { nodeName: node.nodeName, attributes: node.attributes } };
			}
			case "DOM.getContentQuads": {
				const backendNodeId = Number(params.backendNodeId);
				return { quads: this.quads.get(backendNodeId) ?? [] };
			}
			case "Page.captureScreenshot":
				return { data: this.screenshot };
			case "Page.getLayoutMetrics":
				return {
					cssVisualViewport: { clientWidth: 1280, clientHeight: 900 },
					cssLayoutViewport: { clientWidth: 1280, clientHeight: 900 },
				};
			case "Page.getNavigationHistory":
				return { currentIndex: this.history.currentIndex, entries: this.history.entries };
			case "Page.navigate": {
				const url = String(params.url ?? "");
				this.setDocument(url, "");
				this.fireNavigation(sessionId);
				return {};
			}
			case "Page.navigateToHistoryEntry": {
				const entry = this.history.entries.find((candidate) => candidate.id === params.entryId);
				if (entry) {
					this.history.currentIndex = this.history.entries.indexOf(entry);
					this.setDocument(entry.url, "");
				}
				this.fireNavigation(sessionId);
				return {};
			}
			case "Input.dispatchMouseEvent": {
				if (params.type === "mouseReleased" && this.clickRedirect) {
					const redirect = this.clickRedirect;
					this.history = { currentIndex: 1, entries: [{ id: redirect.safeEntryId, url: redirect.safeUrl }, { id: 101, url: redirect.url }] };
					this.setDocument(redirect.url, redirect.title);
					this.fireNavigation(sessionId);
				}
				return {};
			}
			case "Runtime.evaluate": {
				const expression = String(params.expression ?? "");
				if (expression.includes("__cramseshAgentBlocker")) {
					this.blockerFlag = /=\s*true/.test(expression);
					return { result: { type: "boolean", value: this.blockerFlag } };
				}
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

	methods(): string[] {
		return this.sent.map((entry) => entry.method);
	}

	sentOf(method: string): Array<{ method: string; params: CdpParams; sessionId?: string }> {
		return this.sent.filter((entry) => entry.method === method);
	}

	sessionFor(targetId: string): string | undefined {
		return this.sessions.get(targetId);
	}

	private setDocument(url: string, title: string): void {
		this.doc = { url, title };
		const active = this.targets.find((target) => target.targetId === this.activeTargetId);
		if (active) {
			active.url = url;
			if (title) active.title = title;
		}
	}

	private fireNavigation(sessionId?: string): void {
		const session = sessionId ?? this.sessionFor(this.activeTargetId);
		this.emit("Page.frameNavigated", { frame: { id: "main", url: this.doc.url } }, session);
		this.emit("Page.loadEventFired", {}, session);
	}

	emit(method: string, params: CdpResult = {}, sessionId?: string): void {
		for (const subscription of [...this.handlers]) {
			if (subscription.method !== method) continue;
			if (subscription.sessionId !== undefined && subscription.sessionId !== sessionId) continue;
			subscription.handler(params, sessionId);
		}
	}
}

function pageTarget(id: string, title: string, url: string): FakeTarget {
	return { targetId: id, type: "page", title, url };
}

function makeConnection(targets: FakeTarget[] = [pageTarget("t1", "Canvas", "https://canvas.example/courses/1")]): FakeConnection {
	return new FakeConnection(targets);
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

function settle(ms = 10): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function start(connection: FakeConnection, signal: AbortSignal = new AbortController().signal) {
	setBrowserDriverForTests(null);
	resetBrowserForTests();
	resetBrowserRunQueueForTests();
	setBrowserConnectionForTests(connection);
	const browser = agentBrowser(signal);
	await browser.begin("chat-1", "Find the unit 4 study guide", null);
	return browser;
}

function assertNoRuntimeEnable(connection: FakeConnection): void {
	assert.ok(!connection.methods().includes("Runtime.enable"), "Runtime.enable must never be sent");
}

const LONG_TEXT = "The mole is the amount of substance in a sample. ".repeat(20);

function richTree(): Record<string, unknown>[] {
	return [
		ax("RootWebArea", "Chem Unit 4", { id: "root", children: ["heading", "paragraph", "learn", "form", "unit", "pdf", "download", "hidden"] }),
		ax("heading", "Stoichiometry", { id: "heading", parent: "root", props: [{ name: "level", value: 2 }] }),
		ax("paragraph", "", { id: "paragraph", parent: "root", children: ["body-text"] }),
		ax("StaticText", LONG_TEXT, { id: "body-text", parent: "paragraph" }),
		ax("link", "Learn more", { id: "learn", parent: "root", backend: 11 }),
		ax("form", "", { id: "form", parent: "root", children: ["name-field", "submit-button"] }),
		ax("textbox", "Name", { id: "name-field", parent: "form", backend: 12 }),
		ax("button", "Submit", { id: "submit-button", parent: "form", backend: 13 }),
		ax("button", "Unit 4", { id: "unit", parent: "root", backend: 14, props: [{ name: "expanded", value: false }] }),
		ax("link", "Study Guide.pdf", { id: "pdf", parent: "root", backend: 15 }),
		ax("link", "Download packet", { id: "download", parent: "root", backend: 16 }),
		ax("button", "Hidden button", { id: "hidden", parent: "root", backend: 17, ignored: true }),
	];
}

function richDom(connection: FakeConnection): void {
	connection.domNodes.set(11, { nodeName: "A", attributes: ["href", "/learn", "class", "more"] });
	connection.domNodes.set(12, { nodeName: "INPUT", attributes: ["type", "text"] });
	connection.domNodes.set(13, { nodeName: "BUTTON", attributes: ["type", "submit"] });
	connection.domNodes.set(14, { nodeName: "BUTTON", attributes: [] });
	connection.domNodes.set(15, { nodeName: "A", attributes: ["href", "/files/5/study-guide.pdf"] });
	connection.domNodes.set(16, { nodeName: "A", attributes: ["href", "/files/6/download"] });
}

function elementBy(snapshot: { elements: Array<{ name: string }> }, name: string): { ref: number; role: string; name: string; tag?: string; type?: string; href?: string; inForm?: boolean; expandable?: boolean; download?: boolean } {
	const element = snapshot.elements.find((candidate) => candidate.name === name);
	assert.ok(element, `element ${name} is present`);
	return element as never;
}

// ─── Snapshot ───────────────────────────────────────────────────────────────

test("snapshot reads refs, roles, names, absolute hrefs, form/expandable/download flags and ordered text", async () => {
	const connection = makeConnection();
	richDom(connection);
	connection.axNodes = richTree();
	const browser = await start(connection);

	const snapshot = await browser.snapshot();
	assert.equal(snapshot.title, "Canvas");
	assert.equal(snapshot.url, "https://canvas.example/courses/1");
	assert.equal(snapshot.elements.length, 6, "ignored nodes are skipped");
	assert.deepEqual(snapshot.elements.map((element) => element.ref), [1, 2, 3, 4, 5, 6]);
	assert.deepEqual(
		snapshot.elements.map((element) => [element.role, element.name]),
		[
			["link", "Learn more"],
			["textbox", "Name"],
			["button", "Submit"],
			["button", "Unit 4"],
			["link", "Study Guide.pdf"],
			["link", "Download packet"],
		],
	);

	const learn = elementBy(snapshot, "Learn more");
	assert.equal(learn.tag, "a");
	assert.equal(learn.href, "https://canvas.example/learn");
	assert.equal(learn.inForm, undefined);
	assert.equal(learn.download, undefined);

	const nameField = elementBy(snapshot, "Name");
	assert.equal(nameField.tag, "input");
	assert.equal(nameField.type, "text");
	assert.equal(nameField.inForm, true);

	const submit = elementBy(snapshot, "Submit");
	assert.equal(submit.type, "submit");
	assert.equal(submit.inForm, true);

	const unit = elementBy(snapshot, "Unit 4");
	assert.equal(unit.expandable, true);
	assert.equal(unit.download, undefined);

	assert.equal(elementBy(snapshot, "Study Guide.pdf").download, true);
	assert.equal(elementBy(snapshot, "Download packet").download, true);
	assert.equal(elementBy(snapshot, "Study Guide.pdf").href, "https://canvas.example/files/5/study-guide.pdf");

	assert.ok(snapshot.text.startsWith("## Stoichiometry\n"), snapshot.text.slice(0, 60));
	assert.ok(snapshot.text.includes(LONG_TEXT.slice(0, 80)));
	assert.equal(snapshot.text.match(/Stoichiometry/g)?.length, 1, "the heading is not repeated from its text children");
	assert.equal(snapshot.truncated, false);
	assert.equal(snapshot.screenshot, undefined, "a page with readable text needs no screenshot");
	assertNoRuntimeEnable(connection);
});

test("snapshot attaches a viewport screenshot only when the text is sparse, and truncates at 12,000 chars", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Image quiz", { id: "root", children: ["tiny"] }),
		ax("StaticText", "Hi", { id: "tiny", parent: "root" }),
	];
	connection.screenshot = "ZmFrZS1qcGVn";
	const browser = await start(connection);

	const sparse = await browser.snapshot();
	assert.equal(sparse.text, "Hi");
	assert.equal(sparse.screenshot, "ZmFrZS1qcGVn");
	const shot = connection.sentOf("Page.captureScreenshot").at(-1);
	assert.deepEqual(shot?.params, { format: "jpeg", quality: 60 });

	connection.axNodes = [
		ax("RootWebArea", "Big", { id: "root2", children: ["huge"] }),
		ax("StaticText", "x".repeat(13_000), { id: "huge", parent: "root2" }),
	];
	const big = await browser.snapshot();
	assert.equal(big.truncated, true);
	assert.equal(big.text.length, 12_000);
	assert.equal(big.screenshot, undefined);
	assertNoRuntimeEnable(connection);
});

// ─── Clicks ─────────────────────────────────────────────────────────────────

test("an allowed click dispatches mouse events at the element's quad centre", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Canvas", { id: "root", children: ["learn"] }),
		ax("link", "Learn more", { id: "learn", parent: "root", backend: 11 }),
	];
	connection.domNodes.set(11, { nodeName: "A", attributes: ["href", "/learn"] });
	connection.quads.set(11, [[10, 20, 110, 20, 110, 40, 10, 40]]);
	connection.clickRedirect = {
		url: "https://www.iana.org/help/example-domains",
		title: "Example Domains",
		safeEntryId: 100,
		safeUrl: "https://canvas.example/courses/1",
	};
	const browser = await start(connection);
	await browser.snapshot();

	const outcome = await browser.click(1);
	assert.match(outcome, /Example Domains/);
	assert.match(outcome, /iana\.org/);

	const mouse = connection.sentOf("Input.dispatchMouseEvent");
	assert.deepEqual(mouse.map((entry) => entry.params.type), ["mouseMoved", "mousePressed", "mouseReleased"]);
	for (const event of mouse) {
		assert.equal(event.params.x, 60);
		assert.equal(event.params.y, 30);
	}
	const pressed = mouse.find((entry) => entry.params.type === "mousePressed");
	assert.equal(pressed?.params.button, "left");
	assert.equal(pressed?.params.clickCount, 1);
	assert.equal(pressed?.params.buttons, 1);
	assertNoRuntimeEnable(connection);
});

test("refused clicks (submit, attempt, off-limits, unknown ref) send no input events", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Canvas", { id: "root", children: ["submit", "quiz", "mail"] }),
		ax("form", "", { id: "form-synthetic", parent: "root" }),
		ax("button", "Submit", { id: "submit", parent: "root", backend: 21 }),
		ax("link", "Take the Quiz", { id: "quiz", parent: "root", backend: 22 }),
		ax("link", "Open mail", { id: "mail", parent: "root", backend: 23 }),
	];
	connection.domNodes.set(21, { nodeName: "BUTTON", attributes: ["type", "button"] });
	connection.domNodes.set(22, { nodeName: "A", attributes: ["href", "/courses/1/quizzes/3/take"] });
	connection.domNodes.set(23, { nodeName: "A", attributes: ["href", "https://mail.google.com/mail/u/0"] });
	const browser = await start(connection);
	await browser.snapshot();

	const before = connection.sentOf("Input.dispatchMouseEvent").length;
	for (const ref of [1, 2, 3]) {
		await assert.rejects(browser.click(ref), BrowseRefusal);
	}
	await assert.rejects(browser.click(99), (error: unknown) => error instanceof BrowseRefusal && /latest snapshot/.test(error.message));
	assert.equal(connection.sentOf("Input.dispatchMouseEvent").length, before);
	assertNoRuntimeEnable(connection);
});

test("a download link click reports that saving comes later without clicking", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Files", { id: "root", children: ["file"] }),
		ax("link", "Study Guide.pdf", { id: "file", parent: "root", backend: 31 }),
	];
	connection.domNodes.set(31, { nodeName: "A", attributes: ["href", "/files/5/study-guide.pdf"] });
	const browser = await start(connection);
	await browser.snapshot();

	const outcome = await browser.click(1);
	assert.equal(outcome, "That's a file; saving files comes later — note its name and link in your report.");
	assert.equal(connection.sentOf("Input.dispatchMouseEvent").length, 0);
	assertNoRuntimeEnable(connection);
});

// ─── open and redirects ─────────────────────────────────────────────────────

test("open refuses off-limits and non-http addresses without navigating", async () => {
	const connection = makeConnection();
	const browser = await start(connection);

	await assert.rejects(browser.open("https://mail.google.com/mail/u/0"), (error: unknown) => error instanceof BrowseRefusal && /off-limits/.test(error.message));
	await assert.rejects(browser.open("https://accounts.google.com/signin"), BrowseRefusal);
	await assert.rejects(browser.open("file:///C:/Windows/win.ini"), BrowseRefusal);
	await assert.rejects(browser.open("javascript:alert(1)"), BrowseRefusal);
	// Loading a quiz-attempt address starts a graded attempt on Canvas/Moodle.
	await assert.rejects(browser.open("https://canvas.example/courses/1/quizzes/3/take"), (error: unknown) => error instanceof BrowseRefusal && /starts an attempt/.test(error.message));
	assert.equal(connection.sentOf("Page.navigate").length, 0);
	assertNoRuntimeEnable(connection);
});

test("a redirect into an off-limits page is undone and refused", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Canvas", { id: "root", children: ["go"] }),
		ax("link", "Open resource", { id: "go", parent: "root", backend: 41 }),
	];
	connection.domNodes.set(41, { nodeName: "A", attributes: ["href", "/resource"] });
	connection.quads.set(41, [[0, 0, 40, 0, 40, 20, 0, 20]]);
	connection.clickRedirect = {
		url: "https://mail.google.com/mail/u/0/#inbox",
		title: "Inbox",
		safeEntryId: 100,
		safeUrl: "https://canvas.example/courses/1",
	};
	const browser = await start(connection);
	await browser.snapshot();

	await assert.rejects(browser.click(1), (error: unknown) => error instanceof BrowseRefusal && /off-limits/.test(error.message));
	const back = connection.sentOf("Page.navigateToHistoryEntry").at(-1);
	assert.equal(back?.params.entryId, 100, "it navigates back to the safe page");
	assertNoRuntimeEnable(connection);
});

// ─── Tabs ───────────────────────────────────────────────────────────────────

test("tabs lists the strip, switchTab refuses an off-limits tab and activates a safe one", async () => {
	const connection = makeConnection([
		pageTarget("t1", "Canvas", "https://canvas.example/courses/1"),
		pageTarget("t2", "Inbox", "https://mail.google.com/mail/u/0"),
		pageTarget("t3", "Modules", "https://canvas.example/modules"),
	]);
	const browser = await start(connection);

	const tabs = await browser.tabs();
	assert.deepEqual(tabs.map((tab) => tab.id), ["t1", "t2", "t3"]);

	await assert.rejects(browser.switchTab("t2"), (error: unknown) => error instanceof BrowseRefusal && /off-limits/.test(error.message));
	assert.equal(connection.sentOf("Target.activateTarget").at(-1)?.params.targetId, "t1", "it did not activate the mail tab");

	const outcome = await browser.switchTab("t3");
	assert.match(outcome, /Modules/);
	assert.match(outcome, /canvas\.example\/modules/);
	assert.equal(connection.sentOf("Target.activateTarget").at(-1)?.params.targetId, "t3");
	assertNoRuntimeEnable(connection);
});

// ─── Limits during a run ────────────────────────────────────────────────────

test("downloads are denied while the run is active and restored on end", async () => {
	const connection = makeConnection();
	const browser = await start(connection);

	const denied = connection.sentOf("Browser.setDownloadBehavior").at(-1);
	assert.deepEqual(denied?.params, { behavior: "deny" });

	await browser.end();
	const restored = connection.sentOf("Browser.setDownloadBehavior").at(-1);
	assert.deepEqual(restored?.params, { behavior: "default" });
	assert.equal(agentState(), null);
	assert.equal((await browserDriver().status()).controller, "owner");
	assertNoRuntimeEnable(connection);
});

test("the submit blocker is installed on begin and removed (and disarmed) on end", async () => {
	const connection = makeConnection();
	const browser = await start(connection);

	const blockers = connection.sentOf("Page.addScriptToEvaluateOnNewDocument").filter((entry) => String(entry.params.source).includes("__cramseshAgentBlocker"));
	assert.equal(blockers.length, 1, "one blocker script for the attached tab");
	assert.match(String(blockers[0]?.params.source), /preventDefault/);
	assert.match(String(blockers[0]?.params.source), /stopImmediatePropagation/);
	assert.match(String(blockers[0]?.params.source), /HTMLFormElement\.prototype/);
	assert.ok(connection.sentOf("Runtime.evaluate").some((entry) => String(entry.params.expression).includes("__cramseshAgentBlocker = true")));

	await browser.end();
	const removed = connection.sentOf("Page.removeScriptToEvaluateOnNewDocument");
	assert.equal(removed.length, 1, "the blocker script is removed");
	assert.match(connection.scriptSources.get(String(removed[0]?.params.identifier)) ?? "", /__cramseshAgentBlocker/);
	assert.ok(connection.sentOf("Runtime.evaluate").some((entry) => String(entry.params.expression).includes("__cramseshAgentBlocker = false")));

	// Idempotent: a second end is harmless.
	await browser.end();
	assertNoRuntimeEnable(connection);
});

// ─── The wheel ──────────────────────────────────────────────────────────────

test("owner take-over pauses an action until setController(\"agent\")", async () => {
	const connection = makeConnection();
	connection.axNodes = [ax("RootWebArea", "Canvas", { id: "root" })];
	const browser = await start(connection);
	browserDriver().setController("owner");

	let resolved = false;
	const pending = browser.snapshot().then((value) => {
		resolved = true;
		return value;
	});
	await settle(30);
	assert.equal(resolved, false, "the action waits while the owner drives");
	assert.equal(connection.sentOf("Accessibility.getFullAXTree").length, 0);

	browserDriver().setController("agent");
	const snapshot = await pending;
	assert.equal(resolved, true);
	assert.equal(snapshot.url, "https://canvas.example/courses/1");
	assertNoRuntimeEnable(connection);
});

test("aborting the run rejects a waiting action with BrowseStopped", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Canvas", { id: "root", children: ["learn"] }),
		ax("link", "Learn more", { id: "learn", parent: "root", backend: 11 }),
	];
	connection.domNodes.set(11, { nodeName: "A", attributes: ["href", "/learn"] });
	const aborter = new AbortController();
	const browser = await start(connection, aborter.signal);
	await browser.snapshot();
	browserDriver().setController("owner");

	const pending = browser.click(1);
	aborter.abort();
	await assert.rejects(pending, BrowseStopped);
	assert.equal(connection.sentOf("Input.dispatchMouseEvent").length, 0);
	assertNoRuntimeEnable(connection);
});

test("askLearner sets waitingFor and only shows the window for passkey reasons", async () => {
	const connection = makeConnection();
	const browser = await start(connection);

	const parked = connection.sentOf("Browser.setWindowBounds").length;
	const passkey = browser.askLearner("Please approve the passkey prompt on your screen.");
	await settle(10);
	let status = await browserDriver().status();
	assert.equal(status.controller, "owner");
	assert.equal(status.agent?.waitingFor, "Please approve the passkey prompt on your screen.");
	assert.ok(connection.sentOf("Browser.setWindowBounds").length > parked, "a passkey reason shows the real window");

	browserDriver().setController("agent");
	await passkey;
	status = await browserDriver().status();
	assert.equal(status.controller, "agent");
	assert.equal(status.agent?.waitingFor, null);

	const shown = connection.sentOf("Browser.setWindowBounds").length;
	const plain = browser.askLearner("Sign in on this page, then hand back.");
	await settle(10);
	status = await browserDriver().status();
	assert.equal(status.agent?.waitingFor, "Sign in on this page, then hand back.");
	assert.equal(connection.sentOf("Browser.setWindowBounds").length, shown, "a non-passkey reason leaves the window as it is");

	browserDriver().setController("agent");
	await plain;
	assert.equal(agentState()?.waitingFor, null);
	assertNoRuntimeEnable(connection);
});

// ─── Run lifecycle ──────────────────────────────────────────────────────────

test("begin fills status.agent, setActivity updates it, and a second begin is refused", async () => {
	const connection = makeConnection();
	const browser = await start(connection);

	let status = await browserDriver().status();
	assert.deepEqual(status.agent, { chatId: "chat-1", goal: "Find the unit 4 study guide", activity: "Starting", waitingFor: null });
	assert.equal(status.controller, "agent");

	browser.setActivity("Reading the modules");
	status = await browserDriver().status();
	assert.equal(status.agent?.activity, "Reading the modules");

	// A second run waits its turn (two grabs started together must not share
	// the browser), and a stopped waiter never takes the wheel.
	const second = agentBrowser(new AbortController().signal);
	let secondStarted = false;
	const secondBegin = second.begin("chat-2", "Another goal", null).then(() => { secondStarted = true; });
	const stopped = new AbortController();
	const third = agentBrowser(stopped.signal);
	const thirdBegin = third.begin("chat-3", "Third goal", null);
	await settle(30);
	assert.equal(secondStarted, false, "the second run waits while the first drives");
	assert.equal((await browserDriver().status()).agent?.chatId, "chat-1");
	stopped.abort();
	await assert.rejects(thirdBegin, BrowseStopped);

	await browser.end();
	await secondBegin;
	assert.equal(secondStarted, true);
	assert.equal((await browserDriver().status()).agent?.chatId, "chat-2");
	await second.end();
	assert.equal((await browserDriver().status()).agent, null);
	assertNoRuntimeEnable(connection);
});

test("a closed connection stops a waiting action and clears agent state", async () => {
	const connection = makeConnection();
	connection.axNodes = [ax("RootWebArea", "Canvas", { id: "root" })];
	const browser = await start(connection);
	browserDriver().setController("owner");

	const pending = browser.snapshot();
	connection.close();
	await assert.rejects(pending, BrowseStopped);
	assert.equal(agentState(), null);
});

test("no test sends Runtime.enable", async () => {
	assert.ok(allConnections.length > 0);
	for (const connection of allConnections) assert.ok(!connection.methods().includes("Runtime.enable"));
	await assert.rejects(makeConnection().send("Runtime.enable"), /must never be sent/);
});