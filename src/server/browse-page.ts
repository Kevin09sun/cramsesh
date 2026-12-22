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
 * - Typing goes only into one-line boxes that do not look like they take an
 *   answer or a message, never into a posting form; the only submit it lets through is a checked GET form, one at a time.
 *   Everything else is refused; the classification lives in
 *   src/core/browse-safety.ts.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseHTML } from "linkedom";
import type { BrowserTab } from "../core/browser.ts";
import { agentNavigationReason, classifyClick, isGoogleSignInPage, type ClickTarget } from "../core/browse-safety.ts";
import {
	BrowseRefusal,
	BrowseStopped,
	type AgentBrowser,
	type FolderPeek,
	type FolderSave,
	type PageCapture,
	type PageElement,
	type PageSnapshot,
	type ProblemInput,
	type SaveTarget,
	type SavedItem,
	type SaveTiming,
} from "./browse-page.contract.ts";
import {
	FOLDER_DEPTH,
	MAX_DOWNLOAD_BYTES,
	classifyResponseFile,
	fileDownloadUrl,
	filesOnPage,
	folderLinkKind,
	headerValue,
	isFileAddress,
	isItemPage,
	withoutFragment,
	looksLikeHtml,
	problemsFilename,
	sanitizeWindowsFilename,
	uniqueFilename,
	validateDownloadedFile,
	type FileLink,
} from "./browse-save.ts";
import { CdpTimeoutError, type CdpConnection, type CdpResult } from "./cdp-client.ts";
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
/** Above this much readable text a page is read at once, so a picture is not
 *  worth the capture and model round trip (owner, 2026-12-12: fewer screenshots). */
const PICTURE_TEXT_LIMIT = 2_000;
/** How long the DOM must stay still before an action counts as settled. */
const QUIET_MS = 300;
/** An action that starts no navigation settles within this window. */
const ACTION_SETTLE_CAP_MS = 1_500;
/** A navigation gets this long to reach DOMContentLoaded and go quiet. */
const NAVIGATION_TIMEOUT_MS = 10_000;
/** When the browser is slow to answer the command itself (Canvas took 15–20 s
 *  on 2026-12-17 while its pages went on loading), the page gets this much
 *  longer to arrive before the action counts as failed. */
const LATE_NAVIGATION_WAIT_MS = 10_000;
/** How long Google may take to hop back to the class site after an account is picked. */
const SIGN_IN_REDIRECT_MS = 8_000;
/** Pages that never go quiet (Google editors keep syncing) count as settled
 *  this long after their content is in, instead of at NAVIGATION_TIMEOUT_MS. */
const NEVER_QUIET_SETTLE_MS = 2_000;
const NEVER_QUIET_HOSTS = new Set(["docs.google.com"]);

function isNeverQuietPage(url: string): boolean {
	try {
		return NEVER_QUIET_HOSTS.has(new URL(url).hostname.toLowerCase());
	} catch {
		return false;
	}
}
/** A page whose text and links have not grown for this long is readable, even
 *  while spinners, clocks or banners keep changing it. */
const READABLE_STABLE_MS = 1_000;
/** Less text than this is a loading shell, not a readable page. */
const READABLE_MIN_CHARS = 200;
/** How long another site's request may hold a page back: those are widgets and
 *  trackers (a donation banner's frame held a fully drawn Khan Academy page to
 *  the 10 s limit, 2026-12-22). The page's own requests hold it until they end. */
const OTHER_SITE_REQUEST_MS = 1_000;
/** The site an address belongs to, near enough to tell a page's own requests
 *  from a widget's: the last two labels of its host. */
function siteOf(url: unknown): string {
	try {
		return new URL(String(url)).hostname.toLowerCase().split(".").slice(-2).join(".");
	} catch {
		return "";
	}
}
/** How often to re-check navigation/pending-request state while waiting. */
const SETTLE_POLL_MS = 50;
/** Extra time the server gives the in-page quiet check before giving up on it. */
const QUIET_RACE_CUSHION_MS = 500;
const DESCRIBE_CONCURRENCY = 25;
const FALLBACK_VIEWPORT = { width: 1280, height: 900 };
const DOWNLOAD_OUTCOME = "That's a file; saving files comes later — note its name and link in your report.";
const BLOCKER_FLAG = "__cramseshAgentBlocker";
/** Set before pressing Enter in a checked GET form; the blocker consumes it once. */
const ALLOWANCE_FLAG = "__cramseshAgentAllowSubmitOnce";
const ANSWER_BOX_REFUSAL = "That box looks like it takes an answer or a message; typing there isn't allowed.";
/** What the agent sees instead of a Google sign-in page's text and picture. */
/** Google's account chooser (the list of signed-in accounts). */
const ACCOUNT_CHOOSER = /^https:\/\/accounts\.google\.com\/[^?#]*accountchooser/i;
const SIGN_IN_PAGE_TEXT = "(Google sign-in page — its text and picture are hidden. Pick the account already signed in here, or Continue.)";
/** Words that mark a box as taking an answer or a message, in its own names. */
const ANSWER_WORDS = /\b(answers?|responses?|solutions?|your work|reply|replies|comments?|explain|messages?|chat|feedback|essay)\b/i;
/** Its surroundings may also mark it: a box inside a question or quiz. */
const ANSWER_SURROUNDINGS = /\b(answers?|responses?|solutions?|reply|replies|comments?|messages?|chat|feedback|essay|questions?|quiz(zes)?|assessments?|exams?|submissions?)\b/i;
const TYPEABLE_ROLES = new Set(["textbox", "searchbox", "spinbutton", "combobox"]);
const TYPEABLE_INPUT_TYPES = new Set(["", "text", "search", "number"]);
/** A page is picture-based when one picture covers this much of the viewport. */
const PICTURE_COVERAGE = 0.35;
const PICTURE_CANDIDATE_CAP = 30;
/** Picture boxes measured side by side (a serial pass cost a round trip per picture). */
const BOX_CHECK_CONCURRENCY = 8;
/** A picture counts as part of the e-book pages when it covers this much of the viewport. */
const PAGE_PART_COVERAGE = 0.1;
/** Pages are captured at twice the screen's detail, so small print stays readable. */
const PAGE_CAPTURE_SCALE = 2;
/** Levels walked above a point to find an interactive ancestor or a form. */
const MAX_HIT_ANCESTORS = 6;
/** A hidden page's load is awaited this long at most. */
const PAGE_LINKS_LOAD_MS = 15_000;
/** After load, links are re-read until they stop changing, for this long at most. */
const PAGE_LINKS_SETTLE_MS = 4_000;
const PAGE_LINKS_POLL_MS = 500;
/** Hidden pages a folder save reads at once, and files it saves at once. */
const PARALLEL_PAGES = 3;
/** Folders on a page read for the agent's view: how many, how many at once,
 *  how long the view waits (slower ones finish for later views), and how many
 *  items it lists. */
const PEEK_FOLDERS = 12;
const PARALLEL_PEEKS = 4;
const PEEK_WAIT_MS = 8_000;
const PEEK_ITEMS = 300;
/** Folders inside those folders, listed too when their pages come whole in
 *  their HTML (Schoology's do): how many at most. */
const PEEK_SUBFOLDERS = 40;
const PARALLEL_SAVES = 3;
/** Page parts whose links are site navigation, not content. */
const CHROME_TAGS = new Set(["nav", "header", "footer", "aside"]);
const CHROME_ROLES = new Set(["navigation", "banner", "contentinfo", "toolbar", "menu", "menubar"]);
/** Words in an id or class that mark site navigation rather than content. */
const CHROME_MARKS = ["breadcrumb", "toolbar", "navigator", "navbtn", "dropdown"];

interface DomTreeNode {
	nodeType?: number;
	nodeName?: string;
	nodeValue?: string;
	attributes?: string[];
	children?: DomTreeNode[];
	shadowRoots?: DomTreeNode[];
	contentDocument?: DomTreeNode;
	documentURL?: string;
	backendNodeId?: number;
}

/**
 * A page's title and content links, from its DOM tree. Links inside menus,
 * headers, footers, side panels, breadcrumbs, toolbars (Schoology's
 * Prev/Next/Up) and dropdowns (its list of every folder) are left out: they
 * lead around the site, not into the folder.
 */
function linksFromTree(root: DomTreeNode | undefined, url: string, pictures?: FileLink[]): { title: string; links: FileLink[] } {
	let title = "";
	const links: FileLink[] = [];
	const attrs = (node: DomTreeNode): Record<string, string> => {
		const out: Record<string, string> = {};
		const list = node.attributes ?? [];
		for (let i = 0; i + 1 < list.length; i += 2) out[list[i]!.toLowerCase()] = list[i + 1]!;
		return out;
	};
	const textOf = (node: DomTreeNode): string =>
		node.nodeType === 3 ? (node.nodeValue ?? "") : (node.children ?? []).map(textOf).join(" ");
	const walk = (node: DomTreeNode, base: string, inChrome: boolean): void => {
		const tag = (node.nodeName ?? "").toLowerCase();
		const a = attrs(node);
		const marks = `${a.id ?? ""} ${a.class ?? ""}`.toLowerCase();
		const chrome = inChrome || CHROME_TAGS.has(tag) || CHROME_ROLES.has((a.role ?? "").toLowerCase()) || CHROME_MARKS.some((mark) => marks.includes(mark));
		if (tag === "title" && !title) title = textOf(node).replace(/\s+/g, " ").trim();
		if (tag === "a" && a.href && !chrome) {
			try {
				links.push({ href: new URL(a.href, base).href, text: textOf(node).replace(/\s+/g, " ").trim().slice(0, 200) });
			} catch {
				/* not an address */
			}
		}
		// A picture can be the page's own material (an image item); `data-src`
		// is where a lazy-loaded picture keeps its real address.
		if (pictures && tag === "img" && !chrome) {
			for (const address of [a["data-src"], a.src]) {
				if (!address) continue;
				try {
					pictures.push({ href: new URL(address, base).href, text: (a.alt ?? "").replace(/\s+/g, " ").trim().slice(0, 200) });
				} catch {
					/* not an address */
				}
			}
		}
		for (const child of node.children ?? []) walk(child, base, chrome);
		for (const shadow of node.shadowRoots ?? []) walk(shadow, base, chrome);
		if (node.contentDocument) walk(node.contentDocument, node.contentDocument.documentURL || base, chrome);
	};
	if (root) walk(root, url, false);
	return { title, links };
}

/** A loaded page's address, title and content links, read from the DOM (no page script runs). */
async function readContentLinks(conn: CdpConnection, sessionId: string): Promise<{ url: string; title: string; links: Array<{ href: string; text: string }> }> {
	const { root } = await conn.send("DOM.getDocument", { depth: -1, pierce: true }, sessionId) as { root?: DomTreeNode };
	const url = root?.documentURL ?? "";
	return { url, ...linksFromTree(root, url) };
}

/** Parsed HTML as the DOM tree shape CDP gives (no script runs, nothing loads). */
function htmlTree(node: Node): DomTreeNode {
	if (node.nodeType === 3) return { nodeType: 3, nodeName: "#text", nodeValue: node.nodeValue ?? "" };
	const element = node as Element;
	const attributes: string[] = [];
	for (const attribute of Array.from(element.attributes ?? [])) attributes.push(attribute.name, attribute.value);
	// A template's content is not on the page until a script puts it there.
	const children = (node.nodeName ?? "").toLowerCase() === "template" ? [] : Array.from(node.childNodes ?? []).map(htmlTree);
	return { nodeType: node.nodeType, nodeName: node.nodeName, attributes, children };
}

/**
 * The content links and pictures in a page's HTML as the server sent it.
 * Pages a site draws on the server (Schoology's folders and file pages) list
 * everything here, read in well under a second; pages drawn by scripts list
 * nothing, and the caller loads those in a hidden tab instead. A save reads
 * an image item's own picture from here: often only the site's small preview
 * is a link.
 */
export function contentFilesFromHtml(html: string, url: string): { title: string; links: FileLink[]; pictures: FileLink[] } {
	const { document } = parseHTML(html);
	const pictures: FileLink[] = [];
	const read = linksFromTree(htmlTree(document.documentElement as unknown as Node), url, pictures);
	return { ...read, pictures };
}

/** Most HTML a page read keeps (Schoology's pages are about 0.2–0.3 MB). */
const PAGE_HTML_CAP = 5 * 1024 * 1024;
/** How long a page's HTML may take at the network layer. */
const PAGE_FETCH_MS = 8_000;

/** A paused response's body as HTML text, or null when it can't be read or is too big. */
async function pausedHtml(conn: CdpConnection, sessionId: string, requestId: string): Promise<string | null> {
	try {
		const body = await conn.send("Fetch.getResponseBody", { requestId }, sessionId);
		const encoded = typeof body.body === "string" ? body.body : "";
		const bytes = body.base64Encoded === true ? Buffer.from(encoded, "base64") : Buffer.from(encoded, "utf-8");
		return bytes.length > 0 && bytes.length <= PAGE_HTML_CAP ? bytes.toString("utf8") : null;
	} catch {
		return null;
	}
}

// Saving (stage 4): one download at a time through Chrome, then move the
// result into the run's folder. Chrome gets 20 s to start and 120 s to finish.
const FETCH_TIMEOUT_MS = 30_000;
/** A site answering 429: tries per file, the wait when it names none, the most it may ask. */
const BUSY_ATTEMPTS = 3;
const BUSY_WAIT_MS = 2_000;
const BUSY_WAIT_CAP_MS = 10_000;
const DOWNLOAD_START_TIMEOUT_MS = 20_000;
const DOWNLOAD_COMPLETE_TIMEOUT_MS = 120_000;
const MAX_PROBLEMS = 40;
const MAX_PROBLEM_TEXT = 8_000;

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
	"table", "blockquote", "form", "region", "article", "section", "main",
]);

/** Site chrome around the content (menus, headers, footers, side panels): its
 *  text is not read, so each turn carries the page, not the site around it. */
