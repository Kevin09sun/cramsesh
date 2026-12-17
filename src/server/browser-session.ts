/**
 * The owner's own browser (browser agent, stages 1–2): ONE system Chrome with
 * a Cramsesh-owned persistent profile, so class sites and Google accounts stay
 * signed in between uses. Never the owner's everyday Chrome profile.
 *
 * - The profile lives in the OS's local app-data folder, never inside the
 *   data folder: data/ is OneDrive-synced and pushed to GitHub, and the
 *   profile holds login cookies. A path inside data/ is refused.
 * - Chrome is SPAWNED (not puppeteer.launch) so it carries no automation
 *   switches, with --remote-debugging-port=0: Chrome picks a free loopback
 *   port and writes it to <profile>/DevToolsActivePort, which we read and
 *   connect to with the hand-rolled CDP client (cdp-client.ts).
 * - A Chrome left open by an earlier server run is REUSED through that same
 *   port file — a server restart (updates relaunch it) never strands the
 *   owner's window or starts a second Chrome on the same profile. The window
 *   is the owner's to close; the server never kills it on exit.
 *
 * Stage 2 adds the live view: a JPEG screencast of the active tab, owner input
 * forwarded into it, tab management, dialogs answered in-app, and the real
 * window parked off-screen until a passkey/security-key prompt needs it.
 * Runtime.enable is NEVER sent — sign-in pages can detect it and refuse.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PATHS, browserProfileLocation } from "../../config.ts";
import { emit } from "../core/events.ts";
import { resolveChromeExecutablePath } from "../agent/subagents/headless.ts";
import type { BrowserAgentState, BrowserController, BrowserDialog, BrowserInput, BrowserStatus, BrowserTab } from "../core/browser.ts";
import { connectCdp, type CdpConnection, type CdpResult } from "./cdp-client.ts";

// ─── Pure pieces (exported for tests) ───────────────────────────────────────

/** True when `child` is `parent` or inside it (case-insensitive on Windows). */
export function isInsideDir(child: string, parent: string, platform: NodeJS.Platform = process.platform): boolean {
	const norm = (p: string) => {
		const resolved = path.resolve(p);
		return platform === "win32" ? resolved.toLowerCase() : resolved;
	};
	const rel = path.relative(norm(parent), norm(child));
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Where the profile lives. Throws when it would land inside the data folder. */
export function browserProfileDir(
	env: Record<string, string | undefined> = process.env,
	platform: NodeJS.Platform = process.platform,
	home: string = os.homedir(),
	dataDir: string = PATHS.data,
): string {
	const dir = browserProfileLocation(env, platform, home);
	if (isInsideDir(dir, dataDir, platform)) {
		throw new Error("The browser profile must not live inside the data folder (it is synced and holds login cookies).");
	}
	return dir;
}

/**
 * The Chrome command line. No automation switches, by design. The three
 * throttling flags keep a parked (off-screen) window rendering: without them
 * a minimized/occluded window produces zero screencast frames.
 */
export function chromeArgs(profileDir: string, url?: string): string[] {
	return [
		`--user-data-dir=${profileDir}`,
		"--remote-debugging-port=0",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-backgrounding-occluded-windows",
		"--disable-renderer-backgrounding",
		"--disable-background-timer-throttling",
		// Chrome sets navigator.webdriver whenever a debugging port is open (seen
		// 2026-11-29); bot checks (Cloudflare) then refuse even a real click.
		"--disable-blink-features=AutomationControlled",
		...(url ? [url] : []),
	];
}

/** DevToolsActivePort's first line is the port; else null. */
export function parseDevToolsActivePort(text: string): number | null {
	const first = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
	if (!/^\d+$/.test(first)) return null;
	const port = Number(first);
	return port >= 1 && port <= 65535 ? port : null;
}

const VK_BY_KEY: Record<string, number> = {
	Enter: 13,
	Backspace: 8,
	Tab: 9,
	Escape: 27,
	Delete: 46,
	Home: 36,
	End: 35,
	PageUp: 33,
	PageDown: 34,
	ArrowLeft: 37,
	ArrowUp: 38,
	ArrowRight: 39,
	ArrowDown: 40,
	" ": 32,
	Space: 32,
};

/** Windows virtual-key code for a `key` or `code` value; undefined if unknown. */
export function windowsVirtualKeyCodeFor(value: string): number | undefined {
	if (/^[a-zA-Z]$/.test(value)) return value.toUpperCase().charCodeAt(0);
	if (/^[0-9]$/.test(value)) return value.charCodeAt(0);
	const byKey = VK_BY_KEY[value];
	if (byKey !== undefined) return byKey;
	const letterCode = /^Key([A-Z])$/.exec(value);
	if (letterCode?.[1]) return letterCode[1].charCodeAt(0);
	const digitCode = /^Digit([0-9])$/.exec(value);
	if (digitCode?.[1]) return digitCode[1].charCodeAt(0);
	return VK_BY_KEY[value.replace(/^Numpad/, "")];
}

const BLANK_TAB_URL = /^(about:blank|chrome:\/\/newtab\/?|chrome:\/\/new-tab-page\/?)$/i;
const EXCLUDED_TAB_SCHEMES = /^(chrome-extension|devtools):\/\//i;
const OFF_SCREEN = { left: -32_000, top: -32_000, width: 1280, height: 900 };
const DEFAULT_ON_SCREEN = { left: 80, top: 60, width: 1280, height: 900 };
const FALLBACK_VIEWPORT = { width: 1280, height: 900 };

// ─── The driver contract ────────────────────────────────────────────────────

export interface BrowserFrame {
	jpeg: Buffer;
	/** The CSS-pixel viewport the frame shows. */
	width: number;
	height: number;
}

export type BrowserFrameListener = (frame: BrowserFrame) => void;

export interface BrowserDriver {
	status(): Promise<BrowserStatus>;
	/** Start (or reuse) the browser and show `url` (or just the window). */
	open(url?: string): Promise<void>;
	/** Close the browser gracefully if it is open. */
	close(): Promise<void>;
	/** Stream JPEG frames of the active tab; returns an unsubscribe. */
	subscribeFrames(onFrame: BrowserFrameListener): () => void;
	/** Forward one owner input event into the active tab. */
	input(event: BrowserInput): Promise<void>;
	navigate(url: string): Promise<void>;
	back(): Promise<void>;
	forward(): Promise<void>;
	reload(): Promise<void>;
	newTab(url?: string): Promise<void>;
	activateTab(id: string): Promise<void>;
	closeTab(id: string): Promise<void>;
	setController(controller: BrowserController): void;
	showWindow(): Promise<void>;
	hideWindow(): Promise<void>;
	answerDialog(accept: boolean, promptText?: string): Promise<void>;
}

export class BrowserUnavailableError extends Error {
	constructor() {
		super("Google Chrome was not found. Install Chrome (or set CHROME_PATH) to use the browser.");
	}
}

// ─── State ──────────────────────────────────────────────────────────────────

const LAUNCH_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 1_500;

interface TabRecord {
	title: string;
	url: string;
}

interface DialogState {
	targetId: string;
	dialog: BrowserDialog;
}

interface Bounds {
	left: number;
	top: number;
	width: number;
	height: number;
}

interface State {
	conn?: CdpConnection;
	starting?: Promise<CdpConnection>;
	/** The connection `ready` belongs to (setup is per connection). */
	readyFor?: CdpConnection;
	ready?: Promise<void>;

	tabs: Map<string, TabRecord>;
	sessionByTarget: Map<string, string>;
	targetBySession: Map<string, string>;
	attachPromises: Map<string, Promise<string | null>>;
	activeTabId: string | null;

	controller: BrowserController;
	/** The browsing agent's run, when one is active (stage 3). */
	agent: BrowserAgentState | null;
	windowId?: number;
	windowShown: boolean;
	onScreenBounds: Bounds;
	dialog: DialogState | null;
	needsWindow: string | null;

	frame: BrowserFrame | null;
	frameTabId: string | null;
	screencastSessionId: string | null;
	screencastHandlers: Set<string>;
	subscribers: Set<BrowserFrameListener>;

	closeUnsub?: () => void;
	sessionUnsubs: Map<string, Array<() => void>>;

	/** Synchronous observers of any browser state change (the agent's wheel). */
	changeListeners: Set<() => void>;
}

function freshState(): State {
	return {
		tabs: new Map(),
		sessionByTarget: new Map(),
		targetBySession: new Map(),
		attachPromises: new Map(),
		activeTabId: null,
		// The owner drives unless an agent run takes the wheel (stage 3).
		controller: "owner",
		agent: null,
		windowShown: false,
		onScreenBounds: { ...DEFAULT_ON_SCREEN },
		dialog: null,
		needsWindow: null,
		frame: null,
		frameTabId: null,
		screencastSessionId: null,
		screencastHandlers: new Set(),
		subscribers: new Set(),
		sessionUnsubs: new Map(),
		changeListeners: new Set(),
	};
}

const KEY = Symbol.for("cramsesh.browserSession");
function state(): State {
	const global = globalThis as typeof globalThis & { [KEY]?: State };
	return (global[KEY] ??= freshState());
}

// ─── Change notification (debounced ~100 ms) ────────────────────────────────

let emitTimer: ReturnType<typeof setTimeout> | null = null;
let emitPending = false;

function scheduleChanged(): void {
	// The agent's wheel listens synchronously (no debounce): a hand-back must
	// wake a waiting action at once.
	for (const listener of [...state().changeListeners]) {
		try {
			listener();
		} catch {
			/* one bad listener must not break the state change */
		}
	}
	emitPending = true;
	if (emitTimer) return;
	emitTimer = setTimeout(() => {
		emitTimer = null;
		if (!emitPending) return;
		emitPending = false;
		emit("browser-changed", {});
	}, 100);
	emitTimer.unref?.();
}

/** Test seam: emit any coalesced browser-changed immediately. */
export function flushBrowserChangedForTests(): void {
	if (emitTimer) {
		clearTimeout(emitTimer);
		emitTimer = null;
	}
	if (emitPending) {
		emitPending = false;
		emit("browser-changed", {});
	}
}

// ─── Connection lifecycle ───────────────────────────────────────────────────

function portFile(profileDir: string): string {
	return path.join(profileDir, "DevToolsActivePort");
}

/** Connect to a Chrome already holding the profile, or null. Never launches. */
async function reuse(profileDir: string): Promise<CdpConnection | null> {
	let port: number | null = null;
	try {
		port = parseDevToolsActivePort(fs.readFileSync(portFile(profileDir), "utf8"));
	} catch {
		return null;
	}
	if (port === null) return null;
	try {
		const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
		const info = (await response.json()) as { webSocketDebuggerUrl?: string };
		if (!info.webSocketDebuggerUrl) return null;
		return await connectCdp(info.webSocketDebuggerUrl);
	} catch {
		return null;
	}
}

async function launch(profileDir: string): Promise<CdpConnection> {
	const chrome = resolveChromeExecutablePath();
	if (!chrome) throw new BrowserUnavailableError();
	fs.mkdirSync(profileDir, { recursive: true });
	// A stale port file from a crashed Chrome would point at nothing.
	fs.rmSync(portFile(profileDir), { force: true });
	const { spawn } = await import("node:child_process");
	const child = spawn(chrome, chromeArgs(profileDir), { detached: true, stdio: "ignore", windowsHide: false });
	child.unref();
	const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 200));
		const conn = await reuse(profileDir);
		if (conn) return conn;
		if (child.exitCode !== null && child.exitCode !== 0) break;
	}
	throw new Error("Chrome did not start. Close any Chrome window using the Cramsesh profile and try again.");
}

