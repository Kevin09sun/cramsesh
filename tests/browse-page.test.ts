import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { CdpTimeoutError, type CdpConnection, type CdpParams, type CdpResult } from "../src/server/cdp-client.ts";

const testData = mkdtempSync(join(tmpdir(), "lh-browse-data-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true }));

const { agentBrowser, resetBrowserRunQueueForTests } = await import("../src/server/browse-page.ts");
type AgentBrowserOptions = import("../src/server/browse-page.ts").AgentBrowserOptions;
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
	/** Parent's backend id (tests use backend ids as node ids too). */
	parentId?: number;
	nodeId?: number;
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
	/** The page sends itself here while being read (a delayed redirect). */
	redirectDuringRead: { title: string; url: string } | null = null;
	axNodes: unknown[] = [];
	domNodes = new Map<number, FakeNode>();
	quads = new Map<number, number[][]>();
	boxModels = new Map<number, number[]>();
	/** Backend id reported for DOM.getNodeForLocation; null = nothing there. */
	locationBackend: number | null = null;
	/** What pressing Enter does when a GET-form allowance is armed. */
	enterNavigation: { url: string; title: string } | null = null;
	/** What the page would submit for a box (backendNodeId → full GET URL), as the browser assembles it. */
	submissionUrls = new Map<number, (value: string) => string>();
	allowSubmitOnce = false;
	screenshot = "";
	blockerFlag = false;
	blockerIds = 0;
	scriptSources = new Map<string, string>();
	activeTargetId: string;
	clickRedirect: ClickRedirect | null = null;
	/** An XHR that starts when the next mouseReleased click is dispatched. */
	xhrOnClick: string | null = null;
	xhrUrl = "https://canvas.example/data.json";
	/** An iframe reports frameStartedLoading on the next mouseReleased click. */
	iframeLoadingOnClick = false;
	/** Page.navigate times out; "arrives" loads the page just after, "never" leaves it. */
	navigateLate: "arrives" | "never" | null = null;
	/** How the DOM-quiet script answers: true at once, a delay in ms, or "hang". */
	quietBehavior: boolean | number | "hang" = true;
	/** Increments for each Document request the fake reports. */
	navRequests = 0;
	/** Every event the fake has emitted (for asserting what settling needed). */
	emittedMethods: string[] = [];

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
			case "DOM.resolveNode":
				return { object: { objectId: `obj-${String(params.backendNodeId)}` } };
			case "Runtime.callFunctionOn": {
				const backend = Number(String(params.objectId).replace("obj-", ""));
				if (String(params.functionDeclaration).includes("formmethod")) {
					// The box's own form, at any depth, from the fake DOM's parents.
					let node = this.domNodes.get(backend);
					for (let depth = 0; node && depth < 50; depth++) {
						if (node.nodeName.toLowerCase() === "form") {
							const attrs = node.attributes;
							const index = attrs.indexOf("method");
							return { result: { value: index >= 0 && index % 2 === 0 ? String(attrs[index + 1]).toLowerCase() : "get" } };
						}
						node = node.parentId === undefined ? undefined : this.domNodes.get(node.parentId);
					}
					return { result: { value: null } };
				}
				const build = this.submissionUrls.get(backend);
				const value = (params.arguments as Array<{ value: string }> | undefined)?.[0]?.value ?? "";
				return { result: { value: build ? build(value) : null } };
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
			case "Network.enable":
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
				if (this.redirectDuringRead) { this.doc = { ...this.redirectDuringRead }; this.redirectDuringRead = null; }
				return { nodes: this.axNodes };
			case "Accessibility.getPartialAXTree": {
				const backend = Number(params.backendNodeId);
				const all = this.axNodes as Array<Record<string, unknown>>;
				const byNodeId = new Map(all.map((node) => [String(node.nodeId), node]));
				let start = all.find((node) => Number(node.backendDOMNodeId) === backend && node.ignored !== true)
					?? all.find((node) => Number(node.backendDOMNodeId) === backend);
				const nodes: Array<Record<string, unknown>> = [];
				const seen = new Set<string>();
				while (start && !seen.has(String(start.nodeId)) && nodes.length < 12) {
					seen.add(String(start.nodeId));
					nodes.push(start);
					const parentId = typeof start.parentId === "string" ? start.parentId : null;
					start = parentId ? byNodeId.get(parentId) : undefined;
				}
				return { nodes };
			}
			case "DOM.describeNode": {
				const backendParam = params.backendNodeId !== undefined ? Number(params.backendNodeId) : undefined;
				const nodeIdParam = params.nodeId !== undefined ? Number(params.nodeId) : undefined;
				let backend = backendParam;
				let node: FakeNode | undefined;
				if (backend !== undefined) {
					node = this.domNodes.get(backend);
				} else if (nodeIdParam !== undefined) {
					for (const [key, candidate] of this.domNodes) {
						if ((candidate.nodeId ?? key) === nodeIdParam) {
							node = candidate;
							backend = key;
							break;
						}
					}
				}
				const resolved = node ?? { nodeName: "DIV", attributes: [] };
				return {
					node: {
						nodeName: resolved.nodeName,
						attributes: resolved.attributes,
						backendNodeId: backend ?? 0,
						nodeId: resolved.nodeId ?? backend ?? nodeIdParam ?? 0,
						...(resolved.parentId !== undefined ? { parentId: resolved.parentId } : {}),
					},
				};
			}
			case "DOM.getDocument": {
				// One flat tree over the fake DOM: enough for the backend-id index.
				const children = [...this.domNodes.entries()].map(([id, node]) => ({
					nodeType: 1,
					nodeName: node.nodeName,
					attributes: node.attributes,
					backendNodeId: id,
					nodeId: node.nodeId ?? id,
				}));
				return { root: { nodeType: 9, nodeName: "#document", documentURL: this.doc.url, children } };
			}
			case "DOM.getNodeForLocation":
				if (this.locationBackend === null) return {};
				return { backendNodeId: this.locationBackend, nodeId: this.locationBackend };
			case "DOM.getBoxModel": {
				const backendNodeId = Number(params.backendNodeId);
				const quad = this.boxModels.get(backendNodeId);
				return quad ? { model: { border: quad, content: quad, padding: quad } } : {};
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
				if (this.navigateLate) {
					if (this.navigateLate === "arrives") {
						setTimeout(() => {
							this.setDocument(url, "");
							this.fireNavigation(sessionId);
						}, 30);
					}
					throw new CdpTimeoutError("Page.navigate", 15_000);
				}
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
				if (params.type === "mouseReleased") {
					if (this.xhrOnClick) {
						this.emit("Network.requestWillBeSent", { requestId: this.xhrOnClick, type: "XHR", request: { url: this.xhrUrl } }, sessionId);
					}
					if (this.iframeLoadingOnClick) {
						this.emit("Page.frameStartedLoading", { frameId: "iframe-1" }, sessionId);
					}
					if (this.clickRedirect) {
						const redirect = this.clickRedirect;
						this.history = { currentIndex: 1, entries: [{ id: redirect.safeEntryId, url: redirect.safeUrl }, { id: 101, url: redirect.url }] };
						this.setDocument(redirect.url, redirect.title);
						this.fireNavigation(sessionId);
					}
				}
				return {};
			}
			case "Input.dispatchKeyEvent": {
				// Enter submits a checked GET form only while its one-shot
				// allowance is armed; anything else leaves the page alone.
				if (params.type === "keyDown" && params.key === "Enter" && this.enterNavigation && this.allowSubmitOnce) {
					this.allowSubmitOnce = false;
					const nav = this.enterNavigation;
					this.history = { currentIndex: 1, entries: [{ id: 100, url: this.doc.url }, { id: 101, url: nav.url }] };
					this.setDocument(nav.url, nav.title);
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
				if (expression.includes("__cramseshAgentAllowSubmitOnce")) {
					this.allowSubmitOnce = /=\s*true/.test(expression);
					return { result: { type: "boolean", value: this.allowSubmitOnce } };
				}
				if (expression.includes("MutationObserver")) {
					if (this.quietBehavior === "hang") return new Promise<CdpResult>(() => {});
					if (typeof this.quietBehavior === "number") await settle(this.quietBehavior);
					return { result: { type: "boolean", value: this.quietBehavior !== false } };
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
		const targetId = [...this.sessions.entries()].find(([, id]) => id === session)?.[0] ?? this.activeTargetId;
		const requestId = `nav-doc-${++this.navRequests}`;
		// The real event order: the frame is asked to navigate, starts loading,
		// requests its document, commits, finishes the document, then parses.
		// The load event is deliberately never sent: content-in is what settles.
		this.emit("Page.frameRequestedNavigation", { frameId: targetId, reason: "scriptInitiated", url: this.doc.url }, session);
		this.emit("Page.frameStartedLoading", { frameId: targetId }, session);
		this.emit("Network.requestWillBeSent", { requestId, type: "Document", request: { url: this.doc.url } }, session);
		this.emit("Page.frameNavigated", { frame: { id: targetId, url: this.doc.url } }, session);
		this.emit("Network.loadingFinished", { requestId }, session);
		this.emit("Page.domContentEventFired", { timestamp: Date.now() / 1000 }, session);
	}

	emit(method: string, params: CdpResult = {}, sessionId?: string): void {
		this.emittedMethods.push(method);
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

async function start(connection: FakeConnection, signal: AbortSignal = new AbortController().signal, options: AgentBrowserOptions = {}) {
	setBrowserDriverForTests(null);
	resetBrowserForTests();
	resetBrowserRunQueueForTests();
	setBrowserConnectionForTests(connection);
	const browser = agentBrowser(signal, options);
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

test("a snapshot reads the whole page's DOM once, not once per clickable item", async () => {
	const connection = makeConnection();
	const links = 60;
	const children: string[] = [];
	for (let i = 1; i <= links; i++) children.push(`item-${i}`);
	const nodes: Array<Record<string, unknown>> = [ax("RootWebArea", "Modules", { id: "root", children })];
	for (let i = 1; i <= links; i++) {
		nodes.push(ax("link", `Unit ${i}`, { id: `item-${i}`, parent: "root", backend: 100 + i }));
		connection.domNodes.set(100 + i, { nodeName: "A", attributes: ["href", `/courses/1/unit-${i}`] });
	}
	connection.axNodes = nodes;
	const browser = await start(connection);

	const snapshot = await browser.snapshot();
	assert.equal(snapshot.elements.length, links);
	assert.equal(elementBy(snapshot, "Unit 1").href, "https://canvas.example/courses/1/unit-1");
	assert.equal(elementBy(snapshot, "Unit 60").href, "https://canvas.example/courses/1/unit-60");
	assert.equal(connection.sentOf("DOM.getDocument").length, 1, "one DOM read for the page");
	assert.equal(connection.sentOf("DOM.describeNode").length, 0, "no round trip per item");
	assertNoRuntimeEnable(connection);
});

test("snapshot leaves site menus, headers and footers out of the page text", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Course", { id: "root", children: ["nav", "main", "foot"] }),
		ax("navigation", "", { id: "nav", parent: "root", children: ["nav-text"] }),
		ax("StaticText", "Grades Messages Calendar", { id: "nav-text", parent: "nav" }),
		ax("main", "", { id: "main", parent: "root", children: ["content"] }),
		ax("StaticText", "Unit 4 covers stoichiometry.", { id: "content", parent: "main" }),
		ax("contentinfo", "", { id: "foot", parent: "root", children: ["foot-text"] }),
		ax("StaticText", "Powered by the school", { id: "foot-text", parent: "foot" }),
	];
	const browser = await start(connection);

	const snapshot = await browser.snapshot();
	assert.equal(snapshot.text, "Unit 4 covers stoichiometry.");
	assertNoRuntimeEnable(connection);
});

test("a text-rich page keeps no screenshot even when a picture fills the viewport", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Chem", { id: "root", children: ["body", "banner-art"] }),
		ax("paragraph", "", { id: "body", parent: "root", children: ["text"] }),
		ax("StaticText", "Module overview. ".repeat(150), { id: "text", parent: "body" }),
		ax("image", "Course banner", { id: "banner-art", parent: "root", backend: 70 }),
	];
	connection.boxModels.set(70, [0, 0, 1200, 0, 1200, 800, 0, 800]);
	connection.screenshot = "ZmFrZS1qcGVn";
	const browser = await start(connection);

	const snapshot = await browser.snapshot();
	assert.ok(snapshot.text.length > 2_000, "plenty of readable text");
	assert.equal(snapshot.screenshot, undefined, "the text is the page");
	assert.equal(connection.sentOf("Page.captureScreenshot").length, 0);
	assert.equal(connection.sentOf("DOM.getBoxModel").length, 0, "no picture measuring either");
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
	assert.deepEqual(shot?.params, { format: "jpeg", quality: 60, optimizeForSpeed: true });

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

// ─── Settling ───────────────────────────────────────────────────────────────

/** A plain navigation button that the classifier allows. */
function addShowMoreButton(connection: FakeConnection, backend = 500): void {
	connection.axNodes = [
		ax("RootWebArea", "Canvas", { id: "root", children: ["more"] }),
		ax("button", "Show more", { id: "more", parent: "root", backend }),
	];
	connection.domNodes.set(backend, { nodeName: "BUTTON", attributes: ["type", "button"] });
	connection.quads.set(backend, [[10, 20, 110, 20, 110, 40, 10, 40]]);
}

test("a quiet click settles well under 1.5 s and enables Network once", async () => {
	const connection = makeConnection();
	addShowMoreButton(connection);
	const browser = await start(connection);
	await browser.snapshot();

	const began = Date.now();
	const outcome = await browser.click(1);
	const elapsed = Date.now() - began;
	assert.match(outcome, /Show more/);
	assert.ok(elapsed < 1_000, `settled in ${elapsed} ms, not the old fixed 1,500 ms`);
	assert.equal(connection.sentOf("Network.enable").length, 1, "Network.enable is sent once");

	// A second action reuses the enabled session.
	await browser.click(1);
	assert.equal(connection.sentOf("Network.enable").length, 1);
	assertNoRuntimeEnable(connection);
});

test("a navigation settles on domContentEventFired without the load event", async () => {
	const connection = makeConnection();
	addShowMoreButton(connection);
	connection.clickRedirect = {
		url: "https://canvas.example/next",
		title: "Next",
		safeEntryId: 100,
		safeUrl: "https://canvas.example/courses/1",
	};
	const browser = await start(connection);
	await browser.snapshot();

	const began = Date.now();
	const outcome = await browser.click(1);
	const elapsed = Date.now() - began;
	assert.match(outcome, /Next/);
	assert.ok(elapsed < 1_000, `settled in ${elapsed} ms`);
	assert.ok(connection.emittedMethods.includes("Page.domContentEventFired"), "content-in settled it");
	assert.ok(!connection.emittedMethods.includes("Page.loadEventFired"), "the load event was never needed");
	assertNoRuntimeEnable(connection);
});

test("a Google editor that never goes quiet counts as settled 2 s after its content is in, not at the 10 s cap", async () => {
	const connection = makeConnection();
	connection.quietBehavior = "hang";
	const browser = await start(connection);

	const began = Date.now();
	await browser.open("https://docs.google.com/presentation/d/SLIDES1/edit");
	const elapsed = Date.now() - began;
	assert.ok(elapsed >= 1_500, `waited for the page to draw (${elapsed} ms)`);
	assert.ok(elapsed < 4_000, `stopped waiting well before the 10 s cap (${elapsed} ms)`);
	assertNoRuntimeEnable(connection);
});

test("a page the browser is slow to confirm counts as opened once it arrives", async () => {
	const connection = makeConnection();
	connection.navigateLate = "arrives";
	const browser = await start(connection);

	const outcome = await browser.open("https://canvas.example/courses/1/assignments/7");
	assert.match(outcome, /^Opened .*canvas\.example\/courses\/1\/assignments\/7/);
});

test("a page the browser never confirms and never loads still fails", async () => {
	const connection = makeConnection();
	connection.navigateLate = "never";
	const browser = await start(connection);

	await assert.rejects(browser.open("https://canvas.example/courses/1/files"), CdpTimeoutError);
});

test("an XHR started by the action delays settling until it finishes", async () => {
	const connection = makeConnection();
	addShowMoreButton(connection);
	connection.xhrOnClick = "xhr-1";
	const browser = await start(connection);
	await browser.snapshot();

	const began = Date.now();
	let settledAt = 0;
	const click = browser.click(1).then((value) => {
		settledAt = Date.now();
		return value;
	});
	await settle(400);
	assert.equal(settledAt, 0, "still waiting while the XHR is pending");
	assert.ok(connection.emittedMethods.includes("Network.requestWillBeSent"), "the XHR was seen");

	const sessionId = connection.sessionFor("t1");
	assert.ok(sessionId, "the tab has a session");
	connection.emit("Network.loadingFinished", { requestId: "xhr-1" }, sessionId);
	await click;
	const elapsed = settledAt - began;
	assert.ok(elapsed >= 400, `waited for the XHR (${elapsed} ms)`);
	assert.ok(elapsed < 1_500, `then settled without the old fixed wait (${elapsed} ms)`);
	assertNoRuntimeEnable(connection);
});

test("a widget's request that never finishes stops holding the page after 1 s; the page's own still holds it", async () => {
	const settleTime = async (url: string): Promise<number> => {
		const connection = makeConnection();
		addShowMoreButton(connection);
		connection.xhrOnClick = "xhr-1";
		connection.xhrUrl = url;
		connection.clickRedirect = {
			url: "https://canvas.example/next",
			title: "Next",
			safeEntryId: 100,
			safeUrl: "https://canvas.example/courses/1",
		};
		const browser = await start(connection);
		await browser.snapshot();
		const began = Date.now();
		await browser.click(1);
		return Date.now() - began;
	};
	const widget = await settleTime("https://giving.widget.test/embed");
	assert.ok(widget >= 900 && widget < 2_500, `widget: ${widget} ms`);
	const own = await settleTime("https://api.canvas.example/live");
	assert.ok(own >= 9_000 && own < 12_000, `own: ${own} ms`);
});

test("an iframe starting to load is not a navigation", async () => {
	const connection = makeConnection();
	addShowMoreButton(connection);
	connection.iframeLoadingOnClick = true;
	const browser = await start(connection);
	await browser.snapshot();

	const began = Date.now();
	const outcome = await browser.click(1);
	const elapsed = Date.now() - began;
	assert.match(outcome, /Show more/);
	assert.ok(connection.emittedMethods.includes("Page.frameStartedLoading"), "the iframe event arrived");
	assert.ok(elapsed < 1_000, `the iframe did not extend the wait (${elapsed} ms)`);
	assertNoRuntimeEnable(connection);
});

test("the cap ends the wait when the DOM never goes quiet", async () => {
	const connection = makeConnection();
	addShowMoreButton(connection);
	connection.quietBehavior = "hang";
	const browser = await start(connection);
	await browser.snapshot();

	const began = Date.now();
	const outcome = await browser.click(1);
	const elapsed = Date.now() - began;
	assert.match(outcome, /Show more/);
	assert.ok(elapsed >= 1_500, `waited out the action cap (${elapsed} ms)`);
	assert.ok(elapsed < 4_000, `the cap ended it, not a hang (${elapsed} ms)`);
	assertNoRuntimeEnable(connection);
});

test("settling never sends Runtime.enable", async () => {
	const connection = makeConnection();
	addShowMoreButton(connection);
	const browser = await start(connection);
	await browser.snapshot();
	await browser.click(1);
	assertNoRuntimeEnable(connection);
});

// ─── clickAt ────────────────────────────────────────────────────────────────

test("clickAt on a drawn canvas clicks at the CSS point and reports the page", async () => {
	const connection = makeConnection([pageTarget("t1", "Physics 12U eBook", "https://mynelson.com/ebook/12u")]);
	connection.axNodes = [
		ax("RootWebArea", "Physics 12U eBook", { id: "root" }),
		ax("canvas", "Physics 12U eBook — 708-709/753", { id: "canvas", parent: "root", backend: 51 }),
	];
	connection.domNodes.set(51, { nodeName: "CANVAS", attributes: [], parentId: 52 });
	connection.domNodes.set(52, { nodeName: "BODY", attributes: [], parentId: 53 });
	connection.domNodes.set(53, { nodeName: "HTML", attributes: [] });
	connection.locationBackend = 51;
	connection.clickRedirect = {
		url: "https://mynelson.com/ebook/12u?p=710",
		title: "Physics 12U eBook — 710-711/753",
		safeEntryId: 100,
		safeUrl: "https://mynelson.com/ebook/12u",
	};
	const browser = await start(connection);

	const outcome = await browser.clickAt(0.93, 0.5);
	assert.match(outcome, /Clicked at 0\.93, 0\.50/);
	assert.match(outcome, /Physics 12U eBook — 710-711\/753/);
	assert.match(outcome, /mynelson\.com/);

	const locate = connection.sentOf("DOM.getNodeForLocation").at(-1);
	assert.deepEqual(locate?.params, { x: 1190, y: 450, includeUserAgentShadowDOM: true, ignorePointerEventsNone: false });
	const mouse = connection.sentOf("Input.dispatchMouseEvent");
	assert.deepEqual(mouse.map((entry) => entry.params.type), ["mouseMoved", "mousePressed", "mouseReleased"]);
	for (const event of mouse) {
		assert.equal(event.params.x, 1190);
		assert.equal(event.params.y, 450);
	}
	const pressed = mouse.find((entry) => entry.params.type === "mousePressed");
	assert.equal(pressed?.params.button, "left");
	assert.equal(pressed?.params.clickCount, 1);
	assertNoRuntimeEnable(connection);
});

test("clickAt on a link passes the same click checks", async () => {
	const connection = makeConnection([pageTarget("t1", "Chem", "https://canvas.example/courses/1")]);
	connection.axNodes = [
		ax("RootWebArea", "Chem", { id: "root" }),
		ax("link", "Next page", { id: "next", parent: "root", backend: 61 }),
	];
	connection.domNodes.set(61, { nodeName: "A", attributes: ["href", "/courses/1?page=2"] });
	connection.locationBackend = 61;
	connection.clickRedirect = {
		url: "https://canvas.example/courses/1?page=2",
		title: "Chem — page 2",
		safeEntryId: 100,
		safeUrl: "https://canvas.example/courses/1",
	};
	const browser = await start(connection);

	const outcome = await browser.clickAt(0.5, 0.5);
	assert.match(outcome, /Chem — page 2/);
	assert.equal(connection.sentOf("Input.dispatchMouseEvent").length, 3);
	assertNoRuntimeEnable(connection);
});

test("clickAt on a Submit button is refused and sends no input", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Quiz", { id: "root" }),
		ax("button", "Submit", { id: "submit", parent: "root", backend: 71 }),
	];
	connection.domNodes.set(71, { nodeName: "BUTTON", attributes: ["type", "submit"] });
	connection.locationBackend = 71;
	const browser = await start(connection);

	await assert.rejects(browser.clickAt(0.5, 0.5), (error: unknown) => error instanceof BrowseRefusal && /submits a form/.test(error.message));
	assert.equal(connection.sentOf("Input.dispatchMouseEvent").length, 0);
	assertNoRuntimeEnable(connection);
});

test("clickAt on a non-interactive spot inside a form is refused", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Answers", { id: "root" }),
		ax("form", "", { id: "form", parent: "root", backend: 80 }),
		ax("generic", "", { id: "hit", parent: "form", backend: 81 }),
	];
	connection.domNodes.set(81, { nodeName: "DIV", attributes: [], parentId: 80 });
	connection.domNodes.set(80, { nodeName: "FORM", attributes: [] });
	connection.locationBackend = 81;
	const browser = await start(connection);

	await assert.rejects(browser.clickAt(0.5, 0.5), (error: unknown) => error instanceof BrowseRefusal && /inside a form/.test(error.message));
	assert.equal(connection.sentOf("Input.dispatchMouseEvent").length, 0);
	assertNoRuntimeEnable(connection);
});

test("clickAt refuses fractions outside 0 to 1", async () => {
	const connection = makeConnection();
	const browser = await start(connection);

	const fractions: Array<[number, number]> = [[-0.1, 0.5], [1.1, 0.5], [0.5, -0.1], [0.5, 1.1], [Number.NaN, 0.5]];
	for (const [x, y] of fractions) {
		await assert.rejects(browser.clickAt(x, y), (error: unknown) => error instanceof BrowseRefusal && /fractions/.test(error.message));
	}
	assert.equal(connection.sentOf("DOM.getNodeForLocation").length, 0);
	assertNoRuntimeEnable(connection);
});

// ─── Picture-based snapshots ────────────────────────────────────────────────

test("a picture-heavy page gets a screenshot even when it has plenty of text", async () => {
	const connection = makeConnection([pageTarget("t1", "Reader", "https://mynelson.com/ebook/12u")]);
	connection.axNodes = [
		ax("RootWebArea", "Reader", { id: "pic-root", children: ["pic-text", "pic"] }),
		ax("paragraph", "", { id: "pic-text", parent: "pic-root", children: ["pic-body"] }),
		ax("StaticText", LONG_TEXT, { id: "pic-body", parent: "pic-text" }),
		ax("image", "Physics 12U eBook", { id: "pic", parent: "pic-root", backend: 70 }),
	];
	connection.boxModels.set(70, [0, 0, 1000, 0, 1000, 700, 0, 700]);
	connection.screenshot = "ZmFrZS1qcGVn";
	const browser = await start(connection);

	const snapshot = await browser.snapshot();
	assert.ok(snapshot.text.length > 400, "plenty of readable text");
	assert.equal(snapshot.screenshot, "ZmFrZS1qcGVn");
	assert.equal(connection.sentOf("DOM.getBoxModel").at(-1)?.params.backendNodeId, 70);
	assertNoRuntimeEnable(connection);
});

// ─── typeIn ─────────────────────────────────────────────────────────────────

test("typeIn focuses a page box, selects, types and presses Enter", async () => {
	const connection = makeConnection([pageTarget("t1", "Physics 12U eBook", "https://mynelson.com/ebook/12u")]);
	connection.axNodes = [
		ax("RootWebArea", "Physics 12U eBook", { id: "root", children: ["box"] }),
		ax("textbox", "Page", { id: "box", parent: "root", backend: 91 }),
	];
	connection.domNodes.set(91, {
		nodeName: "INPUT",
		attributes: ["type", "text", "placeholder", "Page", "id", "pageBox", "name", "page"],
		parentId: 92,
	});
	connection.domNodes.set(92, { nodeName: "BODY", attributes: [] });
	const browser = await start(connection);
	await browser.snapshot();

	const outcome = await browser.typeIn(1, "  42  ");
	assert.match(outcome, /Typed "42"/);
	assert.match(outcome, /Physics 12U eBook/);
	assert.match(outcome, /mynelson\.com/);

	assert.equal(connection.sentOf("DOM.focus").at(-1)?.params.backendNodeId, 91);
	const keys = connection.sentOf("Input.dispatchKeyEvent").map((entry) => [entry.params.type, entry.params.key, entry.params.modifiers]);
	assert.deepEqual(keys, [
		["rawKeyDown", "a", 2],
		["keyUp", "a", 2],
		["keyDown", "Enter", undefined],
		["keyUp", "Enter", undefined],
	]);
	assert.deepEqual(connection.sentOf("Input.insertText").at(-1)?.params, { text: "42" });
	assertNoRuntimeEnable(connection);
});

test("typeIn accepts a search box", async () => {
	const connection = makeConnection([pageTarget("t1", "Search", "https://example.com/searchpage")]);
	connection.axNodes = [
		ax("RootWebArea", "Search", { id: "root", children: ["q"] }),
		ax("searchbox", "Search", { id: "q", parent: "root", backend: 92 }),
	];
	connection.domNodes.set(92, { nodeName: "INPUT", attributes: ["type", "search", "name", "q", "placeholder", "Search"] });
	const browser = await start(connection);
	await browser.snapshot();

	const outcome = await browser.typeIn(1, "momentum");
	assert.match(outcome, /Typed "momentum"/);
	assert.deepEqual(connection.sentOf("Input.insertText").at(-1)?.params, { text: "momentum" });
	assertNoRuntimeEnable(connection);
});

test("typeIn refuses an answer box", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Quiz", { id: "root", children: ["answer"] }),
		ax("textbox", "Your answer", { id: "answer", parent: "root", backend: 93 }),
	];
	connection.domNodes.set(93, { nodeName: "INPUT", attributes: ["type", "text", "name", "answer", "aria-label", "Your answer"] });
	const browser = await start(connection);
	await browser.snapshot();

	await assert.rejects(browser.typeIn(1, "42"), (error: unknown) => error instanceof BrowseRefusal && /answer or a message/.test(error.message));
	assert.equal(connection.sentOf("DOM.focus").length, 0);
	assert.equal(connection.sentOf("Input.insertText").length, 0);
	assert.equal(connection.sentOf("Input.dispatchKeyEvent").length, 0);
	assertNoRuntimeEnable(connection);
});