const CHROME_AX_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary"]);

/** A file link (by extension), or a /download path. */
const FILE_PATH = /\.(?:pdf|docx?|pptx?|ppt|xlsx?|xls|odt|zip)(?:$|[?#])/i;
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
		// Menus, headers and footers are the site around the page, not the page.
		if (CHROME_AX_ROLES.has(node.role)) return "skip";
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

/**
 * Tag and attributes of every element in the page, keyed by backend id, from
 * one DOM read — the whole page instead of a round trip per clickable item
 * (owner, 2026-12-12: use the DOM to make snapshots faster). Also carries the
 * document's own address for the after-read off-limits check. null when the
 * page can't be read this way; callers then describe items one by one.
 */
async function readDomIndex(
	conn: CdpConnection,
	sessionId: string,
): Promise<{ index: Map<number, DescribedNode>; url: string } | null> {
	try {
		const { root } = await conn.send("DOM.getDocument", { depth: -1, pierce: true }, sessionId) as { root?: DomTreeNode };
		if (!root) return null;
		const index = new Map<number, DescribedNode>();
		const walk = (node: DomTreeNode): void => {
			const backend = node.backendNodeId;
			if (typeof backend === "number" && node.nodeType !== 3) {
				const attributes: Record<string, string> = {};
				const flat = node.attributes ?? [];
				for (let i = 0; i + 1 < flat.length; i += 2) {
					const key = flat[i];
					const value = flat[i + 1];
					if (typeof key === "string" && typeof value === "string") attributes[key.toLowerCase()] = value;
				}
				const tag = typeof node.nodeName === "string" ? node.nodeName.toLowerCase() : undefined;
				index.set(backend, tag ? { tag, attributes } : { attributes });
			}
			for (const child of node.children ?? []) walk(child);
			for (const shadow of node.shadowRoots ?? []) walk(shadow);
			if (node.contentDocument) walk(node.contentDocument);
		};
		walk(root);
		return { index, url: typeof root.documentURL === "string" ? root.documentURL : "" };
	} catch {
		return null;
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

// ─── What is under a spot in the picture ────────────────────────────────────

interface RawNode {
	tag?: string;
	attributes: Record<string, string>;
	backendNodeId: number | null;
	nodeId: number | null;
	parentId: number | null;
}

/** Read one DOM node, including the parent link needed to walk upwards. */
async function describeRaw(
	conn: CdpConnection,
	sessionId: string,
	target: { backendNodeId?: number; nodeId?: number },
): Promise<RawNode | null> {
	try {
		const params: Record<string, unknown> = { depth: 0 };
		if (target.backendNodeId !== undefined) params.backendNodeId = target.backendNodeId;
		else if (target.nodeId !== undefined) params.nodeId = target.nodeId;
		const result = await conn.send("DOM.describeNode", params, sessionId);
		const node = asRecord(result.node);
		if (!node) return null;
		const tag = typeof node.nodeName === "string" ? node.nodeName.toLowerCase() : undefined;
		const attributes: Record<string, string> = {};
		if (Array.isArray(node.attributes)) {
			const flat = node.attributes;
			for (let index = 0; index + 1 < flat.length; index += 2) {
				const key = flat[index];
				const value = flat[index + 1];
				if (typeof key === "string" && typeof value === "string") attributes[key.toLowerCase()] = value;
			}
		}
		return {
			...(tag ? { tag } : {}),
			attributes,
			backendNodeId: typeof node.backendNodeId === "number" ? node.backendNodeId : null,
			nodeId: typeof node.nodeId === "number" ? node.nodeId : null,
			parentId: typeof node.parentId === "number" ? node.parentId : null,
		};
	} catch {
		return null;
	}
}

interface PartialAx {
	nodes: AxNode[];
	byId: Map<string, AxNode>;
	byBackend: Map<number, AxNode>;
}

/** The accessibility nodes for a DOM node and its relatives, keyed by backend id. */
async function readPartialAx(conn: CdpConnection, sessionId: string, backendNodeId: number): Promise<PartialAx> {
	const nodes: AxNode[] = [];
	const byBackend = new Map<number, AxNode>();
	try {
		const result = await conn.send("Accessibility.getPartialAXTree", { backendNodeId, fetchRelatives: true }, sessionId);
		nodes.push(...readAxNodes(result));
		for (const node of nodes) {
			if (node.backendNodeId === null) continue;
			const existing = byBackend.get(node.backendNodeId);
			// An ignored AX wrapper must not hide the real node behind it.
			if (!existing || (existing.ignored && !node.ignored)) byBackend.set(node.backendNodeId, node);
		}
	} catch {
		/* no accessibility picture: the spot is treated as non-interactive */
	}
	return { nodes, byId: new Map(nodes.map((node) => [node.nodeId, node])), byBackend };
}

interface HitChainNode {
	backendNodeId: number | null;
	tag?: string;
	attributes: Record<string, string>;
	ax: AxNode | null;
}

/** The hit element and its ancestors (up to the cap), with AX roles and DOM tags. */
async function describeChain(conn: CdpConnection, sessionId: string, backendNodeId: number): Promise<HitChainNode[]> {
	const partial = await readPartialAx(conn, sessionId, backendNodeId);
	const chain: HitChainNode[] = [];
	const seen = new Set<number>();
	// Walk the accessibility parents: they exist even when the DOM agent has
	// not assigned node ids (we never enable it). Each AX node still names a
	// backend node, which describeNode turns into a tag and attributes.
	let ax = partial.byBackend.get(backendNodeId) ?? null;
	for (let depth = 0; ax && depth <= MAX_HIT_ANCESTORS; depth++) {
		const backend = ax.backendNodeId;
		if (backend !== null && !seen.has(backend)) {
			seen.add(backend);
			const raw = await describeRaw(conn, sessionId, { backendNodeId: backend });
			chain.push({
				backendNodeId: backend,
				...(raw?.tag ? { tag: raw.tag } : {}),
				attributes: raw?.attributes ?? {},
				ax,
			});
		}
		ax = ax.parentId !== null ? (partial.byId.get(ax.parentId) ?? null) : null;
	}
	if (chain.length > 0) return chain;

	// Fallback for a document without an accessibility tree: DOM parent links.
	let target: { backendNodeId?: number; nodeId?: number } = { backendNodeId };
	for (let depth = 0; depth <= MAX_HIT_ANCESTORS; depth++) {
		const raw = await describeRaw(conn, sessionId, target);
		if (!raw || raw.backendNodeId === null) break;
		if (seen.has(raw.backendNodeId)) break;
		seen.add(raw.backendNodeId);
		chain.push({
			backendNodeId: raw.backendNodeId,
			...(raw.tag ? { tag: raw.tag } : {}),
			attributes: raw.attributes,
			ax: partial.byBackend.get(raw.backendNodeId) ?? null,
		});
		if (raw.parentId === null) break;
		target = { nodeId: raw.parentId };
	}
	return chain;
}

/** The nearest ancestor (or the hit itself) with a role that takes clicks. */
function interactiveAncestor(chain: HitChainNode[]): { node: HitChainNode; ax: AxNode } | null {
	for (const node of chain) {
		if (node.ax && !node.ax.ignored && INTERACTIVE_ROLES.has(node.ax.role)) return { node, ax: node.ax };
	}
	return null;
}

function clickTargetFrom(node: HitChainNode, ax: AxNode, pageUrl: string, inForm: boolean): ClickTarget {
	const target: ClickTarget = { role: ax.role, name: ax.name.trim().replace(/\s+/g, " ") };
	if (node.tag) target.tag = node.tag;
	if (node.attributes.href !== undefined) target.href = absoluteUrl(node.attributes.href, pageUrl);
	if (node.attributes.type) target.type = node.attributes.type.toLowerCase();
	if (inForm) target.inForm = true;
	if (hasProp(ax, "expanded")) target.expandable = true;
	if (isDownload(node.attributes, target.href)) target.download = true;
	return target;
}

async function readViewport(conn: CdpConnection, sessionId: string): Promise<{ width: number; height: number }> {
	const metrics = await conn.send("Page.getLayoutMetrics", {}, sessionId).catch(() => null);
	const viewport =
		asRecord(metrics?.cssVisualViewport) ??
		asRecord(metrics?.visualViewport) ??
		asRecord(metrics?.cssLayoutViewport) ??
		asRecord(metrics?.layoutViewport);
	const width = typeof viewport?.clientWidth === "number" && viewport.clientWidth > 0 ? viewport.clientWidth : FALLBACK_VIEWPORT.width;
	const height = typeof viewport?.clientHeight === "number" && viewport.clientHeight > 0 ? viewport.clientHeight : FALLBACK_VIEWPORT.height;
	return { width, height };
}

/** True when a picture (or several) fills at least 35% of the viewport. */
async function isPictureBased(conn: CdpConnection, sessionId: string, tree: AxTree): Promise<boolean> {
	const { width, height } = await readViewport(conn, sessionId);
	const area = width * height;
	if (area <= 0) return false;
	const candidates: number[] = [];
	const seen = new Set<number>();
	walkTree(tree, (node) => {
		if (candidates.length >= PICTURE_CANDIDATE_CAP) return "stop";
		if (node.backendNodeId === null || seen.has(node.backendNodeId)) return;
		const role = node.role;
		if (role !== "image" && role !== "canvas" && role !== "svgroot" && !role.startsWith("graphics")) return;
		seen.add(node.backendNodeId);
		candidates.push(node.backendNodeId);
	});
	let found = false;
	await mapLimit(candidates, BOX_CHECK_CONCURRENCY, async (backendNodeId) => {
		if (found) return;
		const box = boxFromBoxModel(await conn.send("DOM.getBoxModel", { backendNodeId }, sessionId).catch(() => null));
		if (box && box.width * box.height >= area * PICTURE_COVERAGE) found = true;
	});
	return found;
}

/** Why this snapshot element may not be typed into, or null when it is a page/search box. */
/** Builds the URL a GET form submits: its action with ALL its fields as the
 *  query (as browsers do), the typed value in the box, and the default
 *  button's own name/value. Runs in the page via callFunctionOn (no
 *  Runtime.enable). null when it can't be read. */
const SUBMISSION_URL_FN = `function (value) {
	var form = this.form;
	if (!form) return null;
	var data = new FormData(form);
	if (this.name) data.set(this.name, value);
	var button = form.querySelector('button:not([type]), button[type="submit"], input[type="submit"], input[type="image"]');
	if (button && button.name) data.append(button.name, button.value || "");
	var url = new URL((button && button.getAttribute("formaction")) || form.getAttribute("action") || location.href, location.href);
	var query = new URLSearchParams();
	data.forEach(function (v, k) { if (typeof v === "string") query.append(k, v); });
	url.search = query.toString();
	return url.href;
}`;

async function getSubmissionUrl(conn: CdpConnection, sessionId: string, backendNodeId: number, value: string): Promise<string | null> {
	try {
		const resolved = await conn.send("DOM.resolveNode", { backendNodeId }, sessionId) as { object?: { objectId?: string } };
		const objectId = resolved.object?.objectId;
		if (!objectId) return null;
		const result = await conn.send("Runtime.callFunctionOn", {
			objectId,
			functionDeclaration: SUBMISSION_URL_FN,
			arguments: [{ value }],
			returnByValue: true,
		}, sessionId) as { result?: { value?: unknown } };
		await conn.send("Runtime.releaseObject", { objectId }, sessionId).catch(() => {});
		return typeof result.result?.value === "string" ? result.result.value : null;
	} catch {
		return null;
	}
}

/** The form method Enter would use for this box: the default button's own
 *  formmethod wins over the form's. null = not in a form. Runs in the page
 *  via callFunctionOn (no Runtime.enable); reaches a form at any depth. */
const FORM_METHOD_FN = `function () {
	var form = this.form;
	if (!form) return null;
	var button = form.querySelector('button:not([type]), button[type="submit"], input[type="submit"], input[type="image"]');
	var override = button && button.getAttribute("formmethod");
	return String(override || form.getAttribute("method") || "get").trim().toLowerCase() || "get";
}`;

/** Splits joined identifiers ("currentPageIndexTextField", "input_search")
 *  into words so word tests see them. */
function identifierWords(value: string): string {
	return value.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([a-zA-Z])(\d)/g, "$1 $2").replace(/[_\-.:]+/g, " ");
}

/** Why this snapshot element may not be typed into, or null when it is a
 *  one-line box that does not look like it takes an answer or a message. */
function typeableBoxProblem(element: PageElement, chain: HitChainNode[]): string | null {
	const attributes = chain[0]?.attributes ?? {};
	const role = element.role.toLowerCase();
	const tag = (element.tag ?? "").toLowerCase();
	const type = (element.type ?? attributes.type ?? "").toLowerCase();
	if (!TYPEABLE_ROLES.has(role) || tag !== "input" || !TYPEABLE_INPUT_TYPES.has(type)) return ANSWER_BOX_REFUSAL;
	const editable = attributes.contenteditable;
	if (editable !== undefined && editable.toLowerCase() !== "false") return ANSWER_BOX_REFUSAL;
	const own = [element.name, attributes.placeholder, attributes["aria-label"], attributes.title, attributes.id, attributes.name, attributes.class]
		.filter((value): value is string => typeof value === "string" && value.length > 0)
		.map(identifierWords)
		.join(" ");
	if (ANSWER_WORDS.test(own)) return ANSWER_BOX_REFUSAL;
	const around = chain.slice(1)
		.flatMap((node) => [node.attributes.id, node.attributes.class, node.attributes["aria-label"], node.attributes.title, node.attributes.role, node.attributes.name])
		.filter((value): value is string => typeof value === "string" && value.length > 0)
		.map(identifierWords)
		.join(" ");
	if (ANSWER_SURROUNDINGS.test(around)) return ANSWER_BOX_REFUSAL;
	return null;
}

async function formMethodOf(conn: CdpConnection, sessionId: string, backendNodeId: number): Promise<string | null | undefined> {
	try {
		const resolved = await conn.send("DOM.resolveNode", { backendNodeId }, sessionId) as { object?: { objectId?: string } };
		const objectId = resolved.object?.objectId;
		if (!objectId) return undefined;
		const result = await conn.send("Runtime.callFunctionOn", { objectId, functionDeclaration: FORM_METHOD_FN, returnByValue: true }, sessionId) as { result?: { value?: unknown } };
		await conn.send("Runtime.releaseObject", { objectId }, sessionId).catch(() => {});
		const value = result.result?.value;
		return typeof value === "string" ? value : value === null ? null : undefined;
	} catch {
		return undefined;
	}
}

async function collectElements(
	conn: CdpConnection,
	sessionId: string,
	tree: AxTree,
	pageUrl: string,
	refs: Map<number, number>,
	byRef: Map<number, PageElement>,
	domIndex: Map<number, DescribedNode> | null = null,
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
		// The page's own DOM read already holds every element's attributes; only
		// an item missing from it (a frame the read didn't reach) costs a round trip.
		const described = domIndex?.get(backendNodeId) ?? await describeNode(conn, sessionId, backendNodeId);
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

/** Sessions where Network.enable was already sent, per connection. */
const networkEnabled = new WeakMap<CdpConnection, Set<string>>();

async function enableNetwork(conn: CdpConnection, sessionId: string): Promise<void> {
	let sessions = networkEnabled.get(conn);
	if (!sessions) {
		sessions = new Set<string>();
		networkEnabled.set(conn, sessions);
	}
	if (sessions.has(sessionId)) return;
	try {
		await conn.send("Network.enable", {}, sessionId);
		sessions.add(sessionId);
	} catch {
		/* no network view: settle on the DOM alone */
	}
}

/** Sessions where Accessibility.enable was already sent (one per connection). */
const accessibilityEnabled = new WeakMap<CdpConnection, Set<string>>();

async function enableAccessibility(conn: CdpConnection, sessionId: string): Promise<void> {
	let sessions = accessibilityEnabled.get(conn);
	if (!sessions) {
		sessions = new Set<string>();
		accessibilityEnabled.set(conn, sessions);
	}
	if (sessions.has(sessionId)) return;
	try {
		await conn.send("Accessibility.enable", {}, sessionId);
		sessions.add(sessionId);
	} catch {
		/* the full tree read still works without it */
	}
}

/** The in-page quiet check: resolve after QUIET_MS with no DOM mutation, once
 *  the readable text and links stop growing, or at `capMs`. */
function quietExpression(capMs: number): string {
	return `(() => new Promise((resolve) => {
		let finished = false;
		let observer = null;
		let quietTimer = null;
		let capTimer = null;
		let sizeTimer = null;
		const finish = () => {
			if (finished) return;
			finished = true;
			if (quietTimer) clearTimeout(quietTimer);
			if (capTimer) clearTimeout(capTimer);
			if (sizeTimer) clearInterval(sizeTimer);
			if (observer) observer.disconnect();
			resolve(true);
		};
		const doc = document.documentElement;
		if (!doc) { finish(); return; }
		const arm = () => {
			if (quietTimer) clearTimeout(quietTimer);
			quietTimer = setTimeout(finish, ${QUIET_MS});
		};
		try {
			observer = new MutationObserver(arm);
			observer.observe(doc, {
				subtree: true,
				childList: true,
				characterData: true,
				attributes: true,
				attributeFilter: ["class", "hidden", "aria-hidden", "aria-expanded", "aria-busy"],
			});
		} catch (error) {
			finish();
			return;
		}
		const quietCap = ${Math.max(0, Math.round(capMs))};
		capTimer = setTimeout(finish, quietCap);
		const size = () => (document.body ? document.body.innerText.length : 0) + ":" + document.links.length;
		let last = size();
		let since = Date.now();
		sizeTimer = setInterval(() => {
			const now = size();
			if (now !== last) { last = now; since = Date.now(); return; }
			if (Date.now() - since >= ${READABLE_STABLE_MS} && parseInt(now, 10) >= ${READABLE_MIN_CHARS}) finish();
		}, 250);
		arm();
	}))()`;
}

/** Resolve when the DOM has stopped changing (or the cap wins); false when the context is gone. */
async function domQuiet(conn: CdpConnection, sessionId: string, capMs: number): Promise<boolean> {
	const cap = Math.max(1, Math.round(capMs));
	let timer: ReturnType<typeof setTimeout> | null = null;
	const evaluate = conn
		.send("Runtime.evaluate", { expression: quietExpression(cap), awaitPromise: true, returnByValue: true }, sessionId)
		.then((result) => asRecord(result.result)?.value === true)
		.catch(() => false);
	const timeout = new Promise<boolean>((resolve) => {
		timer = setTimeout(() => resolve(false), cap + QUIET_RACE_CUSHION_MS);
	});
	try {
		return await Promise.race([evaluate, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Run `act`, then wait until the page has stopped changing. The main frame
 * counts as loaded once its content is in (Page.domContentEventFired, not the
 * load event with every ad and tracker); the action is settled when no
 * XHR/Fetch/Document request it started can still be bringing content
 * (OTHER_SITE_REQUEST_MS) and the page is quiet or readable
 * (quietExpression). A quiet page settles in ~QUIET_MS, an action that starts
 * nothing waits no longer than ACTION_SETTLE_CAP_MS, and a navigation no
 * longer than NAVIGATION_TIMEOUT_MS. When the browser does not answer the
 * action's command in time (CdpTimeoutError), the new page gets
 * LATE_NAVIGATION_WAIT_MS more to arrive and load; if no new page arrives,
 * the timeout is thrown. Resolves true when the main frame
 * navigated. Events are observed on the session the action started on;
 * `targetId` names the main frame (a page target's main frame id is its id).
 */
async function waitForNavigation(
	conn: CdpConnection,
	sessionId: string,
	act: () => Promise<unknown>,
	targetId: string,
): Promise<boolean> {
	await enableNetwork(conn, sessionId);

	const start = Date.now();
	let deadline = start + ACTION_SETTLE_CAP_MS;
	let actStarted = false;
	let navigationStarted = false;
	let navigated = false;
	let contentIn = false;
	/** The page landed on keeps loading forever (a Google editor). */
	let neverQuiet = false;
	/** XHR/Fetch/Document requests that arrived after act started. */
	const pending = new Map<string, { at: number; site: string }>();
	/** The site landed on; until the page arrives every request counts as its own. */
	let ownSite = "";
	const waitingOnRequest = (): boolean => {
		const now = Date.now();
		for (const request of pending.values()) {
			const other = ownSite !== "" && request.site !== ownSite;
			if (!other || now - request.at < OTHER_SITE_REQUEST_MS) return true;
		}
		return false;
	};

	const beginNavigation = (): void => {
		navigationStarted = true;
		deadline = Math.max(deadline, start + NAVIGATION_TIMEOUT_MS);
	};
	const requestEnded = (params: CdpResult): void => {
		if (typeof params.requestId === "string") pending.delete(params.requestId);
	};

	const unsubscribers: Array<() => void> = [
		conn.on("Page.frameRequestedNavigation", (params) => {
			if (params.frameId === targetId) beginNavigation();
		}, sessionId),
		conn.on("Page.frameStartedLoading", (params) => {
			if (params.frameId !== targetId) return;
			contentIn = false;
			beginNavigation();
		}, sessionId),
		conn.on("Page.frameNavigated", (params) => {
			const frame = asRecord(params.frame);
			if (frame && typeof frame.parentId === "string") return;
			contentIn = false;
			navigated = true;
			beginNavigation();
			ownSite = siteOf(frame?.url);
			neverQuiet = typeof frame?.url === "string" && isNeverQuietPage(frame.url);
		}, sessionId),
		conn.on("Page.domContentEventFired", () => {
			contentIn = true;
			if (neverQuiet) deadline = Math.min(deadline, Date.now() + NEVER_QUIET_SETTLE_MS);
		}, sessionId),
		conn.on("Network.requestWillBeSent", (params) => {
			if (!actStarted) return;
			const type = typeof params.type === "string" ? params.type : "";
			if (type !== "XHR" && type !== "Fetch" && type !== "Document") return;
			if (typeof params.requestId === "string") {
				pending.set(params.requestId, { at: Date.now(), site: siteOf(asRecord(params.request)?.url) });
			}
		}, sessionId),
		conn.on("Network.loadingFinished", requestEnded, sessionId),
		conn.on("Network.loadingFailed", requestEnded, sessionId),
	];

	try {
		actStarted = true;
		let late: CdpTimeoutError | null = null;
		try {
			await act();
		} catch (error) {
			if (!(error instanceof CdpTimeoutError)) throw error;
			late = error;
			deadline = Date.now() + LATE_NAVIGATION_WAIT_MS;
		}
		// After a late answer only the new page's content counts as loaded.
		const loaded = (): boolean => (late ? navigated && contentIn : !navigationStarted || contentIn);
		for (;;) {
			const now = Date.now();
			if (now >= deadline) {
				if (late && !navigated) throw late;
				return navigated;
			}
			if (loaded() && !waitingOnRequest()) {
				const quiet = await domQuiet(conn, sessionId, deadline - now);
				// A navigation or request during the check makes it stale: go again.
				if (quiet && loaded() && !waitingOnRequest()) return navigated;
				continue;
			}
			const wait = Math.max(1, Math.min(SETTLE_POLL_MS, deadline - Date.now()));
			await new Promise<void>((resolve) => setTimeout(resolve, wait));
		}
	} finally {
		for (const unsubscribe of unsubscribers) unsubscribe();
	}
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
	throw new BrowseRefusal(`${reason}${googlePageNote(location.url)}`);
}

/** Which Google account page refused a step (path only, never the query): the
 *  run log then shows where a sign-in stopped. */
function googlePageNote(url: string): string {
	try {
		const parsed = new URL(url);
		return parsed.hostname.toLowerCase() === "accounts.google.com" ? ` (Google page ${parsed.pathname})` : "";
	} catch {
		return "";
	}
}

/**
 * After picking the account on Google's sign-in page, Google hops through
 * its own pages on the way back to the class site. Those hops are not the
 * agent going somewhere: wait for them to finish before judging where it
 * landed. A page that stays (a password or verification step) is then
 * judged, and refused, as before.
 */
async function waitForSignInRedirects(waitMs: number): Promise<void> {
	const tab = await agentTabSession();
	if (!tab) return;
	const deadline = Date.now() + waitMs;
	while (Date.now() < deadline) {
		const { url } = await readLocation(tab.conn, tab.sessionId);
		let onGoogle = false;
		try {
			onGoogle = new URL(url).hostname.toLowerCase() === "accounts.google.com";
		} catch {
			return;
		}
		if (!onGoogle || !agentNavigationReason(url)) return;
		await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS * 4));
	}
}

/** Before a page is read: an off-limits address is left and refused, never read. */
async function refuseOffLimits(url: string): Promise<void> {
	if (!url || /^about:blank$/i.test(url)) return;
	if (agentNavigationReason(url)) await enforceOffLimits();
	// enforceOffLimits re-reads the address; if the page moved on again, refuse anyway.
	const reason = agentNavigationReason(url);
	if (reason) throw new BrowseRefusal(reason);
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
		window.${ALLOWANCE_FLAG} = false;
		document.addEventListener("submit", (event) => {
			if (!window.${BLOCKER_FLAG}) return;
			if (window.${ALLOWANCE_FLAG}) {
				window.${ALLOWANCE_FLAG} = false;
				return;
			}
			event.preventDefault();
			event.stopImmediatePropagation();
		}, true);
		const proto = HTMLFormElement.prototype;
		const originalSubmit = proto.submit;
		const originalRequestSubmit = proto.requestSubmit;
		proto.submit = function (...args) {
			if (!window.${BLOCKER_FLAG}) return originalSubmit.apply(this, args);
			if (window.${ALLOWANCE_FLAG}) {
				window.${ALLOWANCE_FLAG} = false;
				return originalSubmit.apply(this, args);
			}
			return undefined;
		};
		proto.requestSubmit = function (...args) {
			if (!window.${BLOCKER_FLAG}) return originalRequestSubmit.apply(this, args);
			// The submit event listener consumes the one-shot allowance.
			if (window.${ALLOWANCE_FLAG}) return originalRequestSubmit.apply(this, args);
			return undefined;
		};
	} catch (error) {}
})();`;

// ─── Figure capture boxes (stage 4) ─────────────────────────────────────────

interface CaptureBox {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** The bounding box of a flat [x,y,…] quad, or null when malformed. */
function boxFromQuad(quad: unknown): CaptureBox | null {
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
	if (![minX, minY, maxX, maxY].every(Number.isFinite)) return null;
	const width = maxX - minX;
	const height = maxY - minY;
	if (width <= 0 || height <= 0) return null;
	return { x: minX, y: minY, width, height };
}

function boxFromQuads(result: CdpResult | null): CaptureBox | null {
	const quads = result && Array.isArray(result.quads) ? result.quads : [];
	return boxFromQuad(quads[0]);
}

function boxFromBoxModel(result: CdpResult | null): CaptureBox | null {
	const model = asRecord(result?.model);
	if (!model) return null;
	// Prefer the border box, then content, then padding.
	for (const key of ["border", "content", "padding"]) {
		const box = boxFromQuad(model[key]);
		if (box) return box;
	}
	return null;
}

/** Move a staged download into the save folder (copy across volumes). */
function moveFile(from: string, to: string): void {
	try {
		fs.renameSync(from, to);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "EXDEV" && code !== "EPERM" && code !== "EACCES") throw error;
		fs.copyFileSync(from, to);
		fs.rmSync(from, { force: true });
	}
}

// ─── The engine ─────────────────────────────────────────────────────────────

/** Test seams for the save flow's timers (production uses the constants). */
export interface AgentBrowserOptions {
	fetchTimeoutMs?: number;
	downloadStartTimeoutMs?: number;
	downloadCompleteTimeoutMs?: number;
	maxDownloadBytes?: number;
	/** How long a hidden page's load is awaited (folder saves, item pages). */
	pageLoadTimeoutMs?: number;
	/** How long Google's own hops may take after an account is picked. */
	signInRedirectMs?: number;
	now?: () => Date;
}

// ─── One run at a time ──────────────────────────────────────────────────────
// A tutor can start two grabs at once (seen live 2026-11-29: Nelson and
// Schoology together). They must not share the browser: each run waits its
// turn here. The queue lives on globalThis — Next compiles routes as
// separate module instances, and every one must see the same queue.

const RUN_QUEUE_KEY = Symbol.for("cramsesh.browseRunQueue");
function runQueue(): { tail: Promise<void> } {
	const global = globalThis as typeof globalThis & { [RUN_QUEUE_KEY]?: { tail: Promise<void> } };
	return global[RUN_QUEUE_KEY] ??= { tail: Promise.resolve() };
}

/** Test seam: forget any run that a test left holding the browser. */
export function resetBrowserRunQueueForTests(): void {
	runQueue().tail = Promise.resolve();
}

/** Wait for the browser to be free; resolves with this run's release. */
export async function claimBrowserRun(signal: AbortSignal): Promise<() => void> {
	const queue = runQueue();
	const previous = queue.tail;
	let release!: () => void;
	const mine = new Promise<void>((resolve) => { release = resolve; });
	queue.tail = previous.then(() => mine);
	let released = false;
	const releaseOnce = () => { if (!released) { released = true; release(); } };
	if (signal.aborted) { void previous.then(releaseOnce); throw new BrowseStopped("The run was stopped."); }
	await new Promise<void>((resolve, reject) => {
		const onAbort = () => { void previous.then(releaseOnce); reject(new BrowseStopped("The run was stopped.")); };
		signal.addEventListener("abort", onAbort, { once: true });
		void previous.then(() => { signal.removeEventListener("abort", onAbort); resolve(); });
	});
	return releaseOnce;
}

export function agentBrowser(signal: AbortSignal, options: AgentBrowserOptions = {}): AgentBrowser {
	const fetchTimeoutMs = options.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;
	const pageLoadTimeoutMs = options.pageLoadTimeoutMs ?? PAGE_LINKS_LOAD_MS;
	const signInRedirectMs = options.signInRedirectMs ?? SIGN_IN_REDIRECT_MS;
	const downloadStartTimeoutMs = options.downloadStartTimeoutMs ?? DOWNLOAD_START_TIMEOUT_MS;
	const downloadCompleteTimeoutMs = options.downloadCompleteTimeoutMs ?? DOWNLOAD_COMPLETE_TIMEOUT_MS;
	const maxDownloadBytes = options.maxDownloadBytes ?? MAX_DOWNLOAD_BYTES;
	const now = options.now ?? (() => new Date());
	/** ref → backendNodeId, valid until the next snapshot. */
	const refs = new Map<number, number>();
	const byRef = new Map<number, PageElement>();
	/** Items inside the latest snapshot's folders (no element on the page) → their folder's name. */
	const insideRefs = new Map<number, string>();
	/** Folder pages read for the view this run, by address: a revisit costs nothing. */
	const folderReads = new Map<string, Promise<SavePage | null>>();
	/** Pages read this run for saves, by address: the view and every save share one read. */
	const pageReads = new Map<string, Promise<SavePage>>();
	let peeksRunning = 0;
	const peekQueue: Array<() => void> = [];
	/** The page the latest snapshot read (for rules that depend on the page). */
	let snapshotUrl = "";
	/** sessionId → identifier of the installed blocker script. */
	const blockerScripts = new Map<string, string>();
	/** Stops watching the wheel for the submit blocker (set while a run is active). */
	let stopBlockWatch: (() => void) | null = null;
	/** Where this run saves (null = saving refused), set by begin. */
	let saveTarget: SaveTarget | null = null;
	/** The run's private download staging folder, created on first save. */
	let stagingDir: string | null = null;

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

	/** Arm or clear the one-shot submit allowance (a checked GET form, or an approved sign-in click). */
	async function setSubmitAllowance(conn: CdpConnection, sessionId: string, allowed: boolean): Promise<void> {
		await conn.send("Runtime.evaluate", { expression: `window.${ALLOWANCE_FLAG} = ${allowed};` }, sessionId).catch(() => {});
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

	/**
	 * Install (or disarm) the submit blocker on every attached tab. Disarming
	 * removes the new-document script too: the learner may navigate to a sign-in
	 * page while driving, and its form submit must not be blocked.
	 */
	async function setBlockers(enabled: boolean): Promise<void> {
		const conn = agentConnection();
		if (!conn) {
			if (!enabled) blockerScripts.clear();
			return;
		}
		await Promise.all(agentAttachedSessions().map(async ({ sessionId }) => {
			if (enabled) {
				await ensureBlocker(conn, sessionId).catch(() => {});
				return;
			}
			const identifier = blockerScripts.get(sessionId);
			if (identifier) {
				await conn.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }, sessionId).catch(() => {});
				blockerScripts.delete(sessionId);
			}
			await conn.send("Runtime.evaluate", { expression: `window.${BLOCKER_FLAG} = false;` }, sessionId).catch(() => {});
		}));
		// Tabs closed since the script was installed can no longer be reached.
		if (!enabled) blockerScripts.clear();
	}

	/** The blocker is on only while the agent holds the wheel; the learner never has one. */
	function watchControllerForBlockers(): void {
		stopBlockWatch?.();
		let owner = agentController() === "owner";
		stopBlockWatch = subscribeBrowserState(() => {
			const nowOwner = agentController() === "owner";
			if (nowOwner === owner) return;
			owner = nowOwner;
			void setBlockers(!nowOwner);
		});
	}

	async function snapshot(): Promise<PageSnapshot> {
		await waitForWheel();
		const tab = await requireSession();
		await ensureBlocker(tab.conn, tab.sessionId);
		const location = await readLocation(tab.conn, tab.sessionId);
		await refuseOffLimits(location.url);

		await enableAccessibility(tab.conn, tab.sessionId);
		const result = await tab.conn.send("Accessibility.getFullAXTree", {}, tab.sessionId);
		// A page can send itself somewhere at any moment (a delayed redirect after
		// the action settled — review finding): the address is checked again after
		// reading, and an off-limits page is never handed to the agent. One DOM
		// read gives both the element attributes and the document's own address,
		// so the check costs no extra round trip.
		const domRead = readDomIndex(tab.conn, tab.sessionId);
		const tree = buildTree(readAxNodes(result));

		// A Google sign-in page is read-only: the agent gets its clickable items
		// (accounts, Continue) but never its text or picture (owner, 2026-12-08).
		const signInPage = isGoogleSignInPage(location.url);
		const rawText = signInPage ? "" : collectText(tree);
		const truncated = !signInPage && rawText.length > TEXT_CAP;
		const text = signInPage ? SIGN_IN_PAGE_TEXT : truncated ? rawText.slice(0, TEXT_CAP) : rawText;

		refs.clear();
		byRef.clear();
		insideRefs.clear();
		snapshotUrl = location.url;
		const elementsRead = domRead
			.then((dom) => collectElements(tab.conn, tab.sessionId, tree, location.url, refs, byRef, dom?.index ?? null))
			.catch(() => [] as PageElement[]);
		const dom = await domRead;
		const afterReadUrl = dom?.url || (await readLocation(tab.conn, tab.sessionId).catch(() => location)).url;
		await refuseOffLimits(afterReadUrl);
		const elements = await elementsRead;

		const title = location.title.trim() || tree.roots[0]?.name.trim() || "";
		const page: PageSnapshot = { title, url: location.url, text, truncated, elements };
		// A page with plenty of readable text is read from that text. A picture
		// only earns its capture (and a model pass) when the text is sparse or
		// short — an image-based reader — not on every text-rich page.
		const wantsPicture = !signInPage && (text.length < SPARSE_TEXT || (text.length < PICTURE_TEXT_LIMIT && (await isPictureBased(tab.conn, tab.sessionId, tree))));
		if (wantsPicture) {
			const shot = await tab.conn.send("Page.captureScreenshot", { format: "jpeg", quality: 60, optimizeForSpeed: true }, tab.sessionId).catch(() => null);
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
		// An item inside a folder isn't on the page: going there is opening its address.
		const inside = insideRefs.has(ref) ? byRef.get(ref)?.href : undefined;
		if (inside) return open(inside);
		await waitForWheel();
		const backendNodeId = refs.get(ref);
		const element = byRef.get(ref);
		if (backendNodeId === undefined || !element) {
			throw new BrowseRefusal("That number isn't on the latest snapshot; take a new snapshot.");
		}
		const signInPage = isGoogleSignInPage(snapshotUrl);
		const verdict = classifyClick(element, snapshotUrl);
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
		try {
			// Google's account rows and Continue may submit a form; allow exactly
			// this click through the blocker, then close it again.
			if (signInPage) await setSubmitAllowance(tab.conn, tab.sessionId, true);
			await waitForNavigation(tab.conn, tab.sessionId, async () => {
				await tab.conn.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0, clickCount: 0 }, tab.sessionId);
				await tab.conn.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }, tab.sessionId);
				await tab.conn.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 }, tab.sessionId);
			}, tab.targetId);
		} finally {
			if (signInPage) await setSubmitAllowance(tab.conn, tab.sessionId, false);
		}

		await afterClick(signInPage);
		const location = await activeLocation();
		const after = await browserDriver().status();
		const openedTab = after.tabs.some((openTab) => !knownTabs.has(openTab.id));
		const label = element.name.trim() || element.role;
		const outcome = `Clicked "${label}" — now on ${named(location.title)} — ${location.url}${openedTab ? " (opened a new tab)" : ""}`;
		return signInPage ? outcome : pickOnlyAccount(outcome, location.url);
	}

	/**
	 * Google's account chooser offering exactly one account is answered
	 * without a model step: that account is clicked (the same click, with the
	 * same checks, the agent would make). With several accounts the agent picks.
	 */
	async function pickOnlyAccount(outcome: string, url: string): Promise<string> {
		if (!ACCOUNT_CHOOSER.test(url)) return outcome;
		const snap = await snapshot();
		const accounts = new Map<string, number>();
		for (const element of snap.elements) {
			const email = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.exec(element.name)?.[0]?.toLowerCase();
			if (email && !accounts.has(email)) accounts.set(email, element.ref);
		}
		if (accounts.size !== 1) return outcome;
		const [email, ref] = [...accounts][0]!;
		return `${outcome}\nSigned in with the only account offered (${email}). ${await click(ref)}`;
	}

	/** Every click ends here: on Google's sign-in page Google's own hops finish
	 *  first, then where the tab landed is judged. */
	async function afterClick(signInPage: boolean): Promise<void> {
		if (signInPage) await waitForSignInRedirects(signInRedirectMs);
		await enforceOffLimits();
	}

	async function clickAt(fractionX: number, fractionY: number): Promise<string> {
		await waitForWheel();
		if (
			typeof fractionX !== "number" || typeof fractionY !== "number" ||
			!Number.isFinite(fractionX) || !Number.isFinite(fractionY) ||
			fractionX < 0 || fractionX > 1 || fractionY < 0 || fractionY > 1
		) {
			throw new BrowseRefusal("The spot must be given as fractions from 0 to 1.");
		}
		const tab = await requireSession();
		await ensureBlocker(tab.conn, tab.sessionId);
		const viewport = await readViewport(tab.conn, tab.sessionId);
		const x = Math.min(Math.round(fractionX * viewport.width), Math.max(0, viewport.width - 1));
		const y = Math.min(Math.round(fractionY * viewport.height), Math.max(0, viewport.height - 1));
		const hit = asRecord(
			await tab.conn
				.send("DOM.getNodeForLocation", { x, y, includeUserAgentShadowDOM: true, ignorePointerEventsNone: false }, tab.sessionId)
				.catch(() => null),
		);
		const backendNodeId = typeof hit?.backendNodeId === "number" ? hit.backendNodeId : null;
		if (backendNodeId === null) throw new BrowseRefusal("That spot isn't on the page; take a new snapshot.");

		const location = await readLocation(tab.conn, tab.sessionId);
		const signInPage = isGoogleSignInPage(location.url);
		const chain = await describeChain(tab.conn, tab.sessionId, backendNodeId);
		if (chain.length === 0) throw new BrowseRefusal("That spot can't be checked right now; take a new snapshot.");
		const inForm = chain.some((node) => node.tag === "form");
		const interactive = interactiveAncestor(chain);
		if (interactive) {
			const target = clickTargetFrom(interactive.node, interactive.ax, location.url, inForm);
			const verdict = classifyClick(target, location.url);
			if (!verdict.allow) throw new BrowseRefusal(verdict.reason);
			if (target.download) return DOWNLOAD_OUTCOME;
		} else if (inForm || signInPage) {
			throw new BrowseRefusal(signInPage ? "That spot isn't the account or Continue." : "That spot is inside a form.");
		}
		try {
			if (signInPage) await setSubmitAllowance(tab.conn, tab.sessionId, true);
			await waitForNavigation(tab.conn, tab.sessionId, async () => {
				await tab.conn.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0, clickCount: 0 }, tab.sessionId);
				await tab.conn.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }, tab.sessionId);
				await tab.conn.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 }, tab.sessionId);
			}, tab.targetId);
		} finally {
			if (signInPage) await setSubmitAllowance(tab.conn, tab.sessionId, false);
		}
		await afterClick(signInPage);
		const now = await activeLocation();
		return `Clicked at ${fractionX.toFixed(2)}, ${fractionY.toFixed(2)} on ${named(now.title)} — ${now.url}`;
	}

	async function typeIn(ref: number, text: string): Promise<string> {
		await waitForWheel();
		const element = byRef.get(ref);
		const backendNodeId = refs.get(ref);
		if (element === undefined || backendNodeId === undefined) {
			throw new BrowseRefusal("That number isn't on the latest snapshot; take a new snapshot.");
		}
		const value = typeof text === "string" ? text.trim() : "";
		if (typeof text !== "string" || /[\r\n]/.test(text) || value.length < 1 || value.length > 60) {
			throw new BrowseRefusal("Type between 1 and 60 characters, with no line breaks.");
		}
		const tab = await requireSession();
		await ensureBlocker(tab.conn, tab.sessionId);
		const location = await readLocation(tab.conn, tab.sessionId);
		if (isGoogleSignInPage(location.url)) throw new BrowseRefusal("This is a Google sign-in page; pick the account instead of typing.");
		const chain = await describeChain(tab.conn, tab.sessionId, backendNodeId);
		const problem = typeableBoxProblem(element, chain);
		if (problem) throw new BrowseRefusal(problem);

		// Answers are posted; searches are GET. A POST box is refused outright,
		// and a GET form's one navigation is checked before Enter is pressed.
		// The method is read from the box's own form, at any depth; a box whose
		// form can't be read is refused.
		let allowSubmit = false;
		const method = await formMethodOf(tab.conn, tab.sessionId, backendNodeId);
		if (method === undefined) throw new BrowseRefusal("That box's form couldn't be checked, so typing there isn't allowed.");
		if (method !== null) {
			if (method !== "get") {
				throw new BrowseRefusal("That box is inside a form that posts answers; typing there isn't allowed.");
			}
			// The exact address the form would send: EVERY field (hidden ones
			// too — review finding: a hidden action=submit changes the meaning)
			// plus the button Enter presses, with the typed value in place.
			// Assembled by the browser itself; anything unreadable is refused.
			const target = await getSubmissionUrl(tab.conn, tab.sessionId, backendNodeId, value);
			if (!target) throw new BrowseRefusal("That box's form couldn't be checked, so typing there isn't allowed.");
			const reason = agentNavigationReason(target);
			if (reason) throw new BrowseRefusal(reason);
			allowSubmit = true;
		}

		if (allowSubmit) {
			await tab.conn.send("Runtime.evaluate", { expression: `window.${ALLOWANCE_FLAG} = true;` }, tab.sessionId).catch(() => {});
		}
		await tab.conn.send("DOM.focus", { backendNodeId }, tab.sessionId);
		await tab.conn.send("Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: 2, key: "a", code: "KeyA", windowsVirtualKeyCode: 65 }, tab.sessionId);
		await tab.conn.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers: 2, key: "a", code: "KeyA", windowsVirtualKeyCode: 65 }, tab.sessionId);
		await tab.conn.send("Input.insertText", { text: value }, tab.sessionId);
		await waitForNavigation(tab.conn, tab.sessionId, async () => {
			await tab.conn.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }, tab.sessionId);
			await tab.conn.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, tab.sessionId);
		}, tab.targetId);
		// If no navigation happened, the one-shot allowance must not linger.
		if (allowSubmit) {
			await tab.conn.send("Runtime.evaluate", { expression: `window.${ALLOWANCE_FLAG} = false;` }, tab.sessionId).catch(() => {});
		}
		await enforceOffLimits();
		const now = await activeLocation();
		return `Typed "${value}" and pressed Enter on ${named(now.title)} — ${now.url}`;
	}

	async function open(url: string): Promise<string> {
		await waitForWheel();
		const reason = agentNavigationReason(url);
		if (reason) throw new BrowseRefusal(reason);
		const tab = await requireSession();
		await ensureBlocker(tab.conn, tab.sessionId);
		await waitForNavigation(tab.conn, tab.sessionId, () => tab.conn.send("Page.navigate", { url }, tab.sessionId), tab.targetId);
		await enforceOffLimits();
		const location = await activeLocation();
		return pickOnlyAccount(`Opened ${named(location.title)} — ${location.url}`, location.url);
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
		await waitForNavigation(tab.conn, tab.sessionId, () => tab.conn.send("Page.navigateToHistoryEntry", { entryId: previous.id }, tab.sessionId), tab.targetId);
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

	let releaseRun: (() => void) | null = null;

	async function begin(chatId: string, goal: string, save: SaveTarget | null): Promise<void> {
		// Wait for any other run to finish before taking the wheel.
		if (!releaseRun) releaseRun = await claimBrowserRun(signal);
		try {
			saveTarget = save;
			stagingDir = null;
			folderReads.clear();
			pageReads.clear();
			await browserDriver().open();
			browserDriver().setController("agent");
			setAgentState({ chatId, goal, activity: "Starting", waitingFor: null });
			const conn = agentConnection();
			if (conn) await conn.send("Browser.setDownloadBehavior", { behavior: "deny" }).catch(() => {});
			await setBlockers(true);
			watchControllerForBlockers();
		} catch (error) {
			// A run that never started must not keep the next one waiting.
			await end().catch(() => {});
			throw error;
		}
	}

	async function end(): Promise<void> {
		stopBlockWatch?.();
		stopBlockWatch = null;
		const conn = agentConnection();
		try {
			if (conn) await conn.send("Browser.setDownloadBehavior", { behavior: "default" }).catch(() => {});
			await setBlockers(false);
		} finally {
			// Whatever cleanup threw, the wheel always goes back to the owner
			// and this run's staging folder is gone.
			const staging = stagingDir;
			stagingDir = null;
			saveTarget = null;
			if (staging) {
				try {
					fs.rmSync(staging, { recursive: true, force: true });
				} catch (error) {
					console.warn(`[browse] could not remove the download staging folder ${staging}:`, error);
				}
			}
			setAgentState(null);
			browserDriver().setController("owner");
			const release = releaseRun;
			releaseRun = null;
			release?.();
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
		// The learner is being asked to do something in the browser (sign in,
		// a captcha, a passkey): show the real window so what to do is on
		// screen, not only in a hidden tab behind the live view.
		await browserDriver().showWindow().catch(() => {});
		await waitForWheel();
		// Handed back: park the window again; the live view is where the run runs.
		await browserDriver().hideWindow().catch(() => {});
		const resumed = agentState();
		if (resumed) setAgentState({ ...resumed, waitingFor: null });
	}

	// ─── Saving (stage 4) ────────────────────────────────────────────────────

	type DownloadOutcome =
		| { kind: "file"; path: string; suggestedFilename: string }
		| { kind: "refused"; reason: string };

	/**
	 * Allow downloads into `staging` and open `url` in a background tab, then
	 * wait for Chrome's download events. The caller sets/restores the download
	 * behaviour; this only runs the one target and its events.
	 */
	function downloadViaChrome(conn: CdpConnection, url: string, staging: string): Promise<DownloadOutcome> {
		let targetId = "";
		return new Promise<DownloadOutcome>((resolve) => {
			let guid = "";
			let suggestedFilename = "";
			let settled = false;
			let startTimer: ReturnType<typeof setTimeout> | null = null;
			let completeTimer: ReturnType<typeof setTimeout> | null = null;
			const unsubs: Array<() => void> = [];

			const cleanup = (): void => {
				if (startTimer) clearTimeout(startTimer);
				if (completeTimer) clearTimeout(completeTimer);
				startTimer = null;
				completeTimer = null;
				for (const unsubscribe of unsubs) unsubscribe();
			};
			const finish = (outcome: DownloadOutcome): void => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(outcome);
			};

			unsubs.push(
				conn.on("Browser.downloadWillBegin", (params) => {
					const eventGuid = typeof params.guid === "string" ? params.guid : "";
					if (!eventGuid) return;
					guid = eventGuid;
					suggestedFilename = typeof params.suggestedFilename === "string" ? params.suggestedFilename : "";
					if (startTimer) {
						clearTimeout(startTimer);
						startTimer = null;
					}
					if (!completeTimer) {
						completeTimer = setTimeout(() => {
							finish({ kind: "refused", reason: "The file took too long to download." });
						}, downloadCompleteTimeoutMs);
						completeTimer.unref?.();
					}
				}),
			);
			unsubs.push(
				conn.on("Browser.downloadProgress", (params) => {
					const eventGuid = typeof params.guid === "string" ? params.guid : "";
					if (guid && eventGuid && eventGuid !== guid) return;
					const state = typeof params.state === "string" ? params.state : "";
					if (state === "canceled") {
						finish({ kind: "refused", reason: "The file couldn't be downloaded." });
						return;
					}
					if (state !== "completed") return;
					const explicit = typeof params.filePath === "string" ? params.filePath : "";
					const file = explicit || (guid ? path.join(staging, guid) : "");
					if (!file) {
						finish({ kind: "refused", reason: "The download didn't finish." });
						return;
					}
					finish({ kind: "file", path: file, suggestedFilename });
				}),
			);
			// A redirect into mail/account/password pages is refused, like every
			// other navigation. about:blank and other non-web initial states are
			// not a navigation; ignore them.
			unsubs.push(
				conn.on("Target.targetInfoChanged", (params) => {
					const info = asRecord(params.targetInfo);
					const id = typeof info?.targetId === "string" ? info.targetId : "";
					if (!targetId || id !== targetId) return;
					const state = typeof info?.url === "string" ? info.url : "";
					if (!/^https?:/i.test(state)) return;
					const reason = agentNavigationReason(state);
					if (reason) finish({ kind: "refused", reason });
					else if (isGoogleSignInPage(state)) finish({ kind: "refused", reason: "The file needs a sign-in." });
				}),
			);

			startTimer = setTimeout(() => {
				finish({ kind: "refused", reason: "No download started — the file may need the learner to sign in." });
			}, downloadStartTimeoutMs);
			startTimer.unref?.();

			conn
				.send("Target.createTarget", { url, background: true })
				.then((result) => {
					targetId = typeof result.targetId === "string" ? result.targetId : "";
					// A timeout/refusal may already have settled before the target
					// id arrived; close it now so nothing is left open.
					if (settled && targetId) void conn.send("Target.closeTarget", { targetId }).catch(() => {});
				})
				.catch(() => finish({ kind: "refused", reason: "Couldn't open the file link." }));
		}).then(async (outcome) => {
			if (targetId) await conn.send("Target.closeTarget", { targetId }).catch(() => {});
			return outcome;
		});
	}

	type FetchSaveOutcome =
		| { kind: "saved"; name: string; path: string }
		| { kind: "fallback" }
		/** The link opened a web page (an item page that holds the file), with its HTML when it was read. */
		| { kind: "page"; url: string; html?: string }
		/** The site answered 429 (too many requests): try again after `waitMs`. */
		| { kind: "busy"; waitMs: number };

	/**
	 * Read the file at `url` at the network layer, so a linked PDF (which
	 * Chrome would show in its viewer) is still saved. A fresh background
	 * target navigates to the URL with Fetch intercepting Document responses:
	 * SSO redirects are followed (and checked), the final body is captured,
	 * validated and written, then the request is aborted so nothing renders.
	 * Resolves "fallback" when no Document response was seen (a download
	 * started directly) — the caller then uses Chrome's download manager.
	 */
	async function saveViaFetch(
		conn: CdpConnection,
		url: string,
		staging: string,
		target: SaveTarget,
		pageTitle: string,
	): Promise<FetchSaveOutcome> {
		let targetId = "";
		let sessionId = "";
		try {
			const created = await conn.send("Target.createTarget", { url: "about:blank", background: true });
			targetId = typeof created.targetId === "string" ? created.targetId : "";
			if (!targetId) return { kind: "fallback" };
			const attached = await conn.send("Target.attachToTarget", { targetId, flatten: true });
			sessionId = typeof attached.sessionId === "string" ? attached.sessionId : "";
			if (!sessionId) return { kind: "fallback" };
			await conn.send("Page.enable", {}, sessionId).catch(() => {});
			await conn.send(
				"Fetch.enable",
				{ patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Response" }] },
				sessionId,
			);

			const outcome = await new Promise<FetchSaveOutcome | { kind: "refused"; reason: string }>((resolve) => {
				let settled = false;
				let timer: ReturnType<typeof setTimeout> | null = null;
				let unsubscribe = (): void => {};
				const settle = (value: FetchSaveOutcome | { kind: "refused"; reason: string }): void => {
					if (settled) return;
					settled = true;
					if (timer) clearTimeout(timer);
					unsubscribe();
					resolve(value);
				};
				const abort = (requestId: string): Promise<unknown> =>
					conn.send("Fetch.failRequest", { requestId, errorReason: "Aborted" }, sessionId).catch(() => {});
				const responseHtml = (requestId: string): Promise<string | null> => pausedHtml(conn, sessionId, requestId);

				const handlePaused = async (params: CdpResult): Promise<void> => {
					if (settled) return;
					const requestId = typeof params.requestId === "string" ? params.requestId : "";
					if (!requestId) return;
					const request = asRecord(params.request);
					const requestUrl = typeof request?.url === "string" && request.url ? request.url : url;
					const navigationReason = agentNavigationReason(requestUrl);
					if (navigationReason) {
						await abort(requestId);
						settle({ kind: "refused", reason: navigationReason });
						return;
					}
					if (isGoogleSignInPage(requestUrl)) {
						await abort(requestId);
						settle({ kind: "refused", reason: "That link needs a sign-in." });
						return;
					}
					const headers = params.responseHeaders;
					const status = typeof params.responseStatusCode === "number" ? params.responseStatusCode : 0;
					if (status >= 300 && status < 400) {
						// SSO redirects are fine; an off-limits/attempt destination is not.
						const location = headerValue(headers, "location");
						if (location) {
							let next = location;
							try {
								next = new URL(location, requestUrl).href;
							} catch {
								/* keep the raw value: the rule below refuses it */
							}
							const reason = agentNavigationReason(next);
							if (reason) {
								await abort(requestId);
								settle({ kind: "refused", reason });
								return;
							}
						}
						await conn.send("Fetch.continueRequest", { requestId }, sessionId).catch(() => {});
						return;
					}
					if (status === 429) {
						await abort(requestId);
						const retryAfter = Number(headerValue(headers, "retry-after"));
						settle({ kind: "busy", waitMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : BUSY_WAIT_MS });
						return;
					}
					if (status < 200 || status >= 300) {
						await abort(requestId);
						settle({ kind: "refused", reason: status ? `The file link answered ${status}.` : "The file link answered with an error." });
						return;
					}

					const contentType = headerValue(headers, "content-type");
					const disposition = headerValue(headers, "content-disposition");
					const info = classifyResponseFile(requestUrl, contentType, disposition, pageTitle);
					if (info.kind === "html") {
						const html = await responseHtml(requestId);
						await abort(requestId);
						settle({ kind: "page", url: requestUrl, ...(html !== null ? { html } : {}) });
						return;
					}
					if (info.kind === "other") {
						await abort(requestId);
						settle({ kind: "refused", reason: "That link isn't a file that can be saved." });
						return;
					}
					const declared = Number(headerValue(headers, "content-length"));
					if (Number.isFinite(declared) && declared > maxDownloadBytes) {
						await abort(requestId);
						settle({ kind: "refused", reason: "That file is too large to save (over 50 MB)." });
						return;
					}

					let body: CdpResult;
					try {
						body = await conn.send("Fetch.getResponseBody", { requestId }, sessionId);
					} catch {
						// A download response has no readable body; let Chrome's
						// download manager handle it.
						await abort(requestId);
						settle({ kind: "fallback" });
						return;
					}
					const encoded = typeof body.body === "string" ? body.body : "";
					const bytes = body.base64Encoded === true ? Buffer.from(encoded, "base64") : Buffer.from(encoded, "utf-8");
					if (bytes.length > maxDownloadBytes) {
						await abort(requestId);
						settle({ kind: "refused", reason: "That file is too large to save (over 50 MB)." });
						return;
					}
					if (bytes.length === 0) {
						await abort(requestId);
						settle({ kind: "refused", reason: "The file was empty." });
						return;
					}
					if (looksLikeHtml(bytes)) {
						await abort(requestId);
						settle({ kind: "page", url: requestUrl, ...(bytes.length <= PAGE_HTML_CAP ? { html: bytes.toString("utf8") } : {}) });
						return;
					}

					const tempPath = path.join(staging, `fetch-${Date.now()}-${Math.random().toString(36).slice(2)}`);
					try {
						fs.writeFileSync(tempPath, bytes);
					} catch {
						await abort(requestId);
						settle({ kind: "refused", reason: "The file couldn't be saved to this computer." });
						return;
					}
					const verdict = validateDownloadedFile(tempPath, info.name, maxDownloadBytes);
					if (!verdict.ok) {
						fs.rmSync(tempPath, { force: true });
						await abort(requestId);
						settle({ kind: "refused", reason: verdict.reason });
						return;
					}
					const finalName = uniqueFilename(target.dir, info.name);
					const finalPath = path.join(target.dir, finalName);
					try {
						moveFile(tempPath, finalPath);
					} catch {
						fs.rmSync(tempPath, { force: true });
						await abort(requestId);
						settle({ kind: "refused", reason: "The file couldn't be saved to this computer." });
						return;
					}
					// The bytes are ours now; do not let the page render them.
					await abort(requestId);
					settle({ kind: "saved", name: finalName, path: finalPath });
				};

				unsubscribe = conn.on(
					"Fetch.requestPaused",
					(params) => {
						void handlePaused(params).catch((error) => settle({ kind: "refused", reason: error instanceof Error ? error.message : String(error) }));
					},
					sessionId,
				);
				timer = setTimeout(() => settle({ kind: "fallback" }), fetchTimeoutMs);
				timer.unref?.();
				conn.send("Page.navigate", { url }, sessionId).catch(() => {
					/* a direct download may abort the navigation; the fallback handles it */
				});
			});
			if (outcome.kind === "refused") throw new BrowseRefusal(outcome.reason);
			return outcome;
		} finally {
			if (sessionId) await conn.send("Fetch.disable", {}, sessionId).catch(() => {});
			if (targetId) await conn.send("Target.closeTarget", { targetId }).catch(() => {});
		}
	}

	function requireSaveTarget(): SaveTarget {
		if (!saveTarget) throw new BrowseRefusal("Saving isn't available for this request.");
		return saveTarget;
	}

	function ensureStagingDir(): string {
		if (!stagingDir) stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "cramsesh-save-"));
		return stagingDir;
	}

	/** Chrome's download manager is browser-wide: one fallback download at a time. */
	let downloadQueue: Promise<unknown> = Promise.resolve();
	function oneDownloadAtATime<T>(work: () => Promise<T>): Promise<T> {
		const run = downloadQueue.then(work, work);
		downloadQueue = run.catch(() => {});
		return run;
	}

	/** Where one save's time goes, filled in as it runs (the run log shows it per file). */
	interface SaveClock {
		started: number;
		pageMs: number;
		page: SaveTiming["page"];
		fetchMs: number;
		waitMs: number;
		fallbackMs: number;
	}

	/** A fresh clock, told how long the page that named the file took to read. */
	function saveClock(page?: Pick<SavePage, "readMs" | "readBy">): SaveClock {
		return { started: Date.now(), pageMs: page?.readMs ?? 0, page: page?.readBy ?? "none", fetchMs: 0, waitMs: 0, fallbackMs: 0 };
	}

	/** A clock for one of several files named by the same page: the page's read belongs to each. */
	function childClock(clock: SaveClock): SaveClock {
		return { started: Date.now(), pageMs: clock.pageMs, page: clock.page, fetchMs: 0, waitMs: 0, fallbackMs: 0 };
	}

	/** The saved items with the clock's timing on each. */
	function timedItems(items: SavedItem[], clock: SaveClock): SavedItem[] {
		const timing: SaveTiming = {
			ms: Date.now() - clock.started,
			pageMs: clock.pageMs,
			page: clock.page,
			fetchMs: clock.fetchMs,
			waitMs: clock.waitMs,
			fallbackMs: clock.fallbackMs,
		};
		return items.map((item) => ({ ...item, timing }));
	}

	/** The file link `ref` names on the latest snapshot (or in its folder view), with the page it sits on. */
	async function fileLinkAt(ref: number): Promise<{ href: string; name: string; pageTitle: string }> {
		const element = byRef.get(ref);
		const folder = insideRefs.get(ref);
		if (element === undefined || (refs.get(ref) === undefined && folder === undefined)) {
			throw new BrowseRefusal("That number isn't on the latest snapshot; take a new snapshot.");
		}
		const href = element.href;
		if (!href) throw new BrowseRefusal("That item isn't a file link.");
		if (folder !== undefined) return { href, name: element.name, pageTitle: folder };
		const tab = await requireSession();
		const sourceLocation = await readLocation(tab.conn, tab.sessionId);
		return { href, name: element.name, pageTitle: sourceLocation.title };
	}

	async function saveFile(ref: number): Promise<SavedItem[]> {
		await waitForWheel();
		const target = requireSaveTarget();
		const link = await fileLinkAt(ref);
		return saveLink(link.href, link.name, link.pageTitle, true, target);
	}

	/**
	 * Fetch a file to read it without keeping it: the same rules and checks
	 * as a save, but it lands in the run's staging folder (removed when the
	 * run ends), never in the save folder, so it is not part of the material.
	 */
	async function readFile(ref: number): Promise<SavedItem[]> {
		await waitForWheel();
		const link = await fileLinkAt(ref);
		const scratch: SaveTarget = { dir: fs.mkdtempSync(path.join(ensureStagingDir(), "read-")) };
		return saveLink(link.href, link.name, link.pageTitle, true, scratch);
	}

	/**
	 * Save the file at `href`. A link that opens an item page (a Schoology or
	 * Canvas file page) saves the files on that page when `followPage` is set;
	 * otherwise a page is refused. Several saves may run at once: each has its
	 * own staging folder, and Chrome downloads take turns.
	 */
	async function saveLink(href: string, nameHint: string, pageTitle: string, followPage: boolean, target: SaveTarget = requireSaveTarget(), clock: SaveClock = saveClock()): Promise<SavedItem[]> {
		if (isGoogleSignInPage(href)) throw new BrowseRefusal("That link opens a sign-in page, not a file.");
		const hrefReason = agentNavigationReason(href);
		if (hrefReason) throw new BrowseRefusal(hrefReason);
		const downloadUrl = fileDownloadUrl(href);
		const downloadReason = agentNavigationReason(downloadUrl);
		if (downloadReason) throw new BrowseRefusal(downloadReason);

		fs.mkdirSync(target.dir, { recursive: true });
		const staging = fs.mkdtempSync(path.join(ensureStagingDir(), "s-"));
		try {
			const tab = await requireSession();
			// First read the file at the network layer: a linked PDF opens in
			// Chrome's viewer, so the download manager never sees it. Schoology
			// answers 429 when several saves run at once (seen live 2026-12-14):
			// wait as it asks and try again.
			const fetch = async (): Promise<FetchSaveOutcome> => {
				const started = Date.now();
				const outcome = await saveViaFetch(tab.conn, downloadUrl, staging, target, pageTitle);
				clock.fetchMs += Date.now() - started;
				return outcome;
			};
			let fetched = await fetch();
			for (let attempt = 1; fetched.kind === "busy" && attempt < BUSY_ATTEMPTS; attempt++) {
				const waitMs = Math.min(fetched.kind === "busy" ? fetched.waitMs : 0, BUSY_WAIT_CAP_MS) * attempt;
				const waiting = Date.now();
				await new Promise((resolve) => setTimeout(resolve, waitMs));
				clock.waitMs += Date.now() - waiting;
				const stop = stoppedReason();
				if (stop) throw stop;
				fetched = await fetch();
			}
			if (fetched.kind === "busy") throw new BrowseRefusal("The site is busy (too many requests); try this file again in a moment.");
			if (fetched.kind === "saved") {
				return timedItems([{ kind: "file", name: fetched.name, path: fetched.path, source: href }], clock);
			}
			if (fetched.kind === "page") {
				// A link that lands on a Google editor: save its export.
				const landed = withoutFragment(fetched.url);
				if (isFileAddress(landed) && fileDownloadUrl(landed) !== downloadUrl) return await saveLink(landed, nameHint, pageTitle, false, target, clock);
				const notAFile = "That link opened a page, not a file. If it needs a sign-in, ask the learner.";
				if (!followPage) throw new BrowseRefusal(notAFile);
				let page: PageLinks | null = null;
				let pictures: FileLink[] = [];
				// A page drawn on the server (a Schoology file page, an image item)
				// names its file in the HTML already fetched: no hidden tab to load.
				if (fetched.html !== undefined) {
					const quick = contentFilesFromHtml(fetched.html, fetched.url);
					if (namesSaveItems(quick.links, quick.pictures, fetched.url)) {
						page = { url: fetched.url, ...quick };
						pictures = quick.pictures;
						if (clock.page === "none") clock.page = "html";
					}
				}
				if (!page) {
					const started = Date.now();
					try {
						page = await readPageLinks(fetched.url);
					} catch (error) {
						if (error instanceof BrowseRefusal) throw new BrowseRefusal(notAFile);
						throw error;
					}
					clock.pageMs += Date.now() - started;
					clock.page = "rendered";
				}
				// An item page that heads straight to a Google Doc is that Doc.
				const pageUrl = withoutFragment(page.url);
				if (isFileAddress(pageUrl) && fileDownloadUrl(pageUrl) !== downloadUrl) return await saveLink(pageUrl, nameHint || page.title, pageTitle, false, target, clock);
				const files = filesOnPage(page.links, pictures);
				if (files.length === 0) throw new BrowseRefusal(notAFile);
				const names = new Map(files.map((link) => [link.href, link.text]));
				// One link that turns out not to be a file must not lose the
				// page's real files: save what saves, fail only if nothing did.
				const saved: SavedItem[] = [];
				let firstFailure: unknown = null;
				for (const file of files) {
					try {
						saved.push(...await saveLink(file.href, names.get(file.href) ?? "", page.title, false, target, childClock(clock)));
					} catch (error) {
						if (error instanceof BrowseStopped) throw error;
						firstFailure ??= error;
					}
				}
				if (saved.length === 0) throw firstFailure ?? new BrowseRefusal(notAFile);
				return saved;
			}

			// Fallback: the URL started a download rather than a document.
			const fallbackStarted = Date.now();
			const outcome = await oneDownloadAtATime(async () => {
				try {
					await tab.conn.send("Browser.setDownloadBehavior", {
						behavior: "allowAndName",
						downloadPath: staging,
						eventsEnabled: true,
					});
					return await downloadViaChrome(tab.conn, downloadUrl, staging);
				} finally {
					// Whatever happened, downloads go back to denied while the run is
					// still active (end() restores the owner's default).
					if (agentState() !== null) {
						const live = agentConnection();
						if (live) await live.send("Browser.setDownloadBehavior", { behavior: "deny" }).catch(() => {});
					}
				}
			});
			clock.fallbackMs += Date.now() - fallbackStarted;
			if (outcome.kind === "refused") throw new BrowseRefusal(outcome.reason);

			let size = 0;
			try {
				size = fs.statSync(outcome.path).size;
			} catch {
				throw new BrowseRefusal("The download didn't finish.");
			}
			if (size > maxDownloadBytes) {
				fs.rmSync(outcome.path, { force: true });
				throw new BrowseRefusal("That file is too large to save (over 50 MB).");
			}

			const fallback = (() => {
				try {
					return decodeURIComponent(path.basename(new URL(downloadUrl).pathname));
				} catch {
					return "";
				}
			})();
			const suggested = outcome.suggestedFilename.trim() || nameHint.trim() || fallback || "download";
			const cleanName = sanitizeWindowsFilename(suggested);
			const verdict = validateDownloadedFile(outcome.path, cleanName, maxDownloadBytes);
			if (!verdict.ok) {
				fs.rmSync(outcome.path, { force: true });
				throw new BrowseRefusal(verdict.reason);
			}
			const finalName = uniqueFilename(target.dir, cleanName);
			const finalPath = path.join(target.dir, finalName);
			moveFile(outcome.path, finalPath);
			return timedItems([{ kind: "file", name: finalName, path: finalPath, source: href }], clock);
		} finally {
			fs.rmSync(staging, { recursive: true, force: true });
		}
	}

	interface PageLinks {
		/** Where the page ended up, after redirects. */
		url: string;
		title: string;
		/** Links in the page's content (menus, headers, footers and breadcrumbs left out). */
		links: FileLink[];
	}

	/**
	 * A page's HTML read at the network layer under the same checks as a save:
	 * every request and redirect must pass the agent's address rules, and a
	 * sign-in page, an error or anything but HTML gives null. Nothing renders
	 * and no page script runs.
	 */
	async function fetchPageHtml(url: string): Promise<{ url: string; html: string } | null> {
		if (isGoogleSignInPage(url) || agentNavigationReason(url)) return null;
		const { conn } = await requireSession();
		let targetId = "";
		let sessionId = "";
		try {
			const created = await conn.send("Target.createTarget", { url: "about:blank", background: true });
			targetId = typeof created.targetId === "string" ? created.targetId : "";
			if (!targetId) return null;
			const attached = await conn.send("Target.attachToTarget", { targetId, flatten: true });
			sessionId = typeof attached.sessionId === "string" ? attached.sessionId : "";
			if (!sessionId) return null;
			await conn.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Response" }] }, sessionId);
			return await new Promise<{ url: string; html: string } | null>((resolve) => {
				let settled = false;
				let unsubscribe = (): void => {};
				const timer = setTimeout(() => settle(null), PAGE_FETCH_MS);
				timer.unref?.();
				function settle(value: { url: string; html: string } | null): void {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					unsubscribe();
					resolve(value);
				}
				const handle = async (params: CdpResult): Promise<void> => {
					if (settled) return;
					const requestId = typeof params.requestId === "string" ? params.requestId : "";
					if (!requestId) return;
					const request = asRecord(params.request);
					const requestUrl = typeof request?.url === "string" && request.url ? request.url : url;
					const abort = (): Promise<unknown> => conn.send("Fetch.failRequest", { requestId, errorReason: "Aborted" }, sessionId).catch(() => {});
					if (agentNavigationReason(requestUrl) || isGoogleSignInPage(requestUrl)) {
						await abort();
						settle(null);
						return;
					}
					const status = typeof params.responseStatusCode === "number" ? params.responseStatusCode : 0;
					if (status >= 300 && status < 400) {
						const location = headerValue(params.responseHeaders, "location");
						let next = location;
						try {
							next = new URL(location, requestUrl).href;
						} catch {
							/* keep the raw value: the rules below judge it */
						}
						if (location && (agentNavigationReason(next) || isGoogleSignInPage(next))) {
							await abort();
							settle(null);
							return;
						}
						await conn.send("Fetch.continueRequest", { requestId }, sessionId).catch(() => {});
						return;
					}
					if (status < 200 || status >= 300 || !/text\/html|application\/xhtml/i.test(headerValue(params.responseHeaders, "content-type"))) {
						await abort();
						settle(null);
						return;
					}
					const html = await pausedHtml(conn, sessionId, requestId);
					await abort();
					settle(html === null ? null : { url: requestUrl, html });
				};
				unsubscribe = conn.on("Fetch.requestPaused", (params) => {
					void handle(params).catch(() => settle(null));
				}, sessionId);
				conn.send("Page.navigate", { url }, sessionId).catch(() => settle(null));
			});
		} finally {
			if (sessionId) await conn.send("Fetch.disable", {}, sessionId).catch(() => {});
			if (targetId) await conn.send("Target.closeTarget", { targetId }).catch(() => {});
		}
	}

	/** A page read for a save: what the page holds, how it was read and what the read cost. */
	interface SavePage extends PageLinks {
		/** Pictures in the page's content, from its HTML (an image item shows its own picture). */
		pictures: FileLink[];
		/** "html" when the page named its items in its own HTML, "rendered" when it had to load in a hidden tab. */
		readBy: "html" | "rendered";
		/** How long the read took, in ms. */
		readMs: number;
	}

	/** Whether a page's HTML names things a save can use: its files, folders or items, or an image item's picture. */
	function namesSaveItems(links: FileLink[], pictures: FileLink[], pageUrl: string): boolean {
		const base = withoutFragment(pageUrl);
		if (links.some((link) => folderLinkKind(withoutFragment(link.href), base) !== null)) return true;
		// A picture only counts on an item page: elsewhere it is decoration.
		return isItemPage(base) && pictures.some((picture) => isFileAddress(picture.href));
	}

	/** A page's HTML read at the network layer, when it names things a save can use; null otherwise. */
	async function readPageHtmlForSave(url: string): Promise<SavePage | null> {
		const started = Date.now();
		const quick = await fetchPageHtml(url).catch(() => null);
		if (!quick) return null;
		const parsed = contentFilesFromHtml(quick.html, quick.url);
		if (!namesSaveItems(parsed.links, parsed.pictures, quick.url)) return null;
		return { url: quick.url, ...parsed, readBy: "html", readMs: Date.now() - started };
	}

	/**
	 * A page read once per run for saves: from its HTML when the site draws it
	 * there (a Schoology folder or file page, well under a second), else loaded
	 * in a hidden tab (4–7 s). The view and every save share the one read.
	 */
	function readPageForSave(url: string): Promise<SavePage> {
		const known = pageReads.get(url);
		if (known) return known;
		const read = (async (): Promise<SavePage> => {
			const started = Date.now();
			const quick = await readPageHtmlForSave(url);
			if (quick) return quick;
			const page = await readPageLinks(url);
			return { ...page, pictures: [], readBy: "rendered", readMs: Date.now() - started };
		})();
		pageReads.set(url, read);
		// A failed read may be tried again by a later save.
		read.catch(() => pageReads.delete(url));
		return read;
	}

	/**
	 * Load `url` in a hidden tab and read its content links. Every document the
	 * tab requests passes the same address checks as the agent's own
	 * navigation; a page that heads off-limits is refused before it loads.
	 */
	async function readPageLinks(url: string): Promise<PageLinks> {
		if (isGoogleSignInPage(url)) throw new BrowseRefusal("That page needs a sign-in; there are no files to read there.");
		const reason = agentNavigationReason(url);
		if (reason) throw new BrowseRefusal(reason);
		const stopped = stoppedReason();
		if (stopped) throw stopped;
		const { conn } = await requireSession();
		let targetId = "";
		let sessionId = "";
		let unsubscribe = (): void => {};
		try {
			const created = await conn.send("Target.createTarget", { url: "about:blank", background: true });
			targetId = typeof created.targetId === "string" ? created.targetId : "";
			if (!targetId) throw new BrowseRefusal("Couldn't open that page.");
			const attached = await conn.send("Target.attachToTarget", { targetId, flatten: true });
			sessionId = typeof attached.sessionId === "string" ? attached.sessionId : "";
			if (!sessionId) throw new BrowseRefusal("Couldn't open that page.");
			let refused: string | null = null;
			/** The page itself turned out to be a file (a link material landing on a Google Doc). */
			let landedOnFile: string | null = null;
			let finishLoad = (): void => {};
			const loaded = new Promise<void>((resolve) => {
				const timer = setTimeout(() => finishLoad(), pageLoadTimeoutMs);
				timer.unref?.();
				const off = conn.on("Page.loadEventFired", () => finishLoad(), sessionId);
				finishLoad = () => { clearTimeout(timer); off(); resolve(); };
			});
			unsubscribe = conn.on(
				"Fetch.requestPaused",
				(params) => {
					const requestId = typeof params.requestId === "string" ? params.requestId : "";
					if (!requestId) return;
					const request = asRecord(params.request);
					const requestUrl = typeof request?.url === "string" ? request.url : "";
					const why = requestUrl ? agentNavigationReason(requestUrl) : null;
					if (why) {
						void conn.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sessionId).catch(() => {});
						// Only the page itself going off-limits refuses it; a blocked
						// side frame (an embedded sign-in widget) just stays empty.
						const frameId = typeof params.frameId === "string" ? params.frameId : "";
						if (!frameId || frameId === targetId) {
							refused = why;
							finishLoad();
						}
						return;
					}
					// A hidden read that lands on a sign-in page has nothing to give
					// (the account chooser is for the agent's own sign-in step only).
					if (requestUrl && isGoogleSignInPage(requestUrl)) {
						void conn.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sessionId).catch(() => {});
						const frame = typeof params.frameId === "string" ? params.frameId : "";
						if (!frame || frame === targetId) {
							refused = "That page needs a sign-in.";
							finishLoad();
						}
						return;
					}
					// The page is heading to a file (a Google editor, an
					// attachment): that address is the answer — no need to load
					// an editor that never stops loading.
					const frameId = typeof params.frameId === "string" ? params.frameId : "";
					if (requestUrl && requestUrl !== url && (!frameId || frameId === targetId) && isFileAddress(requestUrl)) {
						landedOnFile = requestUrl;
						void conn.send("Fetch.failRequest", { requestId, errorReason: "Aborted" }, sessionId).catch(() => {});
						finishLoad();
						return;
					}
					void conn.send("Fetch.continueRequest", { requestId }, sessionId).catch(() => {});
				},
				sessionId,
			);
			await conn.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }] }, sessionId);
			await conn.send("Page.enable", {}, sessionId).catch(() => {});
			await conn.send("Page.navigate", { url }, sessionId).catch(() => {});
			await loaded;
			if (refused) throw new BrowseRefusal(refused);
			if (landedOnFile) return { url: landedOnFile, title: "", links: [] };

			// Lists drawn by scripts arrive after load: read until the links stop changing.
			let read = await readContentLinks(conn, sessionId);
			for (let waited = 0; waited < PAGE_LINKS_SETTLE_MS; waited += PAGE_LINKS_POLL_MS) {
				const stop = stoppedReason();
				if (stop) throw stop;
				await new Promise((resolve) => setTimeout(resolve, PAGE_LINKS_POLL_MS));
				const again = await readContentLinks(conn, sessionId);
				const same = again.links.length === read.links.length && again.links.length > 0;
				read = again;
				if (same) break;
			}
			if (refused) throw new BrowseRefusal(refused);
			if (!read.url) read.url = url;
			const finalReason = agentNavigationReason(read.url);
			if (finalReason) throw new BrowseRefusal(finalReason);
			return read;
		} finally {
			unsubscribe();
			if (sessionId) await conn.send("Fetch.disable", {}, sessionId).catch(() => {});
			if (targetId) await conn.send("Target.closeTarget", { targetId }).catch(() => {});
		}
	}

	/**
	 * One folder page read for the view, at most PARALLEL_PEEKS at a time, once
	 * per run: the same read a save uses. A page drawn on the server is read
	 * from its HTML (well under a second); otherwise it loads in a hidden tab
	 * (4–7 s), unless `quickOnly`.
	 */
	function readFolderOnce(url: string, quickOnly = false): Promise<SavePage | null> {
		const known = folderReads.get(url);
		if (known) return known;
		const read = (async (): Promise<SavePage | null> => {
			if (peeksRunning >= PARALLEL_PEEKS) await new Promise<void>((resolve) => peekQueue.push(resolve));
			peeksRunning++;
			try {
				const cached = pageReads.get(url);
				if (cached) return await cached;
				if (quickOnly) return await readPageHtmlForSave(url);
				return await readPageForSave(url);
			} catch {
				return null;
			} finally {
				peeksRunning--;
				peekQueue.shift()?.();
			}
		})();
		folderReads.set(url, read);
		// A failed read may be tried again by a later view.
		void read.then((page) => { if (!page) folderReads.delete(url); });
		return read;
	}

	/**
	 * What is inside the folders the latest snapshot's page links to, read in
	 * hidden tabs (each read passes the same checks as the agent's own
	 * navigation), and inside their folders too when those pages come whole in
	 * their HTML. Only the page's content links count, never its menu or
	 * breadcrumbs. Items get numbers after the page's own; a folder not read
	 * within PEEK_WAIT_MS is listed as unread and finishes for a later view.
	 */
	async function peekFolders(): Promise<FolderPeek[]> {
		const pageUrl = withoutFragment(snapshotUrl);
		if (!pageUrl || isGoogleSignInPage(pageUrl)) return [];
		const linksFolder = [...byRef.values()].some((element) => element.href && folderLinkKind(withoutFragment(element.href), pageUrl) === "subfolder");
		if (!linksFolder) return [];
		const stopped = stoppedReason();
		if (stopped) throw stopped;
		const tab = await requireSession();
		const content = await readContentLinks(tab.conn, tab.sessionId).catch(() => null);
		if (!content || withoutFragment(content.url || pageUrl) !== pageUrl) return [];
		const folders = new Map<string, string>();
		for (const link of content.links) {
			const href = withoutFragment(link.href);
			if (href !== pageUrl && !folders.has(href) && folderLinkKind(href, pageUrl) === "subfolder") folders.set(href, link.text.trim());
		}
		const wanted = [...folders].slice(0, PEEK_FOLDERS);
		if (wanted.length === 0) return [];

		const deadline = Date.now() + PEEK_WAIT_MS;
		const settled = new Map<string, PageLinks | null>();
		const waitFor = async (reads: Array<Promise<void>>): Promise<void> => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				Promise.all(reads),
				new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); }),
			]);
			clearTimeout(timer);
		};
		await waitFor(wanted.map(([href]) => readFolderOnce(href).then((links) => { settled.set(href, links); })));

		/** A folder's own subfolders, from its read. */
		const subfoldersOf = (links: PageLinks): Array<[string, string]> => {
			const base = withoutFragment(links.url);
			const out: Array<[string, string]> = [];
			for (const link of links.links) {
				const href = withoutFragment(link.href);
				if (href !== pageUrl && href !== base && !folders.has(href) && !out.some(([known]) => known === href) && folderLinkKind(href, base) === "subfolder") out.push([href, link.text.trim()]);
			}
			return out;
		};
		const inner = new Map<string, Array<[string, string]>>();
		let innerCount = 0;
		for (const [href] of wanted) {
			const links = settled.get(href);
			if (!links) continue;
			const subs = subfoldersOf(links).slice(0, Math.max(0, PEEK_SUBFOLDERS - innerCount));
			innerCount += subs.length;
			if (subs.length > 0) inner.set(href, subs);
		}
		await waitFor([...inner.values()].flat().map(([href]) => readFolderOnce(href, true).then((links) => { settled.set(href, links); })));
		const stop = stoppedReason();
		if (stop) throw stop;
		// A snapshot taken meanwhile renumbered the page: these numbers would be stale.
		if (withoutFragment(snapshotUrl) !== pageUrl) return [];

		let nextRef = Math.max(0, ...byRef.keys()) + 1;
		let listed = 0;
		const shown = new Set<string>([pageUrl, ...folders.keys()]);
		const listFolder = (folderName: string, links: PageLinks): FolderPeek => {
			const items: PageElement[] = [];
			const seen = new Set<string>();
			for (const link of links.links) {
				if (listed >= PEEK_ITEMS) break;
				const target = withoutFragment(link.href);
				const kind = folderLinkKind(target, withoutFragment(links.url));
				if (!kind || seen.has(target) || shown.has(target)) continue;
				seen.add(target);
				const element: PageElement = {
					ref: nextRef++,
					role: kind === "subfolder" ? "folder" : "link",
					name: link.text.trim() || target,
					href: target,
					...(kind === "file" ? { download: true } : {}),
				};
				byRef.set(element.ref, element);
				insideRefs.set(element.ref, folderName);
				items.push(element);
				listed++;
			}
			return { folder: folderName, items };
		};
		const peeks: FolderPeek[] = [];
		for (const [href, name] of wanted) {
			const folderName = name || href;
			const links = settled.get(href);
			if (!links) {
				peeks.push({ folder: folderName, items: [], unread: true });
				continue;
			}
			peeks.push(listFolder(folderName, links));
			// Its folders' contents, where they were read; one not read stays a folder to click.
			for (const [subHref, subName] of inner.get(href) ?? []) {
				const subLinks = settled.get(subHref);
				if (subLinks) peeks.push(listFolder(`${folderName} › ${subName || subHref}`, subLinks));
			}
		}
		return peeks;
	}

	/**
	 * Save every file in a folder: the folder `ref` links to, or the page now
	 * open. Subfolders are followed FOLDER_DEPTH levels down; item pages (a
	 * Schoology material, a Canvas file page) give up the files on them. No
	 * model step per file; a file that fails is reported and the rest still go.
	 */
	async function saveFolder(ref?: number): Promise<FolderSave> {
		await waitForWheel();
		requireSaveTarget();
		let start: string;
		if (ref !== undefined) {
			const element = byRef.get(ref);
			if (element === undefined || (!refs.has(ref) && !insideRefs.has(ref))) throw new BrowseRefusal("That number isn't on the latest snapshot; take a new snapshot.");
			if (!element.href) throw new BrowseRefusal("That item isn't a folder link.");
			start = element.href;
		} else {
			start = (await activeLocation()).url;
		}
		const startReason = agentNavigationReason(start);
		if (startReason) throw new BrowseRefusal(startReason);

		const failed: string[] = [];
		const failure = (what: string, error: unknown): void => {
			if (error instanceof BrowseStopped) throw error;
			failed.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
		};
		const files = new Map<string, { text: string; title: string; page?: SavePage }>();
		const items = new Map<string, string>();
		const visited = new Set<string>();
		const pages = { quick: 0, loaded: 0, ms: 0 };
		const countPage = (page: SavePage): void => {
			if (page.readBy === "html") pages.quick++;
			else pages.loaded++;
			pages.ms += page.readMs;
		};
		let level = [withoutFragment(start)];
		let folderTitle = "";
		for (let depth = 0; depth <= FOLDER_DEPTH && level.length > 0; depth++) {
			const next: string[] = [];
			const reads = await mapLimit(level, PARALLEL_PAGES, async (folderUrl) => {
				try {
					const page = await readPageForSave(folderUrl);
					countPage(page);
					return page;
				} catch (error) {
					failure(folderUrl, error);
					return null;
				}
			});
			for (const page of reads) {
				if (!page) continue;
				if (!folderTitle) folderTitle = page.title;
				visited.add(withoutFragment(page.url));
				for (const link of page.links) {
					const href = withoutFragment(link.href);
					const kind = folderLinkKind(href, page.url);
					if (kind === "file" && !files.has(href)) files.set(href, { text: link.text, title: page.title });
					else if (kind === "item" && !items.has(href)) items.set(href, link.text);
					else if (kind === "subfolder" && depth < FOLDER_DEPTH && !visited.has(href)) next.push(href);
				}
			}
			for (const url of level) visited.add(url);
			level = [...new Set(next)].filter((url) => !visited.has(url));
		}

		await mapLimit([...items], PARALLEL_PAGES, async ([itemUrl, text]) => {
			try {
				const page = await readPageForSave(itemUrl);
				// A link material may land straight on a Google Doc.
				if (isFileAddress(page.url)) {
					const href = withoutFragment(page.url);
					if (!files.has(href)) files.set(href, { text: text || page.title, title: page.title, page });
				}
				// An image item gives its own picture, not the site's small preview of it.
				for (const file of filesOnPage(page.links, page.pictures)) {
					if (!files.has(file.href)) files.set(file.href, { text: file.text, title: page.title, page });
				}
			} catch (error) {
				failure(text || itemUrl, error);
			}
		});

		const results = await mapLimit([...files], PARALLEL_SAVES, async ([href, { text, title, page }]) => {
			try {
				return await saveLink(href, text, title, false, requireSaveTarget(), saveClock(page));
			} catch (error) {
				failure(text || href, error);
				return [];
			}
		});
		return { folder: folderTitle || start, saved: results.flat(), failed, pages };
	}

	interface NormalizedProblem {
		label: string;
		text: string;
		figures: number[];
	}

	function normalizeProblems(problems: ProblemInput[]): NormalizedProblem[] {
		if (!Array.isArray(problems) || problems.length < 1 || problems.length > MAX_PROBLEMS) {
			throw new BrowseRefusal(`Give between 1 and ${MAX_PROBLEMS} problems.`);
		}
		return problems.map((problem) => {
			const text = typeof problem?.text === "string" ? problem.text : "";
			if (text.trim().length === 0) throw new BrowseRefusal("Every problem needs its text.");
			if (text.length > MAX_PROBLEM_TEXT) throw new BrowseRefusal(`That problem is too long (over ${MAX_PROBLEM_TEXT.toLocaleString("en-US")} characters).`);
			const label = typeof problem?.label === "string" ? problem.label.replace(/\s+/g, " ").trim() : "";
			const figures: number[] = [];
			if (Array.isArray(problem?.figures)) {
				for (const figure of problem.figures) {
					if (!Number.isInteger(figure) || figure < 1) throw new BrowseRefusal("A picture number isn't valid; take a new snapshot.");
					figures.push(figure);
				}
			}
			return { label, text, figures };
		});
	}

	/** Capture one snapshot element as a PNG, clipped to its box. */
	async function captureFigure(conn: CdpConnection, sessionId: string, backendNodeId: number): Promise<Buffer> {
		await conn.send("DOM.scrollIntoViewIfNeeded", { backendNodeId }, sessionId).catch(() => {});
		let box = boxFromQuads(await conn.send("DOM.getContentQuads", { backendNodeId }, sessionId).catch(() => null));
		if (!box) box = boxFromBoxModel(await conn.send("DOM.getBoxModel", { backendNodeId }, sessionId).catch(() => null));
		if (!box) throw new BrowseRefusal("That picture can't be captured right now; take a new snapshot.");
		const shot = await conn.send(
			"Page.captureScreenshot",
			{
				format: "png",
				clip: { x: box.x, y: box.y, width: box.width, height: box.height, scale: 1 },
				captureBeyondViewport: true,
				optimizeForSpeed: true,
			},
			sessionId,
		);
		const data = typeof shot.data === "string" ? shot.data : "";
		if (!data) throw new BrowseRefusal("That picture couldn't be captured; take a new snapshot.");
		return Buffer.from(data, "base64");
	}

	/**
	 * The e-book pages on screen as one PNG at twice the screen's detail, for
	 * a copier. Every picture covering at least PAGE_PART_COVERAGE of the
	 * viewport counts (a spread can be two pictures); their combined box is
	 * captured.
	 */
	async function capturePages(): Promise<PageCapture> {
		await waitForWheel();
		requireSaveTarget();
		const tab = await requireSession();
		const location = await readLocation(tab.conn, tab.sessionId);
		if (isGoogleSignInPage(location.url)) throw new BrowseRefusal("This is a sign-in page; there are no book pages to capture.");
		await refuseOffLimits(location.url);
		await enableAccessibility(tab.conn, tab.sessionId);
		const tree = buildTree(readAxNodes(await tab.conn.send("Accessibility.getFullAXTree", {}, tab.sessionId)));
		const { width, height } = await readViewport(tab.conn, tab.sessionId);
		const candidates: number[] = [];
		const seen = new Set<number>();
		walkTree(tree, (node) => {
			if (candidates.length >= PICTURE_CANDIDATE_CAP) return "stop";
			if (node.backendNodeId === null || seen.has(node.backendNodeId)) return;
			const role = node.role;
			if (role !== "image" && role !== "canvas" && role !== "svgroot" && !role.startsWith("graphics")) return;
			seen.add(node.backendNodeId);
			candidates.push(node.backendNodeId);
		});
		const boxes = await mapLimit(candidates, BOX_CHECK_CONCURRENCY, async (backendNodeId) => {
			const box = boxFromBoxModel(await tab.conn.send("DOM.getBoxModel", { backendNodeId }, tab.sessionId).catch(() => null));
			return box && box.width * box.height >= width * height * PAGE_PART_COVERAGE ? box : null;
		});
		let union: CaptureBox | null = null;
		for (const box of boxes) {
			if (!box) continue;
			if (!union) {
				union = box;
				continue;
			}
			const right = Math.max(union.x + union.width, box.x + box.width);
			const bottom = Math.max(union.y + union.height, box.y + box.height);
			const x = Math.min(union.x, box.x);
			const y = Math.min(union.y, box.y);
			union = { x, y, width: right - x, height: bottom - y };
		}
		if (!union) throw new BrowseRefusal("There's no page picture on screen to capture.");
		const shot = await tab.conn.send(
			"Page.captureScreenshot",
			{ format: "png", clip: { ...union, scale: PAGE_CAPTURE_SCALE }, captureBeyondViewport: true, optimizeForSpeed: true },
			tab.sessionId,
		);
		const png = typeof shot.data === "string" ? shot.data : "";
		if (!png) throw new BrowseRefusal("The pages couldn't be captured; take a new snapshot.");
		return { png, url: location.url, title: location.title };
	}

	async function saveProblems(problems: ProblemInput[]): Promise<SavedItem> {
		await waitForWheel();
		const target = requireSaveTarget();
		const list = normalizeProblems(problems);
		const tab = await requireSession();

		// Every figure must be on the latest snapshot. Check all of them before
		// writing anything, so a bad number leaves the folder untouched.
		const unknown = new Set<number>();
		for (const problem of list) {
			for (const figure of problem.figures) {
				if (!refs.has(figure) || !byRef.has(figure)) unknown.add(figure);
			}
		}
		if (unknown.size > 0) {
			throw new BrowseRefusal(`That number isn't on the latest snapshot: ${[...unknown].sort((a, b) => a - b).join(", ")}; take a new snapshot.`);
		}

		const location = await readLocation(tab.conn, tab.sessionId);
		const date = now();
		fs.mkdirSync(target.dir, { recursive: true });
		const finalName = uniqueFilename(target.dir, problemsFilename(location.title, date));
		const base = finalName.slice(0, -3); // strip ".md"
		const mdPath = path.join(target.dir, finalName);

		// Capture every figure into memory first; only then write.
		const figures: Array<{ path: string; data: Buffer }> = [];
		const parts: string[] = [];
		let figureNumber = 0;
		for (let index = 0; index < list.length; index++) {
			const problem = list[index]!;
			const heading = problem.label || `Problem ${index + 1}`;
			parts.push(`## ${heading}\n\n${problem.text}\n`);
			for (const ref of problem.figures) {
				figureNumber++;
				const backendNodeId = refs.get(ref);
				if (backendNodeId === undefined) throw new BrowseRefusal("That picture isn't on the latest snapshot; take a new snapshot.");
				const png = await captureFigure(tab.conn, tab.sessionId, backendNodeId);
				const figureName = `${base}-fig-${figureNumber}.png`;
				figures.push({ path: path.join(target.dir, figureName), data: png });
				parts.push(`![Figure ${figureNumber}](${figureName})\n`);
			}
		}

		const title = location.title.trim() || "the page";
		const markdown = `# Problems from ${title}\n\nSource: ${location.url}\nSaved: ${date.toISOString()}\n\n${parts.join("\n")}`.trimEnd() + "\n";
		const written: string[] = [];
		try {
			for (const figure of figures) {
				fs.writeFileSync(figure.path, figure.data);
				written.push(figure.path);
			}
			fs.writeFileSync(mdPath, markdown, "utf-8");
		} catch {
			for (const file of written) fs.rmSync(file, { force: true });
			fs.rmSync(mdPath, { force: true });
			throw new BrowseRefusal("The problems couldn't be saved to this computer.");
		}
		return { kind: "problems", name: finalName, path: mdPath, source: location.url };
	}

	return { begin, end, setActivity, snapshot, click, open, scroll, back, tabs, switchTab, askLearner, clickAt, typeIn, saveFile, readFile, saveFolder, peekFolders, capturePages, saveProblems };
}