class NotRunning extends Error {}

/** Connected browser: current, a reused one, or (when `start`) a new launch. */
async function connected(start: boolean): Promise<CdpConnection> {
	const s = state();
	if (s.conn?.connected) {
		await setupIfNeeded(s.conn);
		return s.conn;
	}
	if (s.starting) {
		const pending = await s.starting;
		await setupIfNeeded(pending);
		return pending;
	}
	const profileDir = browserProfileDir();
	const attempt = (async () => {
		const existing = await reuse(profileDir);
		if (existing) return existing;
		if (!start) throw new NotRunning();
		return launch(profileDir);
	})();
	s.starting = attempt;
	try {
		const conn = await attempt;
		s.conn = conn;
		await setupIfNeeded(conn);
		return conn;
	} finally {
		s.starting = undefined;
	}
}

function setupIfNeeded(conn: CdpConnection): Promise<void> {
	const s = state();
	if (s.readyFor === conn && s.ready) return s.ready;
	s.readyFor = conn;
	s.ready = setup(conn);
	return s.ready;
}

async function setup(conn: CdpConnection): Promise<void> {
	const s = state();
	// A new connection means a fresh view.
	s.tabs.clear();
	s.sessionByTarget.clear();
	s.targetBySession.clear();
	s.attachPromises.clear();
	s.activeTabId = null;
	s.windowId = undefined;
	s.windowShown = false;
	s.dialog = null;
	s.needsWindow = null;
	s.frame = null;
	s.frameTabId = null;
	s.screencastSessionId = null;
	s.screencastHandlers.clear();

	s.closeUnsub = conn.onClose(() => handleConnectionClosed(conn));
	conn.on("Target.targetCreated", (params) => { watchWindowNeeds(params); onTargetCreated(conn, params); });
	conn.on("Target.targetInfoChanged", (params) => { watchWindowNeeds(params); onTargetInfoChanged(params); });
	conn.on("Target.targetDestroyed", (params) => onTargetDestroyed(params));

	await conn.send("Target.setDiscoverTargets", { discover: true }).catch(() => {});
	await refreshTabs(conn).catch(() => {});
	await Promise.all([...s.tabs.keys()].map((id) => ensureSession(id).catch(() => null)));
	await parkWindow(conn).catch(() => {});
	scheduleChanged();
}