test("typeIn refuses a password box", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Sign in", { id: "root", children: ["pw"] }),
		ax("textbox", "Password", { id: "pw", parent: "root", backend: 94 }),
	];
	connection.domNodes.set(94, { nodeName: "INPUT", attributes: ["type", "password", "name", "password"] });
	const browser = await start(connection);
	await browser.snapshot();

	await assert.rejects(browser.typeIn(1, "hunter2"), (error: unknown) => error instanceof BrowseRefusal && /answer or a message/.test(error.message));
	assert.equal(connection.sentOf("DOM.focus").length, 0);
	assertNoRuntimeEnable(connection);
});

test("typeIn refuses a box inside a POST form", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Quiz", { id: "root", children: ["form"] }),
		ax("form", "", { id: "form", parent: "root", backend: 95, children: ["q"] }),
		ax("searchbox", "Search", { id: "q", parent: "form", backend: 96 }),
	];
	connection.domNodes.set(96, { nodeName: "INPUT", attributes: ["type", "search", "name", "q", "placeholder", "Search"], parentId: 95 });
	connection.domNodes.set(95, { nodeName: "FORM", attributes: ["method", "post", "action", "/answer"] });
	const browser = await start(connection);
	await browser.snapshot();

	await assert.rejects(browser.typeIn(1, "42"), (error: unknown) => error instanceof BrowseRefusal && /posts answers/.test(error.message));
	assert.equal(connection.sentOf("DOM.focus").length, 0);
	assertNoRuntimeEnable(connection);
});

