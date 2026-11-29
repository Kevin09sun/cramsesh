/**
 * The browsing agent's page engine (browser agent, stage 3): reads the active
 * tab's accessibility tree into a snapshot, and performs the few allowed
 * actions (click, open, scroll, back, switch tab) over the stage 2 CDP
 * connection.
 *
 * Hard rules carried over from stage 2:
 * - Runtime.enable is NEVER sent (sign-in pages detect it). Runtime.evaluate
 *   and Accessibility.enable are allowed.
 * - The owner always wins the wheel: every action waits while the owner is
 *   driving and resumes when they hand back.
 * - Nothing here types, submits, downloads or starts attempts; the
 *   classification lives in src/core/browse-safety.ts.
 */

import type { BrowserTab } from "../core/browser.ts";
import { agentNavigationReason, classifyClick } from "../core/browse-safety.ts";
import { BrowseRefusal, BrowseStopped, type AgentBrowser, type PageElement, type PageSnapshot } from "./browse-page.contract.ts";
import type { CdpConnection, CdpResult } from "./cdp-client.ts";
import {
	agentAttachedSessions,
	agentConnection,
	agentController,
	agentState,
	agentTabSession,
	browserDriver,
	setAgentState,
	subscribeBrowserState,
} from "./browser-session.ts";

const ELEMENT_CAP = 300;
const TEXT_CAP = 12_000;
const TEXT_COLLECT_CAP = 24_000;
const SPARSE_TEXT = 400;
const SETTLE_QUIET_MS = 1_500;
const NAVIGATION_TIMEOUT_MS = 10_000;
const DESCRIBE_CONCURRENCY = 25;
const FALLBACK_VIEWPORT = { width: 1280, height: 900 };
const DOWNLOAD_OUTCOME = "That's a file; saving files comes later — note its name and link in your report.";
const BLOCKER_FLAG = "__cramseshAgentBlocker";

/** Roles the agent may see and (mostly) click. */
const INTERACTIVE_ROLES = new Set([
	"link", "button", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option",
	"treeitem", "checkbox", "radio", "textbox", "searchbox", "combobox", "switch",
	"slider", "spinbutton", "disclosuretriangle", "togglebutton",
]);

/** Roles that bound a chunk of readable text. */
/** Structural nodes: never offered as clickable, even when focusable. */
const NON_ELEMENT_ROLES = new Set(["rootwebarea", "webarea", "document"]);

/** Roles that bound a chunk of readable text. */
const TEXT_BLOCK_ROLES = new Set([
	"paragraph", "listitem", "cell", "rowheader", "columnheader", "row", "list",
	"table", "blockquote", "form", "region", "article", "section", "main", "navigation",
]);