function handleConnectionClosed(conn: CdpConnection): void {
	const s = state();
	if (s.conn !== conn) return;
	s.conn = undefined;
	s.readyFor = undefined;
	s.ready = undefined;
	s.closeUnsub?.();
	s.closeUnsub = undefined;
	for (const unsubs of s.sessionUnsubs.values()) for (const unsub of unsubs) unsub();
	s.sessionUnsubs.clear();
	s.tabs.clear();
	s.sessionByTarget.clear();
	s.targetBySession.clear();
	s.attachPromises.clear();
	s.activeTabId = null;
	s.windowId = undefined;
	s.windowShown = false;
	s.dialog = null;
	s.needsWindow = null;
	s.frame = null;
	s.frameTabId = null;
	s.screencastSessionId = null;
	s.screencastHandlers.clear();
	s.controller = "owner";
	s.agent = null;
	scheduleChanged();
}

// ─── Targets and tabs ───────────────────────────────────────────────────────

interface TargetRecord {
	targetId: string;
	title: string;
	url: string;
	openerId?: string;
}

function stringField(source: Record<string, unknown> | undefined, name: string): string {
	const value = source?.[name];
	return typeof value === "string" ? value : "";
}

function readTarget(value: unknown): TargetRecord | null {
	if (!value || typeof value !== "object") return null;
	const info = value as Record<string, unknown>;
	if (info.type !== "page") return null;
	const url = stringField(info, "url");
	if (EXCLUDED_TAB_SCHEMES.test(url)) return null;
	const targetId = stringField(info, "targetId");
	if (!targetId) return null;
	const openerId = typeof info.openerId === "string" ? info.openerId : undefined;
	return { targetId, title: stringField(info, "title"), url, ...(openerId ? { openerId } : {}) };
}

function readTabTargets(result: unknown): TargetRecord[] {
	const infos = (result as { targetInfos?: unknown } | null)?.targetInfos;
	if (!Array.isArray(infos)) return [];
	const out: TargetRecord[] = [];
	for (const value of infos) {
		const target = readTarget(value);
		if (target) out.push(target);
	}
	return out;
}