test("typeIn refuses a GET form whose action starts an attempt, before Enter", async () => {
	const connection = makeConnection([pageTarget("t1", "Quiz", "https://canvas.example/courses/1")]);
	connection.axNodes = [
		ax("RootWebArea", "Quiz", { id: "root", children: ["form"] }),
		ax("form", "", { id: "form", parent: "root", backend: 97, children: ["q"] }),
		ax("searchbox", "Search", { id: "q", parent: "form", backend: 98 }),
	];
	connection.domNodes.set(98, { nodeName: "INPUT", attributes: ["type", "search", "name", "q", "placeholder", "Search"], parentId: 97 });
	connection.domNodes.set(97, { nodeName: "FORM", attributes: ["method", "get", "action", "/courses/1/quizzes/3/take"] });
	connection.submissionUrls.set(98, (value) => `https://canvas.example/courses/1/quizzes/3/take?q=${value}`);
	const browser = await start(connection);
	await browser.snapshot();

	await assert.rejects(browser.typeIn(1, "42"), (error: unknown) => error instanceof BrowseRefusal && /starts an attempt/.test(error.message));
	assert.equal(connection.sentOf("Input.dispatchKeyEvent").length, 0);
	assert.equal(connection.sentOf("Input.insertText").length, 0);
	assert.ok(
		!connection.sentOf("Runtime.evaluate").some((entry) => String(entry.params.expression).includes("AllowSubmitOnce")),
		"no submit allowance was armed",
	);
	assertNoRuntimeEnable(connection);
});

