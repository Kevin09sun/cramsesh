/**
 * The owner's own browser (browser agent, stage 1): ONE system Chrome with a
 * Cramsesh-owned persistent profile, so class sites and Google accounts stay
 * signed in between uses. Never the owner's everyday Chrome profile.
 *
 * - The profile lives in the OS's local app-data folder, never inside the
 *   data folder: data/ is OneDrive-synced and pushed to GitHub, and the
 *   profile holds login cookies. A path inside data/ is refused.
 * - Chrome is SPAWNED (not puppeteer.launch) so it carries no automation
 *   switches, with --remote-debugging-port=0: Chrome picks a free loopback
 *   port and writes it to <profile>/DevToolsActivePort, which we read and
 *   connect to with puppeteer.connect.
 * - A Chrome left open by an earlier server run is REUSED through that same
 *   port file — a server restart (updates relaunch it) never strands the
 *   owner's window or starts a second Chrome on the same profile. The window
 *   is the owner's to close; the server never kills it on exit.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Browser } from "puppeteer-core";
import { PATHS } from "../../config.ts";
import { resolveChromeExecutablePath } from "../agent/subagents/headless.ts";
import type { BrowserStatus } from "../core/browser.ts";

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
	let dir: string;
	if (env.LH_BROWSER_PROFILE_DIR) dir = path.resolve(env.LH_BROWSER_PROFILE_DIR);
	else if (platform === "win32") dir = path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Cramsesh", "browser-profile");
	else if (platform === "darwin") dir = path.join(home, "Library", "Application Support", "Cramsesh", "browser-profile");
	else dir = path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "cramsesh", "browser-profile");
	if (isInsideDir(dir, dataDir, platform)) {
		throw new Error("The browser profile must not live inside the data folder (it is synced and holds login cookies).");
	}
	return dir;
}

/** The Chrome command line. No automation switches, by design. */
export function chromeArgs(profileDir: string, url?: string): string[] {
	return [
		`--user-data-dir=${profileDir}`,
		"--remote-debugging-port=0",
		"--no-first-run",
		"--no-default-browser-check",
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

// ─── The driver ─────────────────────────────────────────────────────────────

export interface BrowserDriver {
	status(): Promise<BrowserStatus>;
	/** Start (or reuse) the browser and show `url` (or just the window). */
	open(url?: string): Promise<void>;
	/** Close the browser gracefully if it is open. */
	close(): Promise<void>;
}

const LAUNCH_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 1_500;
const NAV_TIMEOUT_MS = 30_000;

interface State {
	browser?: Browser;
	/** In-flight connect/launch, so concurrent opens share one Chrome. */
	starting?: Promise<Browser>;
}
const KEY = Symbol.for("cramsesh.browserSession");
function state(): State {
	const global = globalThis as typeof globalThis & { [KEY]?: State };
	return global[KEY] ??= {};
}

function portFile(profileDir: string): string {
	return path.join(profileDir, "DevToolsActivePort");
}

/** Connect to a Chrome already holding the profile, or null. Never launches. */
async function reuse(profileDir: string): Promise<Browser | null> {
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
		const puppeteer = (await import("puppeteer-core")).default;
		return await puppeteer.connect({ browserWSEndpoint: info.webSocketDebuggerUrl, defaultViewport: null });
	} catch {
		return null;
	}
}

async function launch(profileDir: string, url?: string): Promise<Browser> {
	const chrome = resolveChromeExecutablePath();
	if (!chrome) throw new BrowserUnavailableError();
	fs.mkdirSync(profileDir, { recursive: true });
	// A stale port file from a crashed Chrome would point at nothing.
	fs.rmSync(portFile(profileDir), { force: true });
	const { spawn } = await import("node:child_process");
	const child = spawn(chrome, chromeArgs(profileDir, url), { detached: true, stdio: "ignore", windowsHide: false });
	child.unref();
	const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 200));
		const browser = await reuse(profileDir);
		if (browser) return browser;
		if (child.exitCode !== null && child.exitCode !== 0) break;
	}
	throw new Error("Chrome did not start. Close any Chrome window using the Cramsesh profile and try again.");
}

export class BrowserUnavailableError extends Error {
	constructor() {
		super("Google Chrome was not found. Install Chrome (or set CHROME_PATH) to use the browser.");
	}
}

/** Connected browser: current, a reused one, or (when `start`) a new launch. */
async function connected(start: boolean, url?: string): Promise<{ browser: Browser; launched: boolean } | null> {
	const s = state();
	if (s.browser?.connected) return { browser: s.browser, launched: false };
	if (s.starting) return { browser: await s.starting, launched: false };
	const profileDir = browserProfileDir();
	let launched = false;
	const attempt = (async () => {
		const existing = await reuse(profileDir);
		if (existing) return existing;
		if (!start) throw new NotRunning();
		launched = true;
		return launch(profileDir, url);
	})();
	s.starting = attempt;
	try {
		const browser = await attempt;
		s.browser = browser;
		browser.once("disconnected", () => {
			if (state().browser === browser) state().browser = undefined;
		});
		return { browser, launched };
	} catch (error) {
		if (error instanceof NotRunning) return null;
		throw error;
	} finally {
		s.starting = undefined;
	}
}
class NotRunning extends Error {}

const realDriver: BrowserDriver = {
	async status() {
		const available = resolveChromeExecutablePath() !== null;
		const s = state();
		if (s.browser?.connected) return { available, open: true };
		try {
			return { available, open: (await connected(false)) !== null };
		} catch {
			return { available, open: false };
		}
	},
	async open(url) {
		const result = await connected(true, url);
		if (!result) return;
		// A fresh launch already opened `url` from its command line.
		if (result.launched) return;
		const pages = (await result.browser.pages()).filter((p) => !p.isClosed());
		let page = url ? pages.find((p) => /^(about:blank|chrome:\/\/new-tab-page\/?)$/.test(p.url())) : pages.at(-1);
		page ??= await result.browser.newPage();
		await page.bringToFront();
		if (url) await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS }).catch(() => {});
	},
	async close() {
		const result = await connected(false);
		if (!result) return;
		await result.browser.close().catch(() => {});
		state().browser = undefined;
	},
};

let driverOverride: BrowserDriver | null = null;

/** Test seam: replace the real Chrome with a fake; null restores it. */
export function setBrowserDriverForTests(driver: BrowserDriver | null): void {
	driverOverride = driver;
}

export function browserDriver(): BrowserDriver {
	return driverOverride ?? realDriver;
}