async function refreshTabs(conn: CdpConnection): Promise<void> {
	const s = state();
	let targets: TargetRecord[] = [];
	try {
		targets = readTabTargets(await conn.send("Target.getTargets"));
	} catch {
		return;
	}
	// Keep the strip's order stable: known tabs stay where they are; new ones
	// go at the end, oldest first (Chrome lists targets newest first).
	const live = new Map(targets.map((target) => [target.targetId, target]));
	const next = new Map<string, TabRecord>();
	for (const id of s.tabs.keys()) {
		const target = live.get(id);
		if (target) next.set(id, { title: target.title, url: target.url });
	}
	for (const target of [...targets].reverse()) {
		if (!next.has(target.targetId)) next.set(target.targetId, { title: target.title, url: target.url });
	}
	// Drop sessions for targets that are gone.
	for (const id of [...s.sessionByTarget.keys()]) if (!next.has(id)) dropSession(id);
	s.tabs = next;
	if (!s.activeTabId || !s.tabs.has(s.activeTabId)) s.activeTabId = s.tabs.keys().next().value ?? null;
}

function onTargetCreated(conn: CdpConnection, params: CdpResult): void {
	const target = readTarget(params.targetInfo);
	if (!target) return;
	const s = state();
	s.tabs.set(target.targetId, { title: target.title, url: target.url });
	void ensureSession(target.targetId).catch(() => {});
	// A tab the page opened (openerId is one of ours) takes focus, like a browser.
	if (target.openerId && s.tabs.has(target.openerId)) setActive(target.targetId);
	else if (!s.activeTabId) setActive(target.targetId);
	scheduleChanged();
}

function onTargetInfoChanged(params: CdpResult): void {
	const target = readTarget(params.targetInfo);
	if (!target) return;
	const s = state();
	const existing = s.tabs.get(target.targetId);
	if (!existing) {
		s.tabs.set(target.targetId, { title: target.title, url: target.url });
	} else {
		existing.title = target.title;
		existing.url = target.url;
	}
	scheduleChanged();
}

function onTargetDestroyed(params: CdpResult): void {
	const s = state();
	const targetId = stringField(params as Record<string, unknown>, "targetId");
	if (!targetId) return;
	const wasActive = s.activeTabId === targetId;
	s.tabs.delete(targetId);
	dropSession(targetId);
	if (wasActive) {
		s.activeTabId = s.tabs.keys().next().value ?? null;
		restartScreencast();
	}
	scheduleChanged();
}

function setActive(targetId: string): void {
	const s = state();
	if (!s.tabs.has(targetId)) return;
	if (s.activeTabId === targetId) return;
	s.activeTabId = targetId;
	s.frame = null;
	s.frameTabId = null;
	restartScreencast();
	scheduleChanged();
}

// ─── Sessions ───────────────────────────────────────────────────────────────

async function ensureSession(targetId: string): Promise<string | null> {
	const s = state();
	const existing = s.sessionByTarget.get(targetId);
	if (existing) return existing;
	const inflight = s.attachPromises.get(targetId);
	if (inflight) return inflight;
	const conn = s.conn;
	if (!conn?.connected) throw new Error("The browser is not open.");
	const attempt = (async (): Promise<string | null> => {
		try {
			const result = await conn.send("Target.attachToTarget", { targetId, flatten: true });
			const sessionId = typeof result.sessionId === "string" ? result.sessionId : null;
			if (!sessionId) return null;
			s.sessionByTarget.set(targetId, sessionId);
			s.targetBySession.set(sessionId, targetId);
			const unsubs: Array<() => void> = [];
			unsubs.push(conn.on("Page.javascriptDialogOpening", (params) => onDialogOpening(targetId, params), sessionId));
			unsubs.push(conn.on("Page.javascriptDialogClosed", () => onDialogClosed(targetId), sessionId));
			// A main-frame navigation can swap the page into a new renderer, which
			// silently ends the screencast (seen live: chrome://newtab → a site).
			// Restart it on the new document so the view never freezes.
			unsubs.push(conn.on("Page.frameNavigated", (params) => {
				const frame = params.frame as { parentId?: unknown } | undefined;
				if (frame && typeof frame.parentId === "string") return;
				if (state().screencastSessionId === sessionId) restartScreencast();
			}, sessionId));
			s.sessionUnsubs.set(sessionId, unsubs);
			// Page only — never Runtime.
			await conn.send("Page.enable", {}, sessionId).catch(() => {});
			return sessionId;
		} catch {
			return null;
		} finally {
			s.attachPromises.delete(targetId);
		}
	})();
	s.attachPromises.set(targetId, attempt);
	return attempt;
}

function dropSession(targetId: string): void {
	const s = state();
	const sessionId = s.sessionByTarget.get(targetId);
	if (!sessionId) return;
	s.sessionByTarget.delete(targetId);
	s.targetBySession.delete(sessionId);
	const unsubs = s.sessionUnsubs.get(sessionId);
	if (unsubs) for (const unsub of unsubs) unsub();
	s.sessionUnsubs.delete(sessionId);
	s.attachPromises.delete(targetId);
	if (s.screencastSessionId === sessionId) {
		s.screencastSessionId = null;
		s.frameTabId = null;
		s.frame = null;
	}
	if (s.dialog?.targetId === targetId) s.dialog = null;
}

async function ensureActiveTab(conn: CdpConnection): Promise<string> {
	const s = state();
	if (s.activeTabId && s.tabs.has(s.activeTabId)) return s.activeTabId;
	await refreshTabs(conn).catch(() => {});
	if (!s.activeTabId) throw new Error("No browser tab is open.");
	return s.activeTabId;
}