test("typeIn lets one checked GET submit through and follows it", async () => {
	const connection = makeConnection([pageTarget("t1", "Search", "https://example.com/searchpage")]);
	connection.axNodes = [
		ax("RootWebArea", "Search", { id: "root", children: ["form"] }),
		ax("form", "", { id: "form", parent: "root", backend: 99, children: ["q"] }),
		ax("searchbox", "Search", { id: "q", parent: "form", backend: 100 }),
	];
	connection.domNodes.set(100, { nodeName: "INPUT", attributes: ["type", "search", "name", "q", "placeholder", "Search"], parentId: 99 });
	connection.domNodes.set(99, { nodeName: "FORM", attributes: ["method", "get", "action", "/search"] });
	connection.submissionUrls.set(100, (value) => `https://example.com/search?q=${value}`);
	connection.enterNavigation = { url: "https://example.com/search?q=momentum", title: "Search results" };
	const browser = await start(connection);
	await browser.snapshot();

	const outcome = await browser.typeIn(1, "momentum");
	assert.match(outcome, /Search results/);
	assert.match(outcome, /example\.com\/search\?q=momentum/);
	assert.ok(
		connection.sentOf("Runtime.evaluate").some((entry) => String(entry.params.expression).includes("__cramseshAgentAllowSubmitOnce = true")),
		"the one-shot allowance is armed",
	);
	assert.equal(connection.allowSubmitOnce, false, "the allowance is consumed");
	assert.equal(connection.sentOf("Input.insertText").at(-1)?.params.text, "momentum");
	assertNoRuntimeEnable(connection);
});