/** A file link (by extension), or a /download path. */
const FILE_PATH = /\.(?:pdf|docx?|pptx?|ppt|xlsx?|xls|zip)(?:$|[?#])/i;
const DOWNLOAD_PATH = /\/download(?:\/|$|\?|#)/i;

// ─── Small helpers ──────────────────────────────────────────────────────────

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringValue(source: Record<string, unknown> | null, key: string): string {
	const value = source?.[key];
	return typeof value === "string" ? value : "";
}

function named(title: string): string {
	const clean = title.trim().replace(/\s+/g, " ");
	return clean ? `"${clean}"` : "the page";
}

function absoluteUrl(raw: string, base: string): string {
	try {
		return new URL(raw, base || undefined).href;
	} catch {
		return raw;
	}
}

async function mapLimit<T, R>(items: T[], limit: number, visit: (item: T, index: number) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const workerCount = Math.min(Math.max(1, limit), items.length);
	const workers = Array.from({ length: workerCount }, async () => {
		for (;;) {
			const index = next++;
			if (index >= items.length) return;
			results[index] = await visit(items[index] as T, index);
		}
	});
	await Promise.all(workers);
	return results;
}

// ─── Accessibility tree reading ─────────────────────────────────────────────

interface AxNode {
	nodeId: string;
	role: string;
	name: string;
	backendNodeId: number | null;
	parentId: string | null;
	childIds: string[];
	ignored: boolean;
	properties: Array<{ name: string; value: unknown }>;
}

interface AxTree {
	byId: Map<string, AxNode>;
	roots: AxNode[];
}

function readAxNode(value: unknown): AxNode | null {
	const raw = asRecord(value);
	if (!raw) return null;
	const nodeId = typeof raw.nodeId === "string" ? raw.nodeId : "";
	if (!nodeId) return null;
	const role = asRecord(raw.role);
	const name = asRecord(raw.name);
	const childIds = Array.isArray(raw.childIds) ? raw.childIds.filter((id): id is string => typeof id === "string") : [];
	const properties: Array<{ name: string; value: unknown }> = [];
	if (Array.isArray(raw.properties)) {
		for (const entry of raw.properties) {
			const property = asRecord(entry);
			if (!property || typeof property.name !== "string") continue;
			const valueRecord = asRecord(property.value);
			properties.push({ name: property.name, value: valueRecord ? valueRecord.value : undefined });
		}
	}
	return {
		nodeId,
		role: stringValue(role, "value").toLowerCase(),
		name: stringValue(name, "value"),
		backendNodeId: typeof raw.backendDOMNodeId === "number" ? raw.backendDOMNodeId : null,
		parentId: typeof raw.parentId === "string" ? raw.parentId : null,
		childIds,
		ignored: raw.ignored === true,
		properties,
	};
}

function readAxNodes(result: CdpResult): AxNode[] {
	const nodes = (result as { nodes?: unknown }).nodes;
	if (!Array.isArray(nodes)) return [];
	const out: AxNode[] = [];
	for (const value of nodes) {
		const node = readAxNode(value);
		if (node) out.push(node);
	}
	return out;
}

function buildTree(nodes: AxNode[]): AxTree {
	const byId = new Map(nodes.map((node) => [node.nodeId, node]));
	const roots = nodes.filter((node) => node.parentId === null || !byId.has(node.parentId));
	return { byId, roots };
}

/** Visit nodes in document order; "skip" skips a subtree, "stop" ends the walk. */
function walkTree(tree: AxTree, visit: (node: AxNode) => "skip" | "stop" | void): void {
	const walk = (node: AxNode): boolean => {
		let descend = true;
		// Chrome wraps real content in ignored `none` / presentational nodes:
		// skip the node itself but still walk its children.
		if (!node.ignored) {
			const result = visit(node);
			if (result === "stop") return false;
			if (result === "skip") descend = false;
		}
		if (descend) {
			for (const id of node.childIds) {
				const child = tree.byId.get(id);
				if (child && !walk(child)) return false;
			}
		}
		return true;
	};
	for (const root of tree.roots) if (!walk(root)) return;
}

function propValue(node: AxNode, name: string): unknown {
	for (const property of node.properties) if (property.name === name) return property.value;
	return undefined;
}

function hasProp(node: AxNode, name: string): boolean {
	return node.properties.some((property) => property.name === name);
}

function insideForm(node: AxNode, byId: Map<string, AxNode>): boolean {
	let parentId = node.parentId;
	const seen = new Set<string>();
	while (parentId !== null && !seen.has(parentId)) {
		seen.add(parentId);
		const parent = byId.get(parentId);
		if (!parent) return false;
		if (parent.role === "form") return true;
		parentId = parent.parentId;
	}
	return false;
}

function tidyText(value: string): string {
	return value
		.replace(/ /g, " ")
		.replace(/[ \t\f\v]+/g, " ")
		.replace(/ *\n */g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** Readable text: headings (#-marked), StaticText, with block boundaries. */
function collectText(tree: AxTree): string {
	const parts: string[] = [];
	let length = 0;
	let stopped = false;
	const push = (text: string): void => {
		if (!text) return;
		parts.push(text);
		length += text.length;
		if (length > TEXT_COLLECT_CAP) stopped = true;
	};
	walkTree(tree, (node) => {
		if (stopped) return "stop";
		if (node.role === "heading") {
			const rawLevel = Number(propValue(node, "level"));
			const level = Number.isFinite(rawLevel) ? Math.min(6, Math.max(1, Math.round(rawLevel))) : 2;
			const text = node.name.trim().replace(/\s+/g, " ");
			if (text) push(`\n\n${"#".repeat(level)} ${text}\n`);
			return "skip";
		}
		if (node.role === "statictext") {
			// InlineTextBox children repeat the same text word-wrapped.
			push(node.name);
			return "skip";
		}
		if (TEXT_BLOCK_ROLES.has(node.role)) push("\n");
		return;
	});
	return tidyText(parts.join(""));
}

// ─── Elements ───────────────────────────────────────────────────────────────

interface DescribedNode {
	tag?: string;
	attributes: Record<string, string>;
}

async function describeNode(conn: CdpConnection, sessionId: string, backendNodeId: number): Promise<DescribedNode> {
	try {
		const result = await conn.send("DOM.describeNode", { backendNodeId, depth: 0 }, sessionId);
		const node = asRecord(result.node);
		const tag = typeof node?.nodeName === "string" ? node.nodeName.toLowerCase() : undefined;
		const attributes: Record<string, string> = {};
		if (Array.isArray(node?.attributes)) {
			const flat = node.attributes;
			for (let index = 0; index + 1 < flat.length; index += 2) {
				const key = flat[index];
				const value = flat[index + 1];
				if (typeof key === "string" && typeof value === "string") attributes[key.toLowerCase()] = value;
			}
		}
		return tag ? { tag, attributes } : { attributes };
	} catch {
		return { attributes: {} };
	}
}

function isDownload(attributes: Record<string, string>, href: string | undefined): boolean {
	if ("download" in attributes) return true;
	if (!href) return false;
	try {
		const parsed = new URL(href);
		if (FILE_PATH.test(parsed.pathname) || DOWNLOAD_PATH.test(parsed.pathname)) return true;
	} catch {
		/* not an address; test the raw value below */
	}
	return FILE_PATH.test(href) || DOWNLOAD_PATH.test(href);
}

async function collectElements(
	conn: CdpConnection,
	sessionId: string,
	tree: AxTree,
	pageUrl: string,
	refs: Map<number, number>,
	byRef: Map<number, PageElement>,
): Promise<PageElement[]> {
	const candidates: AxNode[] = [];
	walkTree(tree, (node) => {
		if (candidates.length >= ELEMENT_CAP) return "stop";
		if (node.backendNodeId === null) return;
		const interactive = INTERACTIVE_ROLES.has(node.role) || (!NON_ELEMENT_ROLES.has(node.role) && propValue(node, "focusable") === true);
		if (!interactive) return;
		candidates.push(node);
		return;
	});

	const elements = await mapLimit(candidates, DESCRIBE_CONCURRENCY, async (node, index): Promise<PageElement> => {
		const backendNodeId = node.backendNodeId as number;
		const ref = index + 1;
		const described = await describeNode(conn, sessionId, backendNodeId);
		const rawHref = described.attributes.href;
		const href = rawHref !== undefined ? absoluteUrl(rawHref, pageUrl) : undefined;
		const type = described.attributes.type?.toLowerCase();
		const element: PageElement = { ref, role: node.role, name: node.name.trim().replace(/\s+/g, " ") };
		if (described.tag) element.tag = described.tag;
		if (type) element.type = type;
		if (href) element.href = href;
		if (insideForm(node, tree.byId)) element.inForm = true;
		if (hasProp(node, "expanded")) element.expandable = true;
		if (isDownload(described.attributes, href)) element.download = true;
		return element;
	});

	for (const element of elements) {
		const candidate = candidates[element.ref - 1];
		if (candidate?.backendNodeId !== null && candidate?.backendNodeId !== undefined) {
			refs.set(element.ref, candidate.backendNodeId);
			byRef.set(element.ref, element);
		}
	}
	return elements;
}

// ─── Reading the page's own title and address ───────────────────────────────

interface PageLocation {
	title: string;
	url: string;
}

async function driverLocation(): Promise<PageLocation> {
	const status = await browserDriver().status();
	const active = status.tabs.find((tab) => tab.active);
	return { title: active?.title ?? "", url: active?.url ?? "" };
}

async function readLocation(conn: CdpConnection, sessionId: string): Promise<PageLocation> {
	try {
		const result = await conn.send(
			"Runtime.evaluate",
			{ expression: "({ title: document.title, url: location.href })", returnByValue: true },
			sessionId,
		);
		const value = asRecord(asRecord(result.result)?.value);
		if (value) {
			const title = typeof value.title === "string" ? value.title : "";
			const url = typeof value.url === "string" ? value.url : "";
			if (url) return { title, url };
		}
	} catch {
		/* fall back to the driver's view of the tab */
	}
	return driverLocation();
}

async function activeLocation(): Promise<PageLocation> {
	const tab = await agentTabSession();
	return tab ? readLocation(tab.conn, tab.sessionId) : driverLocation();
}

// ─── Navigation settling ────────────────────────────────────────────────────

/**
 * Run `act`, then wait for the main frame to navigate and load (up to 10 s),
 * or resolve after 1.5 s when nothing navigates. Events are observed on the
 * session the action started on.
 */
function waitForNavigation(conn: CdpConnection, sessionId: string, act: () => Promise<unknown>): Promise<boolean> {
	return new Promise<boolean>((resolve, reject) => {
		let navigated = false;
		let settled = false;
		let quietTimer: ReturnType<typeof setTimeout> | null = null;
		let navigationTimer: ReturnType<typeof setTimeout> | null = null;
		let unsubscribeNavigated = (): void => {};
		let unsubscribeLoaded = (): void => {};

		function cleanup(): void {
			if (quietTimer) clearTimeout(quietTimer);
			if (navigationTimer) clearTimeout(navigationTimer);
			quietTimer = null;
			navigationTimer = null;
			unsubscribeNavigated();
			unsubscribeLoaded();
		}

		function finish(value: boolean): void {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(value);
		}

		function fail(error: unknown): void {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error instanceof Error ? error : new Error(String(error)));
		}

		unsubscribeNavigated = conn.on(
			"Page.frameNavigated",
			(params) => {
				const frame = asRecord(params.frame);
				if (frame && typeof frame.parentId === "string") return;
				navigated = true;
				if (quietTimer) {
					clearTimeout(quietTimer);
					quietTimer = null;
				}
				if (!navigationTimer) navigationTimer = setTimeout(() => finish(true), NAVIGATION_TIMEOUT_MS);
			},
			sessionId,
		);
		unsubscribeLoaded = conn.on(
			"Page.loadEventFired",
			() => {
				if (navigated) finish(true);
			},
			sessionId,
		);
		quietTimer = setTimeout(() => finish(false), SETTLE_QUIET_MS);
		Promise.resolve()
			.then(act)
			.catch(fail);
	});
}

// ─── Off-limits enforcement after the fact ──────────────────────────────────

async function goBackQuiet(conn: CdpConnection, sessionId: string): Promise<void> {
	try {
		const history = await conn.send("Page.getNavigationHistory", {}, sessionId);
		const index = typeof history.currentIndex === "number" ? history.currentIndex : 0;
		const entries = Array.isArray(history.entries) ? history.entries : [];
		const previous = asRecord(entries[index - 1]);
		if (previous && typeof previous.id === "number") {
			await conn.send("Page.navigateToHistoryEntry", { entryId: previous.id }, sessionId);
			return;
		}
		await conn.send("Page.navigate", { url: "about:blank" }, sessionId);
	} catch {
		/* the refusal still stands */
	}
}

/** A redirect into an off-limits page is undone and refused. */
async function enforceOffLimits(): Promise<void> {
	const tab = await agentTabSession();
	if (!tab) return;
	const location = await readLocation(tab.conn, tab.sessionId);
	if (!location.url || /^about:blank$/i.test(location.url)) return;
	const reason = agentNavigationReason(location.url);
	if (!reason) return;
	await goBackQuiet(tab.conn, tab.sessionId);
	throw new BrowseRefusal(reason);
}

// ─── The submit blocker ─────────────────────────────────────────────────────

const BLOCKER_SCRIPT = `(() => {
	try {
		if (window.__cramseshAgentBlockerInstalled) {
			window.${BLOCKER_FLAG} = true;
			return;
		}
		window.__cramseshAgentBlockerInstalled = true;
		window.${BLOCKER_FLAG} = true;
		document.addEventListener("submit", (event) => {
			if (!window.${BLOCKER_FLAG}) return;
			event.preventDefault();
			event.stopImmediatePropagation();
		}, true);
		const proto = HTMLFormElement.prototype;
		const originalSubmit = proto.submit;
		const originalRequestSubmit = proto.requestSubmit;
		proto.submit = function (...args) {
			if (window.${BLOCKER_FLAG}) return undefined;
			return originalSubmit.apply(this, args);
		};
		proto.requestSubmit = function (...args) {
			if (window.${BLOCKER_FLAG}) return undefined;
			return originalRequestSubmit.apply(this, args);
		};
	} catch (error) {}
})();`;

// ─── The engine ─────────────────────────────────────────────────────────────

export function agentBrowser(signal: AbortSignal): AgentBrowser {
	/** ref → backendNodeId, valid until the next snapshot. */
	const refs = new Map<number, number>();
	const byRef = new Map<number, PageElement>();
	/** sessionId → identifier of the installed blocker script. */
	const blockerScripts = new Map<string, string>();

	function stoppedReason(): Error | null {
		if (signal.aborted) return new BrowseStopped("The run was stopped.");
		if (agentState() === null) return new BrowseStopped("The run was stopped.");
		if (!agentConnection()) return new BrowseStopped("The browser closed.");
		return null;
	}

	/** Wait until the agent holds the wheel (event-driven; rejects on stop/close). */
	function waitForWheel(): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			let done = false;
			let unsubscribe = (): void => {};
			function settle(error?: Error): void {
				if (done) return;
				done = true;
				unsubscribe();
				signal.removeEventListener("abort", onAbort);
				if (error) reject(error);
				else resolve();
			}
			function onAbort(): void {
				settle(new BrowseStopped("The run was stopped."));
			}
			function check(): void {
				const stopped = stoppedReason();
				if (stopped) {
					settle(stopped);
					return;
				}
				if (agentController() === "agent") settle();
			}
			unsubscribe = subscribeBrowserState(check);
			signal.addEventListener("abort", onAbort);
			check();
		});
	}

	async function requireSession(): Promise<{ conn: CdpConnection; targetId: string; sessionId: string }> {
		const tab = await agentTabSession();
		if (!tab) throw new BrowseStopped("The browser closed.");
		return tab;
	}

	async function ensureBlocker(conn: CdpConnection, sessionId: string): Promise<void> {
		if (!blockerScripts.has(sessionId)) {
			try {
				const result = await conn.send("Page.addScriptToEvaluateOnNewDocument", { source: BLOCKER_SCRIPT }, sessionId);
				const identifier = typeof result.identifier === "string" ? result.identifier : "";
				if (identifier) blockerScripts.set(sessionId, identifier);
			} catch {
				/* best effort: the click rules still refuse submits */
			}
		}
		await conn.send("Runtime.evaluate", { expression: `window.${BLOCKER_FLAG} = true;` }, sessionId).catch(() => {});
	}

	async function installBlockers(): Promise<void> {
		const conn = agentConnection();
		if (!conn) return;
		const sessions = agentAttachedSessions();
		await Promise.all(sessions.map(({ sessionId }) => ensureBlocker(conn, sessionId).catch(() => {})));
	}

	async function removeBlockers(): Promise<void> {
		const conn = agentConnection();
		for (const [sessionId, identifier] of [...blockerScripts]) {
			if (conn) {
				await conn.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }, sessionId).catch(() => {});
				await conn.send("Runtime.evaluate", { expression: `window.${BLOCKER_FLAG} = false;` }, sessionId).catch(() => {});
			}
		}
		blockerScripts.clear();
	}

	async function snapshot(): Promise<PageSnapshot> {
		await waitForWheel();
		const tab = await requireSession();
		await ensureBlocker(tab.conn, tab.sessionId);
		const location = await readLocation(tab.conn, tab.sessionId);

		await tab.conn.send("Accessibility.enable", {}, tab.sessionId).catch(() => {});
		const result = await tab.conn.send("Accessibility.getFullAXTree", {}, tab.sessionId);
		const tree = buildTree(readAxNodes(result));

		const rawText = collectText(tree);
		const truncated = rawText.length > TEXT_CAP;
		const text = truncated ? rawText.slice(0, TEXT_CAP) : rawText;

		refs.clear();
		byRef.clear();
		const elements = await collectElements(tab.conn, tab.sessionId, tree, location.url, refs, byRef);

		const title = location.title.trim() || tree.roots[0]?.name.trim() || "";
		const page: PageSnapshot = { title, url: location.url, text, truncated, elements };
		if (text.length < SPARSE_TEXT) {
			const shot = await tab.conn.send("Page.captureScreenshot", { format: "jpeg", quality: 60 }, tab.sessionId).catch(() => null);
			if (shot && typeof shot.data === "string" && shot.data) page.screenshot = shot.data;
		}
		return page;
	}

	function quadCenter(result: CdpResult | null): { x: number; y: number } | null {
		const quads = result && Array.isArray(result.quads) ? result.quads : [];
		const quad = quads[0];
		if (!Array.isArray(quad) || quad.length < 8) return null;
		const xs: number[] = [];
		const ys: number[] = [];
		for (let index = 0; index + 1 < quad.length; index += 2) {
			const x = quad[index];
			const y = quad[index + 1];
			if (typeof x === "number" && typeof y === "number") {
				xs.push(x);
				ys.push(y);
			}
		}
		if (xs.length === 0 || ys.length === 0) return null;
		const minX = Math.min(...xs);
		const maxX = Math.max(...xs);
		const minY = Math.min(...ys);
		const maxY = Math.max(...ys);
		if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
		return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
	}

	async function click(ref: number): Promise<string> {
		await waitForWheel();
		const backendNodeId = refs.get(ref);
		const element = byRef.get(ref);
		if (backendNodeId === undefined || !element) {
			throw new BrowseRefusal("That number isn't on the latest snapshot; take a new snapshot.");
		}
		const verdict = classifyClick(element);
		if (!verdict.allow) throw new BrowseRefusal(verdict.reason);
		if (element.download) return DOWNLOAD_OUTCOME;

		const tab = await requireSession();
		await ensureBlocker(tab.conn, tab.sessionId);
		await tab.conn.send("DOM.scrollIntoViewIfNeeded", { backendNodeId }, tab.sessionId).catch(() => {});
		const quads = await tab.conn.send("DOM.getContentQuads", { backendNodeId }, tab.sessionId).catch(() => null);
		const center = quadCenter(quads);
		if (!center) throw new BrowseRefusal("That item can't be clicked right now; take a new snapshot.");

		const before = await browserDriver().status();
		const knownTabs = new Set(before.tabs.map((tab) => tab.id));
		const x = Math.round(center.x);
		const y = Math.round(center.y);
		await waitForNavigation(tab.conn, tab.sessionId, async () => {
			await tab.conn.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0, clickCount: 0 }, tab.sessionId);
			await tab.conn.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }, tab.sessionId);
			await tab.conn.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 }, tab.sessionId);
		});

		await enforceOffLimits();
		const location = await activeLocation();
		const after = await browserDriver().status();
		const openedTab = after.tabs.some((openTab) => !knownTabs.has(openTab.id));
		const label = element.name.trim() || element.role;
		return `Clicked "${label}" — now on ${named(location.title)} — ${location.url}${openedTab ? " (opened a new tab)" : ""}`;
	}

	async function open(url: string): Promise<string> {
		await waitForWheel();
		const reason = agentNavigationReason(url);
		if (reason) throw new BrowseRefusal(reason);
		const tab = await requireSession();
		await ensureBlocker(tab.conn, tab.sessionId);
		await waitForNavigation(tab.conn, tab.sessionId, () => tab.conn.send("Page.navigate", { url }, tab.sessionId));
		await enforceOffLimits();
		const location = await activeLocation();
		return `Opened ${named(location.title)} — ${location.url}`;
	}

	async function scroll(direction: "up" | "down"): Promise<string> {
		await waitForWheel();
		const tab = await requireSession();
		const metrics = await tab.conn.send("Page.getLayoutMetrics", {}, tab.sessionId).catch(() => null);
		const viewport =
			asRecord(metrics?.cssVisualViewport) ??
			asRecord(metrics?.visualViewport) ??
			asRecord(metrics?.cssLayoutViewport) ??
			asRecord(metrics?.layoutViewport);
		const width = typeof viewport?.clientWidth === "number" && viewport.clientWidth > 0 ? viewport.clientWidth : FALLBACK_VIEWPORT.width;
		const height = typeof viewport?.clientHeight === "number" && viewport.clientHeight > 0 ? viewport.clientHeight : FALLBACK_VIEWPORT.height;
		const amount = Math.round(height * 0.85);
		await tab.conn.send(
			"Input.dispatchMouseEvent",
			{
				type: "mouseWheel",
				x: Math.round(width / 2),
				y: Math.round(height / 2),
				deltaX: 0,
				deltaY: direction === "down" ? amount : -amount,
				modifiers: 0,
			},
			tab.sessionId,
		);
		return direction === "down" ? "Scrolled down." : "Scrolled up.";
	}

	async function back(): Promise<string> {
		await waitForWheel();
		const tab = await requireSession();
		const history = await tab.conn.send("Page.getNavigationHistory", {}, tab.sessionId);
		const index = typeof history.currentIndex === "number" ? history.currentIndex : 0;
		const entries = Array.isArray(history.entries) ? history.entries : [];
		const previous = asRecord(entries[index - 1]);
		if (!previous || typeof previous.id !== "number") return "There's no previous page.";
		const previousUrl = typeof previous.url === "string" ? previous.url : "";
		if (previousUrl) {
			const reason = agentNavigationReason(previousUrl);
			if (reason) throw new BrowseRefusal(reason);
		}
		await waitForNavigation(tab.conn, tab.sessionId, () => tab.conn.send("Page.navigateToHistoryEntry", { entryId: previous.id }, tab.sessionId));
		await enforceOffLimits();
		const location = await activeLocation();
		return `Went back to ${named(location.title)} — ${location.url}`;
	}

	async function tabs(): Promise<BrowserTab[]> {
		await waitForWheel();
		// Off-limits tabs (mail, account pages) stay listed — the agent must not
		// trip over them — but their titles and addresses are never shown.
		return (await browserDriver().status()).tabs.map((tab) =>
			tab.url && agentNavigationReason(tab.url) ? { ...tab, title: "(off-limits tab)", url: "(hidden)" } : tab);
	}

	async function switchTab(id: string): Promise<string> {
		await waitForWheel();
		const status = await browserDriver().status();
		const tab = status.tabs.find((candidate) => candidate.id === id);
		if (!tab) throw new BrowseRefusal("That tab isn't open.");
		if (tab.url) {
			const reason = agentNavigationReason(tab.url);
			if (reason) throw new BrowseRefusal(reason);
		}
		try {
			await browserDriver().activateTab(id);
		} catch {
			throw new BrowseRefusal("That tab isn't open.");
		}
		await enforceOffLimits();
		const location = await activeLocation();
		return `Switched to ${named(location.title)} — ${location.url}`;
	}

	async function begin(chatId: string, goal: string): Promise<void> {
		if (agentState() !== null) throw new BrowseRefusal("The browser is busy with another request.");
		await browserDriver().open();
		browserDriver().setController("agent");
		setAgentState({ chatId, goal, activity: "Starting", waitingFor: null });
		const conn = agentConnection();
		if (conn) await conn.send("Browser.setDownloadBehavior", { behavior: "deny" }).catch(() => {});
		await installBlockers();
	}

	async function end(): Promise<void> {
		const conn = agentConnection();
		try {
			if (conn) await conn.send("Browser.setDownloadBehavior", { behavior: "default" }).catch(() => {});
			await removeBlockers();
		} finally {
			// Whatever cleanup threw, the wheel always goes back to the owner.
			setAgentState(null);
			browserDriver().setController("owner");
		}
	}

	function setActivity(activity: string): void {
		const current = agentState();
		if (!current) return;
		setAgentState({ ...current, activity });
	}

	async function askLearner(reason: string): Promise<void> {
		const current = agentState();
		if (!current) throw new BrowseStopped("The run was stopped.");
		setAgentState({ ...current, waitingFor: reason });
		browserDriver().setController("owner");
		if (/passkey|security key|windows hello/i.test(reason)) {
			await browserDriver().showWindow().catch(() => {});
		}
		await waitForWheel();
		const resumed = agentState();
		if (resumed) setAgentState({ ...resumed, waitingFor: null });
	}

	return { begin, end, setActivity, snapshot, click, open, scroll, back, tabs, switchTab, askLearner };
}