async function activeSession(conn: CdpConnection): Promise<string> {
	const targetId = await ensureActiveTab(conn);
	const sessionId = await ensureSession(targetId);
	if (!sessionId) throw new Error("The browser is not open.");
	return sessionId;
}

// ─── Dialogs ────────────────────────────────────────────────────────────────

function dialogTypeOf(value: unknown): BrowserDialog["type"] {
	return value === "confirm" || value === "prompt" || value === "beforeunload" ? value : "alert";
}

function onDialogOpening(targetId: string, params: CdpResult): void {
	const s = state();
	const dialog: BrowserDialog = {
		type: dialogTypeOf(params.type),
		message: typeof params.message === "string" ? params.message : "",
	};
	if (typeof params.defaultPrompt === "string") dialog.defaultPrompt = params.defaultPrompt;
	s.dialog = { targetId, dialog };
	scheduleChanged();
}

function onDialogClosed(targetId: string): void {
	const s = state();
	if (s.dialog?.targetId === targetId) {
		s.dialog = null;
		scheduleChanged();
	}
}

// ─── When the real window is needed (passive: nothing is injected) ──────────
//
// Bot checks reject a browser that looks automated, and they spot page-side
// hooks (a wrapped navigator.credentials, a stray global). So nothing here
// touches the page: the browser's own target list (pages and cross-site
// iframes) says when a human check or a passkey prompt is on screen, and the
// real window comes up for the learner's own mouse.

export const HUMAN_CHECK_REASON = "This page wants you to prove you're human. Click the check in the real Chrome window, then hide it again.";
export const PASSKEY_REASON = "A passkey or security-key prompt needs the real Chrome window.";

/** Hosts that serve "are you human" checks (in their own frames). */
const HUMAN_CHECK_HOSTS = /^(challenges\.cloudflare\.com|(www\.)?google\.com\/recaptcha|(www\.)?recaptcha\.net|([\w-]+\.)?hcaptcha\.com|client-api\.arkoselabs\.com)/i;
/** Sign-in steps that ask for a passkey or security key. */
const PASSKEY_PAGES = /^(accounts\.google\.com\/v3\/signin\/challenge\/(pk|sk)|login\.microsoftonline\.com\/common\/fido|login\.live\.com\/.*fido)/i;