test("typeIn refuses empty, overlong and multi-line text", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Physics", { id: "root", children: ["box"] }),
		ax("textbox", "Page", { id: "box", parent: "root", backend: 101 }),
	];
	connection.domNodes.set(101, { nodeName: "INPUT", attributes: ["type", "text", "placeholder", "Page"] });
	const browser = await start(connection);
	await browser.snapshot();

	for (const text of ["", "   ", "x".repeat(61), "12\n34"]) {
		await assert.rejects(browser.typeIn(1, text), (error: unknown) => error instanceof BrowseRefusal && /1 and 60/.test(error.message));
	}
	assert.equal(connection.sentOf("DOM.focus").length, 0);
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

test("askLearner sets waitingFor, shows the real window for every reason, and parks it again on hand-back", async () => {
	const connection = makeConnection();
	const browser = await start(connection);

	const parked = connection.sentOf("Browser.setWindowBounds").length;
	const passkey = browser.askLearner("Please approve the passkey prompt on your screen.");
	await settle(10);
	let status = await browserDriver().status();
	assert.equal(status.controller, "owner");
	assert.equal(status.agent?.waitingFor, "Please approve the passkey prompt on your screen.");
	const shownForPasskey = connection.sentOf("Browser.setWindowBounds").length;
	assert.ok(shownForPasskey > parked, "a passkey reason shows the real window");

	browserDriver().setController("agent");
	await passkey;
	status = await browserDriver().status();
	assert.equal(status.controller, "agent");
	assert.equal(status.agent?.waitingFor, null);
	assert.ok(connection.sentOf("Browser.setWindowBounds").length > shownForPasskey, "hand-back parks the window again");

	const beforePlain = connection.sentOf("Browser.setWindowBounds").length;
	const plain = browser.askLearner("Sign in on this page, then hand back.");
	await settle(10);
	status = await browserDriver().status();
	assert.equal(status.agent?.waitingFor, "Sign in on this page, then hand back.");
	assert.ok(connection.sentOf("Browser.setWindowBounds").length > beforePlain, "a sign-in reason shows the window too");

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
test("typeIn checks the form's real address: a hidden field that submits is refused before Enter", async () => {
	const connection = makeConnection([pageTarget("t1", "Search", "https://example.com/searchpage")]);
	connection.axNodes = [
		ax("RootWebArea", "Search", { id: "root", children: ["form"] }),
		ax("form", "", { id: "form", parent: "root", backend: 199, children: ["q"] }),
		ax("searchbox", "Search", { id: "q", parent: "form", backend: 200 }),
	];
	connection.domNodes.set(200, { nodeName: "INPUT", attributes: ["type", "search", "name", "q", "placeholder", "Search"], parentId: 199 });
	connection.domNodes.set(199, { nodeName: "FORM", attributes: ["method", "get", "action", "/search"] });
	// The visible box looks harmless; a hidden field turns the request into a submit.
	connection.submissionUrls.set(200, (value) => `https://example.com/search?q=${value}&action=submit`);
	const browser = await start(connection);
	await browser.snapshot();
	await assert.rejects(browser.typeIn(1, "momentum"), BrowseRefusal);
	assert.equal(connection.sentOf("Input.dispatchKeyEvent").length, 0);
	assertNoRuntimeEnable(connection);
});

test("typeIn: an answer label or answer-like name never makes a box typeable", async () => {
	for (const attributes of [
		["type", "search", "name", "s", "placeholder", "Your answer"],
		["type", "text", "name", "page", "aria-label", "Explain your answer"],
		["type", "text", "id", "studentResponseField"],
		["type", "text", "class", "chat_message_input"],
	]) {
		const connection = makeConnection();
		connection.axNodes = [
			ax("RootWebArea", "Quiz", { id: "root", children: ["box"] }),
			ax("textbox", "", { id: "box", parent: "root", backend: 301 }),
		];
		connection.domNodes.set(301, { nodeName: "INPUT", attributes });
		const browser = await start(connection);
		await browser.snapshot();
		await assert.rejects(browser.typeIn(1, "B"), (error: unknown) => error instanceof BrowseRefusal && /answer or a message/.test(error.message), JSON.stringify(attributes));
		assert.equal(connection.sentOf("Input.insertText").length, 0);
	}
});

test("typeIn types into any plain one-line box, like a bare 'q' or a filter", async () => {
	for (const attributes of [
		["type", "text", "name", "q"],
		["type", "text", "placeholder", "Filter by name"],
		["type", "number"],
	]) {
		const connection = makeConnection();
		connection.axNodes = [
			ax("RootWebArea", "Files", { id: "root", children: ["box"] }),
			ax(attributes[1] === "number" ? "spinbutton" : "textbox", "", { id: "box", parent: "root", backend: 302 }),
		];
		connection.domNodes.set(302, { nodeName: "INPUT", attributes });
		const browser = await start(connection);
		await browser.snapshot();
		const outcome = await browser.typeIn(1, "12");
		assert.match(outcome, /Typed "12"/, JSON.stringify(attributes));
	}
});

test("typeIn accepts the Nelson e-book's unlabelled page box and search box (real attributes)", async () => {
	for (const [backend, attributes, parent] of [
		[311, ["type", "text", "id", "currentPageIndexTextField", "size", "16"], ["id", "tfPageIndex", "class", "pageNumber"]],
		[313, ["class", "input_search"], ["class", "search_form win10_border"]],
	] as Array<[number, string[], string[]]>) {
		const connection = makeConnection([pageTarget("t1", "Physics 12", "https://www.mynelson.com/resources/science/9780176939151/student/index.html")]);
		connection.axNodes = [
			ax("RootWebArea", "Physics 12", { id: "root", children: ["bar"] }),
			ax("generic", "", { id: "bar", parent: "root", backend: backend + 1, children: ["box"] }),
			ax("textbox", "", { id: "box", parent: "bar", backend }),
		];
		connection.domNodes.set(backend, { nodeName: "INPUT", attributes, parentId: backend + 1 });
		connection.domNodes.set(backend + 1, { nodeName: "DIV", attributes: parent });
		const browser = await start(connection);
		await browser.snapshot();
		const outcome = await browser.typeIn(1, "142");
		assert.match(outcome, /Typed "142"/);
		assert.deepEqual(connection.sentOf("Input.insertText").at(-1)?.params, { text: "142" });
		assertNoRuntimeEnable(connection);
	}
});

test("typeIn refuses an unlabelled box that sits inside a quiz question", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Unit 3", { id: "root", children: ["wrap"] }),
		ax("generic", "", { id: "wrap", parent: "root", backend: 321, children: ["box"] }),
		ax("textbox", "", { id: "box", parent: "wrap", backend: 320 }),
	];
	connection.domNodes.set(320, { nodeName: "INPUT", attributes: ["type", "text"], parentId: 321 });
	connection.domNodes.set(321, { nodeName: "DIV", attributes: ["class", "questionBody fill-blank"] });
	const browser = await start(connection);
	await browser.snapshot();
	await assert.rejects(browser.typeIn(1, "4.2"), (error: unknown) => error instanceof BrowseRefusal && /answer or a message/.test(error.message));
	assert.equal(connection.sentOf("DOM.focus").length, 0);

	// A numbered question ("question1") counts too.
	connection.domNodes.set(321, { nodeName: "DIV", attributes: ["id", "question1"] });
	await browser.snapshot();
	await assert.rejects(browser.typeIn(1, "4.2"), (error: unknown) => error instanceof BrowseRefusal && /answer or a message/.test(error.message));
});