/** Why the real window is needed for a target (page or frame), else null. Pure; exported for tests. */
export function windowNeedFor(url: string, title = ""): string | null {
	const bare = url.replace(/^https?:\/\//i, "");
	if (HUMAN_CHECK_HOSTS.test(bare) || /^just a moment\.\.\.$/i.test(title.trim())) return HUMAN_CHECK_REASON;
	if (PASSKEY_PAGES.test(bare)) return PASSKEY_REASON;
	return null;
}

function watchWindowNeeds(params: CdpResult): void {
	const info = params.targetInfo as { type?: unknown; url?: unknown; title?: unknown } | undefined;
	if (!info || (info.type !== "page" && info.type !== "iframe")) return;
	const reason = windowNeedFor(typeof info.url === "string" ? info.url : "", typeof info.title === "string" ? info.title : "");
	if (reason) requireWindow(reason);
}

function requireWindow(reason: string): void {
	const s = state();
	if (s.needsWindow === reason && s.windowShown) return;
	s.needsWindow = reason;
	scheduleChanged();
	void realDriver.showWindow().catch(() => {});
}

// ─── Window parking ─────────────────────────────────────────────────────────

async function windowIdFor(conn: CdpConnection): Promise<number | undefined> {
	const s = state();
	if (s.windowId !== undefined) return s.windowId;
	const targetId = s.activeTabId;
	if (!targetId) return undefined;
	try {
		const result = await conn.send("Browser.getWindowForTarget", { targetId });
		if (typeof result.windowId === "number") {
			s.windowId = result.windowId;
			rememberOnScreenBounds(result.bounds);
			return s.windowId;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function rememberOnScreenBounds(value: unknown): void {
	if (!value || typeof value !== "object") return;
	const bounds = value as Record<string, unknown>;
	const { left, top, width, height } = bounds;
	if (typeof left !== "number" || typeof top !== "number") return;
	// Ignore an already-parked (off-screen) position.
	if (left < -1_000 || top < -1_000) return;
	const s = state();
	s.onScreenBounds = {
		left,
		top,
		width: typeof width === "number" && width >= 400 ? width : DEFAULT_ON_SCREEN.width,
		height: typeof height === "number" && height >= 300 ? height : DEFAULT_ON_SCREEN.height,
	};
}

async function parkWindow(conn: CdpConnection): Promise<void> {
	const s = state();
	const windowId = await windowIdFor(conn);
	if (windowId === undefined) return;
	await conn.send("Browser.setWindowBounds", { windowId, bounds: { ...OFF_SCREEN, windowState: "normal" } }).catch(() => {});
	s.windowShown = false;
}

// ─── Screencast ─────────────────────────────────────────────────────────────

function registerScreencastHandler(conn: CdpConnection, sessionId: string, targetId: string): void {
	const s = state();
	if (s.screencastHandlers.has(sessionId)) return;
	s.screencastHandlers.add(sessionId);
	conn.on(
		"Page.screencastFrame",
		(params) => {
			const current = state();
			if (current.screencastSessionId !== sessionId) return;
			const data = typeof params.data === "string" ? params.data : "";
			const metadata = (params.metadata ?? {}) as Record<string, unknown>;
			const width = typeof metadata.deviceWidth === "number" && metadata.deviceWidth > 0 ? Math.round(metadata.deviceWidth) : FALLBACK_VIEWPORT.width;
			const height = typeof metadata.deviceHeight === "number" && metadata.deviceHeight > 0 ? Math.round(metadata.deviceHeight) : FALLBACK_VIEWPORT.height;
			const frame: BrowserFrame = { jpeg: Buffer.from(data, "base64"), width, height };
			current.frame = frame;
			current.frameTabId = targetId;
			for (const listener of [...current.subscribers]) {
				try {
					listener(frame);
				} catch {
					/* one bad listener must not break the stream */
				}
			}
			const ackId = params.sessionId;
			if (typeof ackId === "number" || typeof ackId === "string") {
				void conn.send("Page.screencastFrameAck", { sessionId: ackId }, sessionId).catch(() => {});
			}
		},
		sessionId,
	);
}

async function startScreencast(): Promise<void> {
	const s = state();
	const conn = s.conn;
	if (!conn?.connected || s.subscribers.size === 0) return;
	const targetId = s.activeTabId;
	if (!targetId) return;
	const sessionId = await ensureSession(targetId).catch(() => null);
	if (!sessionId || s.subscribers.size === 0) return;
	if (s.screencastSessionId === sessionId) return;
	if (s.screencastSessionId) {
		const previous = s.screencastSessionId;
		s.screencastSessionId = null;
		await conn.send("Page.stopScreencast", {}, previous).catch(() => {});
	}
	s.screencastSessionId = sessionId;
	s.frameTabId = targetId;
	registerScreencastHandler(conn, sessionId, targetId);
	await conn.send("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: 1280, maxHeight: 900 }, sessionId).catch(() => {});
}

function stopScreencast(): void {
	const s = state();
	const sessionId = s.screencastSessionId;
	s.screencastSessionId = null;
	s.frameTabId = null;
	if (!sessionId) return;
	const conn = s.conn;
	if (conn?.connected) void conn.send("Page.stopScreencast", {}, sessionId).catch(() => {});
}

/** Restarts run one at a time: rapid tab switches or navigations must not
 *  interleave stop/start and leave the view on a stale tab. */
let screencastChain: Promise<void> = Promise.resolve();

function restartScreencast(): void {
	const s = state();
	if (s.subscribers.size === 0) return;
	screencastChain = screencastChain.then(async () => {
		const conn = s.conn;
		if (!conn?.connected || s.subscribers.size === 0) return;
		const previous = s.screencastSessionId;
		s.screencastSessionId = null;
		s.frameTabId = null;
		if (previous) await conn.send("Page.stopScreencast", {}, previous).catch(() => {});
		await startScreencast();
	}).catch(() => {});
}

// ─── Input ──────────────────────────────────────────────────────────────────

function buttonMask(type: "down" | "up" | "move", button: "left" | "middle" | "right" | "none"): number {
	if (type !== "down") return 0;
	if (button === "left") return 1;
	if (button === "right") return 2;
	if (button === "middle") return 4;
	return 0;
}

function pointerPosition(fractionX: number, fractionY: number): { x: number; y: number } {
	const frame = state().frame;
	const width = frame?.width ?? FALLBACK_VIEWPORT.width;
	const height = frame?.height ?? FALLBACK_VIEWPORT.height;
	return { x: Math.max(0, Math.round(fractionX * width)), y: Math.max(0, Math.round(fractionY * height)) };
}

// ─── The real driver ────────────────────────────────────────────────────────

const realDriver: BrowserDriver = {
	async status() {
		const available = resolveChromeExecutablePath() !== null;
		let conn: CdpConnection | undefined;
		try {
			conn = await connected(false);
		} catch {
			conn = undefined;
		}
		const s = state();
		if (!conn?.connected) {
			return { available, open: false, tabs: [], controller: s.controller, windowShown: false, dialog: null, needsWindow: null, agent: s.agent };
		}
		await refreshTabs(conn).catch(() => {});
		const tabs: BrowserTab[] = [...s.tabs.entries()].map(([id, tab]) => ({
			id,
			title: tab.title,
			url: tab.url,
			active: id === s.activeTabId,
		}));
		return {
			available,
			open: true,
			tabs,
			controller: s.controller,
			windowShown: s.windowShown,
			dialog: s.dialog?.dialog ?? null,
			needsWindow: s.needsWindow,
			agent: s.agent,
		};
	},

	async open(url) {
		const conn = await connected(true);
		const s = state();
		await refreshTabs(conn).catch(() => {});
		let activeId = s.activeTabId;
		if (!activeId) {
			const created = await conn.send("Target.createTarget", { url: "about:blank" }).catch(() => null);
			const targetId = created && typeof created.targetId === "string" ? created.targetId : null;
			if (targetId) {
				s.tabs.set(targetId, { title: "", url: "about:blank" });
				s.activeTabId = targetId;
				activeId = targetId;
				await ensureSession(targetId).catch(() => null);
			}
		}
		if (url && activeId) {
			const sessionId = await ensureSession(activeId).catch(() => null);
			const active = s.tabs.get(activeId);
			if (sessionId) {
				if (BLANK_TAB_URL.test(active?.url ?? "")) {
					await conn.send("Page.navigate", { url }, sessionId).catch(() => {});
					if (active) active.url = url;
				} else {
					const created = await conn.send("Target.createTarget", { url }).catch(() => null);
					const targetId = created && typeof created.targetId === "string" ? created.targetId : null;
					if (targetId) {
						s.tabs.set(targetId, { title: "", url });
						await ensureSession(targetId).catch(() => null);
						await conn.send("Target.activateTarget", { targetId }).catch(() => {});
						setActive(targetId);
					}
				}
			}
		}
		if (s.activeTabId) await conn.send("Target.activateTarget", { targetId: s.activeTabId }).catch(() => {});
		if (s.subscribers.size > 0 && !s.screencastSessionId) void startScreencast();
		scheduleChanged();
	},

	async close() {
		const s = state();
		const conn = s.conn;
		if (!conn?.connected) return;
		await conn.send("Browser.close").catch(() => {});
		handleConnectionClosed(conn);
		scheduleChanged();
	},

	subscribeFrames(onFrame) {
		const s = state();
		s.subscribers.add(onFrame);
		if (s.frame) {
			const latest = s.frame;
			try {
				onFrame(latest);
			} catch {
				/* subscriber error is its own problem */
			}
		}
		if (s.subscribers.size === 1 || !s.screencastSessionId) void startScreencast();
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			const current = state();
			current.subscribers.delete(onFrame);
			if (current.subscribers.size === 0) stopScreencast();
		};
	},

	async input(event) {
		const s = state();
		const conn = s.conn;
		if (!conn?.connected) throw new Error("The browser is not open.");
		// While the agent drives, only a press or a key takes over ("Click in
		// the page to take over"); moving or scrolling over the live view only
		// watches, and never reaches the agent's page.
		const takesOver = event.kind === "text" || ((event.kind === "mouse" || event.kind === "key") && event.type === "down");
		if (s.controller === "agent" && !takesOver) return;
		const sessionId = await activeSession(conn);
		switch (event.kind) {
			case "mouse": {
				const { x, y } = pointerPosition(event.x, event.y);
				const type = event.type === "down" ? "mousePressed" : event.type === "up" ? "mouseReleased" : "mouseMoved";
				await conn.send(
					"Input.dispatchMouseEvent",
					{ type, x, y, button: event.button, clickCount: event.clickCount, modifiers: event.modifiers, buttons: buttonMask(event.type, event.button) },
					sessionId,
				);
				break;
			}
			case "wheel": {
				const { x, y } = pointerPosition(event.x, event.y);
				await conn.send(
					"Input.dispatchMouseEvent",
					{ type: "mouseWheel", x, y, deltaX: event.deltaX, deltaY: event.deltaY, modifiers: event.modifiers },
					sessionId,
				);
				break;
			}
			case "key": {
				const params: Record<string, unknown> = {
					type: event.type === "up" ? "keyUp" : event.text ? "keyDown" : "rawKeyDown",
					key: event.key,
					code: event.code,
					modifiers: event.modifiers,
				};
				if (event.type === "down" && event.text !== undefined) params.text = event.text;
				const virtualKey = windowsVirtualKeyCodeFor(event.key) ?? windowsVirtualKeyCodeFor(event.code);
				if (virtualKey !== undefined) params.windowsVirtualKeyCode = virtualKey;
				await conn.send("Input.dispatchKeyEvent", params, sessionId);
				break;
			}
			case "text":
				await conn.send("Input.insertText", { text: event.text }, sessionId);
				break;
		}
		if (s.controller !== "owner") {
			s.controller = "owner";
			scheduleChanged();
		}
	},

	async navigate(url) {
		const conn = await connected(true);
		const sessionId = await activeSession(conn);
		await conn.send("Page.navigate", { url }, sessionId);
		scheduleChanged();
	},

	async back() {
		const conn = await connected(true);
		const sessionId = await activeSession(conn);
		const history = await conn.send("Page.getNavigationHistory", {}, sessionId);
		const index = typeof history.currentIndex === "number" ? history.currentIndex : 0;
		const entries = Array.isArray(history.entries) ? history.entries : [];
		const entry = entries[index - 1] as { id?: unknown } | undefined;
		if (entry && typeof entry.id === "number") await conn.send("Page.navigateToHistoryEntry", { entryId: entry.id }, sessionId);
		scheduleChanged();
	},

	async forward() {
		const conn = await connected(true);
		const sessionId = await activeSession(conn);
		const history = await conn.send("Page.getNavigationHistory", {}, sessionId);
		const index = typeof history.currentIndex === "number" ? history.currentIndex : 0;
		const entries = Array.isArray(history.entries) ? history.entries : [];
		const entry = entries[index + 1] as { id?: unknown } | undefined;
		if (entry && typeof entry.id === "number") await conn.send("Page.navigateToHistoryEntry", { entryId: entry.id }, sessionId);
		scheduleChanged();
	},

	async reload() {
		const conn = await connected(true);
		const sessionId = await activeSession(conn);
		await conn.send("Page.reload", {}, sessionId);
	},

	async newTab(url) {
		const conn = await connected(true);
		const s = state();
		// The owner's own "+" opens Chrome's normal new-tab page.
		const targetUrl = url ?? "chrome://newtab/";
		const created = await conn.send("Target.createTarget", { url: targetUrl });
		const targetId = typeof created.targetId === "string" ? created.targetId : null;
		if (!targetId) return;
		s.tabs.set(targetId, { title: "", url: targetUrl });
		await ensureSession(targetId).catch(() => null);
		await conn.send("Target.activateTarget", { targetId }).catch(() => {});
		setActive(targetId);
	},

	async activateTab(id) {
		const conn = await connected(true);
		const s = state();
		if (!s.tabs.has(id)) await refreshTabs(conn).catch(() => {});
		if (!s.tabs.has(id)) throw new Error("That tab is no longer open.");
		await conn.send("Target.activateTarget", { targetId: id }).catch(() => {});
		setActive(id);
	},

	async closeTab(id) {
		const conn = await connected(true);
		const s = state();
		const wasActive = s.activeTabId === id;
		await conn.send("Target.closeTarget", { targetId: id }).catch(() => {});
		s.tabs.delete(id);
		dropSession(id);
		if (wasActive) {
			s.activeTabId = s.tabs.keys().next().value ?? null;
			restartScreencast();
		}
		scheduleChanged();
	},

	setController(controller) {
		const s = state();
		if (s.controller === controller) return;
		s.controller = controller;
		scheduleChanged();
	},

	async showWindow() {
		const conn = await connected(true);
		const s = state();
		const windowId = await windowIdFor(conn);
		if (windowId !== undefined) {
			await conn.send("Browser.setWindowBounds", { windowId, bounds: { ...s.onScreenBounds, windowState: "normal" } }).catch(() => {});
		}
		if (s.activeTabId) await conn.send("Target.activateTarget", { targetId: s.activeTabId }).catch(() => {});
		s.windowShown = true;
		scheduleChanged();
	},

	async hideWindow() {
		const conn = await connected(true);
		const s = state();
		const windowId = await windowIdFor(conn);
		if (windowId !== undefined) {
			await conn.send("Browser.setWindowBounds", { windowId, bounds: { ...OFF_SCREEN, windowState: "normal" } }).catch(() => {});
		}
		s.windowShown = false;
		s.needsWindow = null;
		scheduleChanged();
	},

	async answerDialog(accept, promptText) {
		const s = state();
		const conn = s.conn;
		if (!conn?.connected) throw new Error("The browser is not open.");
		const pending = s.dialog;
		if (!pending) return;
		const sessionId = await ensureSession(pending.targetId).catch(() => null);
		if (!sessionId) return;
		const params: Record<string, unknown> = { accept };
		if (promptText !== undefined) params.promptText = promptText;
		await conn.send("Page.handleJavaScriptDialog", params, sessionId);
		if (s.dialog?.targetId === pending.targetId) s.dialog = null;
		scheduleChanged();
	},
};

// ─── Seams ──────────────────────────────────────────────────────────────────

let driverOverride: BrowserDriver | null = null;

/** Test seam: replace the real Chrome with a fake; null restores it. */
export function setBrowserDriverForTests(driver: BrowserDriver | null): void {
	driverOverride = driver;
}

export function browserDriver(): BrowserDriver {
	return driverOverride ?? realDriver;
}

// ─── The browsing agent's access (stage 3) ──────────────────────────────────

/** The live CDP connection, or null when the browser is not open. */
export function agentConnection(): CdpConnection | null {
	const s = state();
	return s.conn?.connected ? s.conn : null;
}

/** Who holds the wheel right now. */
export function agentController(): BrowserController {
	return state().controller;
}

/** The active agent run, or null. */
export function agentState(): BrowserAgentState | null {
	return state().agent;
}

/** Replace the agent run state (null clears it) and notify everyone. */
export function setAgentState(next: BrowserAgentState | null): void {
	state().agent = next;
	scheduleChanged();
}

/** Observe state changes synchronously (the agent waits on the wheel). */
export function subscribeBrowserState(listener: () => void): () => void {
	const listeners = state().changeListeners;
	listeners.add(listener);
	let active = true;
	return () => {
		if (!active) return;
		active = false;
		listeners.delete(listener);
	};
}

/** The active tab's connection and attached session, or null when closed. */
export async function agentTabSession(): Promise<{ conn: CdpConnection; targetId: string; sessionId: string } | null> {
	const s = state();
	const conn = s.conn;
	if (!conn?.connected) return null;
	try {
		const targetId = await ensureActiveTab(conn);
		const sessionId = await ensureSession(targetId);
		return sessionId ? { conn, targetId, sessionId } : null;
	} catch {
		return null;
	}
}

/** Every tab that currently has an attached CDP session. */
export function agentAttachedSessions(): Array<{ targetId: string; sessionId: string }> {
	return [...state().sessionByTarget.entries()].map(([targetId, sessionId]) => ({ targetId, sessionId }));
}

/**
 * Test seam: drive the REAL driver logic against a fake CDP connection, so
 * tab/input/screencast/dialog handling is exercised without Chrome.
 */
export function setBrowserConnectionForTests(conn: CdpConnection | null): void {
	const s = state();
	s.conn = conn ?? undefined;
	s.readyFor = undefined;
	s.ready = undefined;
}

/** Test seam: forget all browser state (connection, tabs, timers, subscribers). */
export function resetBrowserForTests(): void {
	const s = state();
	if (emitTimer) {
		clearTimeout(emitTimer);
		emitTimer = null;
	}
	emitPending = false;
	if (s.closeUnsub) s.closeUnsub();
	for (const unsubs of s.sessionUnsubs.values()) for (const unsub of unsubs) unsub();
	s.tabs.clear();
	s.sessionByTarget.clear();
	s.targetBySession.clear();
	s.attachPromises.clear();
	s.sessionUnsubs.clear();
	s.subscribers.clear();
	s.screencastHandlers.clear();
	Object.assign(s, freshState());
}