test("typeIn refuses a box whose posting form is far above it", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Page", { id: "root", children: ["box"] }),
		ax("textbox", "", { id: "box", parent: "root", backend: 330 }),
	];
	// Ten plain wrappers between the box and its form: past the click checks' reach.
	connection.domNodes.set(330, { nodeName: "INPUT", attributes: ["type", "text"], parentId: 331 });
	for (let i = 331; i < 341; i++) connection.domNodes.set(i, { nodeName: "DIV", attributes: [], parentId: i + 1 });
	connection.domNodes.set(341, { nodeName: "FORM", attributes: ["method", "POST", "action", "/save"] });
	const browser = await start(connection);
	await browser.snapshot();
	await assert.rejects(browser.typeIn(1, "x"), (error: unknown) => error instanceof BrowseRefusal && /posts answers/.test(error.message));
	assert.equal(connection.sentOf("Input.insertText").length, 0);
});

test("typeIn refuses a multi-line box", async () => {
	const connection = makeConnection();
	connection.axNodes = [
		ax("RootWebArea", "Notes", { id: "root", children: ["box"] }),
		ax("textbox", "Notes", { id: "box", parent: "root", backend: 350 }),
	];
	connection.domNodes.set(350, { nodeName: "TEXTAREA", attributes: [] });
	const browser = await start(connection);
	await browser.snapshot();
	await assert.rejects(browser.typeIn(1, "x"), BrowseRefusal);
	assert.equal(connection.sentOf("Input.insertText").length, 0);
});

test("snapshot never hands over a page that redirected itself off-limits while being read", async () => {
	const connection = makeConnection([pageTarget("t1", "Course", "https://canvas.example/courses/1")]);
	connection.axNodes = [ax("RootWebArea", "Inbox", { id: "root" }), ax("StaticText", "Private email subject", { id: "t", parent: "root" })];
	const browser = await start(connection);
	connection.redirectDuringRead = { title: "Inbox", url: "https://mail.google.com/mail/u/0/#inbox" };
	await assert.rejects(browser.snapshot(), (error: unknown) => error instanceof BrowseRefusal);
	assertNoRuntimeEnable(connection);
});

test("snapshot refuses an off-limits page it lands on", async () => {
	const connection = makeConnection([pageTarget("t1", "Account", "https://myaccount.google.com/security")]);
	const browser = await start(connection);
	await assert.rejects(browser.snapshot(), BrowseRefusal);
	assert.equal(connection.sentOf("Accessibility.getFullAXTree").length, 0, "the page is never read");
});

// ─── Google sign-in (owner decision 2026-12-08) ─────────────────────────────

const SIGN_IN_URL = "https://accounts.google.com/v3/signin/accountchooser?continue=x";

function signInConnection(): FakeConnection {
	const connection = makeConnection([pageTarget("t1", "Sign in - Google Accounts", SIGN_IN_URL)]);
	connection.axNodes = [
		ax("RootWebArea", "Sign in", { id: "root", children: ["heading", "acct", "other", "box"] }),
		ax("StaticText", "Choose an account to continue to Canvas", { id: "heading", parent: "root" }),
		ax("link", "Kevin Sun kevinsun@school.example", { id: "acct", parent: "root", backend: 401 }),
		ax("button", "Use another account", { id: "other", parent: "root", backend: 402 }),
		ax("textbox", "Email or phone", { id: "box", parent: "root", backend: 403 }),
	];
	connection.domNodes.set(401, { nodeName: "DIV", attributes: [] });
	connection.domNodes.set(402, { nodeName: "BUTTON", attributes: [] });
	connection.domNodes.set(403, { nodeName: "INPUT", attributes: ["type", "text"] });
	connection.quads.set(401, [[10, 10, 90, 10, 90, 30, 10, 30]]);
	return connection;
}

test("a Google sign-in page lists its accounts but never its text or picture", async () => {
	const connection = signInConnection();
	const browser = await start(connection);
	const snap = await browser.snapshot();
	assert.match(snap.text, /^\(Google sign-in page/);
	assert.equal(snap.screenshot, undefined);
	assert.equal(connection.sentOf("Page.captureScreenshot").length, 0, "the page picture is never captured");
	assert.deepEqual(snap.elements.map((element) => element.name), ["Kevin Sun kevinsun@school.example", "Use another account", "Email or phone"]);
	assertNoRuntimeEnable(connection);
});

test("on the account chooser the agent may pick the account, and only that", async () => {
	const connection = signInConnection();
	const browser = await start(connection);
	const snap = await browser.snapshot();
	const account = elementBy(snap, "Kevin Sun kevinsun@school.example");
	const other = elementBy(snap, "Use another account");

	const outcome = await browser.click(account.ref);
	assert.match(outcome, /^Clicked "Kevin Sun kevinsun@school.example"/);
	assert.ok(connection.sentOf("Runtime.evaluate").some((entry) => String(entry.params.expression).includes("__cramseshAgentAllowSubmitOnce = true")), "the sign-in click passes the submit blocker");
	assert.equal(connection.allowSubmitOnce, false, "the allowance is one-shot");
	await assert.rejects(browser.click(other.ref), (error: unknown) => error instanceof BrowseRefusal && /isn't picking the signed-in account/.test(error.message));
});

test("after the account is picked, Google's own hops finish before the page is judged", async () => {
	const connection = signInConnection();
	// Google passes through a page the agent may not open itself, then lands on the class site.
	connection.clickRedirect = { url: "https://accounts.google.com/signin/oauth/id?authuser=0", title: "Sign in", safeEntryId: 100, safeUrl: SIGN_IN_URL };
	const browser = await start(connection, undefined, { signInRedirectMs: 2_000 });
	const snap = await browser.snapshot();
	setTimeout(() => (connection as unknown as { setDocument(url: string, title: string): void }).setDocument("https://canvas.example/courses/1", "Course home"), 300);
	const outcome = await browser.click(elementBy(snap, "Kevin Sun kevinsun@school.example").ref);
	assert.match(outcome, /now on "Course home" — https:\/\/canvas\.example\/courses\/1/);
});

test("picking the account by its spot on the picture waits for Google's hops too", async () => {
	const connection = signInConnection();
	connection.locationBackend = 401;
	connection.clickRedirect = { url: "https://accounts.google.com/signin/oauth/id?authuser=0", title: "Sign in", safeEntryId: 100, safeUrl: SIGN_IN_URL };
	const browser = await start(connection, undefined, { signInRedirectMs: 2_000 });
	await browser.snapshot();
	setTimeout(() => (connection as unknown as { setDocument(url: string, title: string): void }).setDocument("https://canvas.example/courses/1", "Course home"), 300);
	const outcome = await browser.clickAt(0.05, 0.02);
	assert.match(outcome, /on "Course home" — https:\/\/canvas\.example\/courses\/1/);
});

test("a sign-in that stops on a Google password page is still refused, naming the page", async () => {
	const connection = signInConnection();
	connection.clickRedirect = { url: "https://accounts.google.com/v3/signin/challenge/pwd?continue=x", title: "Sign in", safeEntryId: 100, safeUrl: SIGN_IN_URL };
	const browser = await start(connection, undefined, { signInRedirectMs: 300 });
	const snap = await browser.snapshot();
	await assert.rejects(
		browser.click(elementBy(snap, "Kevin Sun kevinsun@school.example").ref),
		(error: unknown) => error instanceof BrowseRefusal && /off-limits\. \(Google page \/v3\/signin\/challenge\/pwd\)$/.test(error.message),
	);
});

test("a chooser offering one account is answered without a model step; with two, the agent picks", async () => {
	const connection = signInConnection();
	const browser = await start(connection);
	const outcome = await browser.open(SIGN_IN_URL);
	assert.match(outcome, /^Opened .*\nSigned in with the only account offered \(kevinsun@school\.example\)\. Clicked "Kevin Sun kevinsun@school\.example"/);
	assert.ok(connection.sentOf("Runtime.evaluate").some((entry) => String(entry.params.expression).includes("__cramseshAgentAllowSubmitOnce = true")), "the same sign-in click, through the same checks");

	const two = signInConnection();
	two.axNodes.splice(3, 0, ax("link", "Other Person other@school.example", { id: "acct2", parent: "root", backend: 404 }));
	two.axNodes[0] = ax("RootWebArea", "Sign in", { id: "root", children: ["heading", "acct", "acct2", "other", "box"] });
	const browserTwo = await start(two);
	assert.doesNotMatch(await browserTwo.open(SIGN_IN_URL), /Signed in/, "two accounts: the agent chooses");
	assertNoRuntimeEnable(connection);
});

test("the agent may open the account chooser, never a Google password challenge", async () => {
	const connection = makeConnection();
	const browser = await start(connection);
	assert.match(await browser.open("https://accounts.google.com/v3/signin/accountchooser?continue=x"), /^Opened /);
	await assert.rejects(browser.open("https://accounts.google.com/v3/signin/challenge/pwd?continue=x"), BrowseRefusal);
	const navigations = connection.sentOf("Page.navigate").filter((entry) => String(entry.params.url).includes("accounts.google.com"));
	assert.equal(navigations.length, 1);
});

test("typing on a Google sign-in page is refused", async () => {
	const connection = signInConnection();
	const browser = await start(connection);
	const snap = await browser.snapshot();
	const box = elementBy(snap, "Email or phone");
	await assert.rejects(browser.typeIn(box.ref, "kevin@school.example"), (error: unknown) => error instanceof BrowseRefusal && /pick the account instead/.test(error.message));
	assert.equal(connection.sentOf("Input.insertText").length, 0);
});

test("the submit blocker is off while the learner drives and back on after hand-back", async () => {
	const connection = makeConnection();
	await start(connection);
	assert.equal(connection.blockerFlag, true, "the agent's blocker starts on");

	browserDriver().setController("owner");
	await settle(10);
	assert.equal(connection.blockerFlag, false, "the learner's sign-in form is not blocked");
	assert.ok(connection.sentOf("Page.removeScriptToEvaluateOnNewDocument").length > 0, "new pages get no blocker while the learner drives");

	browserDriver().setController("agent");
	await settle(10);
	assert.equal(connection.blockerFlag, true, "the blocker is back");
	assert.ok(connection.sentOf("Page.addScriptToEvaluateOnNewDocument").length >= 2, "the script is installed again");
	assertNoRuntimeEnable(connection);
});
