import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { BrowserStatus } from "../src/core/browser.ts";
import type { CdpConnection, CdpParams, CdpResult } from "../src/server/cdp-client.ts";
import type { BrowserDriver } from "../src/server/browser-session.ts";

const testData = mkdtempSync(join(tmpdir(), "lh-browser-data-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true }));

const { normalizeBrowserUrl, sanitizeBrowserSettings, STARTING_PLACES_MAX } = await import("../src/core/browser.ts");
const { sanitizeUserSettings } = await import("../src/core/settings.ts");
const { parseBrowserSettingsBody } = await import("../src/server/settings-body.ts");
const {
	browserProfileDir,
	chromeArgs,
	HUMAN_CHECK_REASON,
	PASSKEY_REASON,
	windowNeedFor,
	isInsideDir,
	parseDevToolsActivePort,
	setBrowserDriverForTests,
	setBrowserConnectionForTests,
	resetBrowserForTests,
	flushBrowserChangedForTests,
	browserDriver,
	windowsVirtualKeyCodeFor,
} = await import("../src/server/browser-session.ts");
const { subscribe } = await import("../src/core/events.ts");
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const openRoute = await import("../app/api/browser/open/route.ts");
const closeRoute = await import("../app/api/browser/close/route.ts");
const statusRoute = await import("../app/api/browser/route.ts");

// ─── Pure pieces ────────────────────────────────────────────────────────────

test("the profile lives in local app data, never inside the synced data folder", () => {
	const home = "C:\\Users\\owner";
	assert.equal(
		browserProfileDir({ LOCALAPPDATA: "C:\\Users\\owner\\AppData\\Local" }, "win32", home, "C:\\Users\\owner\\OneDrive\\repo\\data"),
		join("C:\\Users\\owner\\AppData\\Local", "Cramsesh", "browser-profile"),
	);
	assert.equal(browserProfileDir({}, "darwin", "/Users/o", "/repo/data"), join("/Users/o", "Library", "Application Support", "Cramsesh", "browser-profile"));
	assert.equal(browserProfileDir({ XDG_DATA_HOME: "/x" }, "linux", "/home/o", "/repo/data"), join("/x", "cramsesh", "browser-profile"));
	assert.throws(() => browserProfileDir({ LH_BROWSER_PROFILE_DIR: join(testData, "profile") }), /must not live inside the data folder/);
	assert.throws(() => browserProfileDir({ LH_BROWSER_PROFILE_DIR: testData }), /must not live inside the data folder/);
});

test("isInsideDir ignores case on Windows and rejects siblings", () => {
	assert.equal(isInsideDir("C:\\A\\Data\\x", "c:\\a\\data", "win32"), process.platform === "win32");
	assert.equal(isInsideDir(join(testData, "..", "other"), testData), false);
	assert.equal(isInsideDir(join(testData, "sub"), testData), true);
});

test("Chrome starts parked-rendering flags before the URL, no automation switches, webdriver off", () => {
	const args = chromeArgs("P", "https://canvas.example/");
	assert.deepEqual(args, [
		"--user-data-dir=P",
		"--remote-debugging-port=0",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-backgrounding-occluded-windows",
		"--disable-renderer-backgrounding",
		"--disable-background-timer-throttling",
		"--disable-blink-features=AutomationControlled",
		"https://canvas.example/",
	]);
	assert.ok(!args.some((a) => a.includes("enable-automation") || a.includes("headless")));
	assert.deepEqual(chromeArgs("P"), args.slice(0, 8));
});

test("DevToolsActivePort parsing", () => {
	assert.equal(parseDevToolsActivePort("53219\n/devtools/browser/abc\n"), 53219);
	assert.equal(parseDevToolsActivePort("53219\r\n/x"), 53219);
	assert.equal(parseDevToolsActivePort(""), null);
	assert.equal(parseDevToolsActivePort("0\n"), null);
	assert.equal(parseDevToolsActivePort("70000\n"), null);
	assert.equal(parseDevToolsActivePort("abc\n"), null);
});

test("key mapping covers Enter, arrows, letters and digits", () => {
	assert.equal(windowsVirtualKeyCodeFor("Enter"), 13);
	assert.equal(windowsVirtualKeyCodeFor("ArrowLeft"), 37);
	assert.equal(windowsVirtualKeyCodeFor("Backspace"), 8);
	assert.equal(windowsVirtualKeyCodeFor("a"), 65);
	assert.equal(windowsVirtualKeyCodeFor("KeyZ"), 90);
	assert.equal(windowsVirtualKeyCodeFor("7"), 55);
	assert.equal(windowsVirtualKeyCodeFor("Digit0"), 48);
	assert.equal(windowsVirtualKeyCodeFor("F13"), undefined);
});

test("browser URLs: http(s) only, no credentials, normalized", () => {
	assert.equal(normalizeBrowserUrl(" https://canvas.example "), "https://canvas.example/");
	assert.equal(normalizeBrowserUrl("http://nelson.example/a"), "http://nelson.example/a");
	for (const bad of ["javascript:alert(1)", "file:///C:/x", "https://u:p@x.example", "", "not a url", 5, "https://" + "a".repeat(2050)]) {
		assert.equal(normalizeBrowserUrl(bad), null, String(bad).slice(0, 40));
	}
});

test("browser settings: strict on write, lenient on read", () => {
	assert.deepEqual(parseBrowserSettingsBody({}), { ok: true, settings: {} });
	assert.deepEqual(
		parseBrowserSettingsBody({ startingPlaces: [{ name: " Canvas ", url: "https://canvas.example" }] }),
		{ ok: true, settings: { startingPlaces: [{ name: "Canvas", url: "https://canvas.example/" }] } },
	);
	assert.equal(parseBrowserSettingsBody({ startingPlaces: "x" }).ok, false);
	assert.equal(parseBrowserSettingsBody({ startingPlaces: [{ name: "", url: "https://a.example" }] }).ok, false);
	assert.equal(parseBrowserSettingsBody({ startingPlaces: [{ name: "A", url: "file:///x" }] }).ok, false);
	const many = Array.from({ length: STARTING_PLACES_MAX + 1 }, (_, i) => ({ name: `P${i}`, url: "https://a.example" }));
	assert.equal(parseBrowserSettingsBody({ startingPlaces: many }).ok, false);

	assert.deepEqual(
		sanitizeBrowserSettings({ startingPlaces: [{ name: "A", url: "https://a.example" }, { name: "B", url: "ftp://b" }, null] }),
		{ startingPlaces: [{ name: "A", url: "https://a.example/" }] },
	);
	assert.deepEqual(sanitizeUserSettings({ version: 1, browser: "junk" })?.browser, {});
});

test("PUT /api/settings/browser stores the places", async () => {
	const response = await PUT(
		new Request("http://test/api/settings/browser", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ startingPlaces: [{ name: "Schoology", url: "https://app.schoology.com" }] }),
		}),
		{ params: Promise.resolve({ section: "browser" }) },
	);
	assert.equal(response.status, 200);
	const body = await response.json() as { settings: { browser?: unknown } };
	assert.deepEqual(body.settings.browser, { startingPlaces: [{ name: "Schoology", url: "https://app.schoology.com/" }] });
});

// ─── Routes (fake high-level driver) ────────────────────────────────────────

function fullStatus(open: boolean): BrowserStatus {
	return { available: true, open, tabs: [], controller: "agent", windowShown: false, dialog: null, needsWindow: null, agent: null };
}

function fakeDriver() {
	const calls: string[] = [];
	let open = false;
	const driver: BrowserDriver = {
		async status() { return fullStatus(open); },
		async open(url) { calls.push(`open ${url ?? ""}`); open = true; },
		async close() { calls.push("close"); open = false; },
		subscribeFrames() { return () => {}; },
		async input() {},
		async navigate() {},
		async back() {},
		async forward() {},
		async reload() {},
		async newTab() {},
		async activateTab() {},
		async closeTab() {},
		setController() {},
		async showWindow() {},
		async hideWindow() {},
		async answerDialog() {},
	};
	setBrowserDriverForTests(driver);
	return calls;
}
after(() => setBrowserDriverForTests(null));

const trusted = (path: string, body: unknown) => new Request(`http://localhost:3000${path}`, {
	method: "POST",
	headers: { "Content-Type": "application/json", origin: "http://localhost:3000", "sec-fetch-site": "same-origin" },
	body: JSON.stringify(body),
});

test("browser routes: open, close and status", async () => {
	const calls = fakeDriver();
	let response = await openRoute.POST(trusted("/api/browser/open", { url: "https://canvas.example" }));
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), fullStatus(true));
	assert.deepEqual(await (await statusRoute.GET(new Request("http://localhost:3000/api/browser", { headers: { "sec-fetch-site": "same-origin" } }))).json(), fullStatus(true));
	response = await closeRoute.POST(trusted("/api/browser/close", {}));
	assert.deepEqual(await response.json(), fullStatus(false));
	assert.deepEqual(calls, ["open https://canvas.example/", "close"]);
});

test("browser routes refuse cross-site requests and bad addresses", async () => {
	const calls = fakeDriver();
	const crossSite = new Request("http://localhost:3000/api/browser/open", {
		method: "POST",
		headers: { "Content-Type": "application/json", origin: "https://evil.example" },
		body: "{}",
	});
	assert.equal((await openRoute.POST(crossSite)).status, 403);
	assert.equal((await closeRoute.POST(new Request("http://localhost:3000/api/browser/close", { method: "POST" }))).status, 403);
	assert.equal((await openRoute.POST(trusted("/api/browser/open", { url: "javascript:alert(1)" }))).status, 400);
	assert.equal((await openRoute.POST(trusted("/api/browser/open", { url: "file:///C:/Windows" }))).status, 400);
	assert.deepEqual(calls, []);
});

// ─── The real driver against a fake CDP connection ──────────────────────────

class FakeConnection implements CdpConnection {
	connected = true;
	sent: Array<{ method: string; params: CdpParams; sessionId?: string }> = [];
	targets: Array<Record<string, unknown>> = [];
	sessions = new Map<string, string>();
	history: { currentIndex: number; entries: Array<{ id: number; url: string }> } = {
		currentIndex: 1,
		entries: [{ id: 10, url: "https://a.example/" }, { id: 11, url: "https://b.example/" }, { id: 12, url: "https://c.example/" }],
	};
	windowId = 1;
	windowBounds: Record<string, unknown> = { left: 80, top: 60, width: 1280, height: 900 };
	private handlers: Array<{ method: string; sessionId?: string; handler: (params: CdpResult, sessionId?: string) => void }> = [];
	private closeHandlers = new Set<() => void>();
	private nextSession = 0;

	async send(method: string, params: CdpParams = {}, sessionId?: string): Promise<CdpResult> {
		if (method === "Runtime.enable") throw new Error("Runtime.enable must never be sent");
		this.sent.push({ method, params, ...(sessionId ? { sessionId } : {}) });
		switch (method) {
			case "Target.getTargets":
				// Chrome lists targets newest first.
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
			case "Target.closeTarget": {
				const targetId = String(params.targetId);
				this.targets = this.targets.filter((target) => target.targetId !== targetId);
				this.sessions.delete(targetId);
				return { success: true };
			}
			case "Browser.getWindowForTarget":
				return { windowId: this.windowId, bounds: this.windowBounds };
			case "Page.getNavigationHistory":
				return { currentIndex: this.history.currentIndex, entries: this.history.entries };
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

	emitEvent(method: string, params: CdpResult = {}, sessionId?: string): void {
		for (const subscription of [...this.handlers]) {
			if (subscription.method !== method) continue;
			if (subscription.sessionId !== undefined && subscription.sessionId !== sessionId) continue;
			subscription.handler(params, sessionId);
		}
	}

	sessionFor(targetId: string): string | undefined {
		return this.sessions.get(targetId);
	}

	methods(): string[] {
		return this.sent.map((entry) => entry.method);
	}

	sentOf(method: string): Array<{ method: string; params: CdpParams; sessionId?: string }> {
		return this.sent.filter((entry) => entry.method === method);
	}
}

function pageTarget(id: string, title: string, url: string): Record<string, unknown> {
	return { targetId: id, type: "page", title, url };
}

function makeConnection(targets: Array<Record<string, unknown>> = [pageTarget("t1", "One", "https://one.example/")]): FakeConnection {
	const connection = new FakeConnection();
	connection.targets = targets;
	return connection;
}

async function prepare(connection: FakeConnection): Promise<void> {
	setBrowserDriverForTests(null);
	resetBrowserForTests();
	setBrowserConnectionForTests(connection);
}

function settle(ms = 10): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertNoRuntimeEnable(connection: FakeConnection): void {
	assert.ok(!connection.methods().includes("Runtime.enable"), "Runtime.enable must never be sent");
}

test("status lists page tabs, filters extension/devtools/service workers, full state", async () => {
	const connection = makeConnection([
		pageTarget("t1", "Canvas", "https://canvas.example/"),
		pageTarget("t2", "Ext", "chrome-extension://abc/panel.html"),
		pageTarget("t3", "Dev", "devtools://devtools/bundled/inspector.html"),
		{ targetId: "t4", type: "service_worker", title: "", url: "https://sw.example/" },
	]);
	await prepare(connection);
	const status = await browserDriver().status();
	assert.equal(typeof status.available, "boolean");
	assert.equal(status.open, true);
	assert.deepEqual(status.tabs, [{ id: "t1", title: "Canvas", url: "https://canvas.example/", active: true }]);
	assert.equal(status.controller, "owner");
	assert.equal(status.windowShown, false);
	assert.equal(status.dialog, null);
	assert.equal(status.needsWindow, null);
	assertNoRuntimeEnable(connection);
});

test("open parks the window off-screen and navigates a blank active tab", async () => {
	const connection = makeConnection([pageTarget("t1", "New Tab", "chrome://newtab/")]);
	await prepare(connection);
	await browserDriver().open("https://canvas.example/unit4");
	const parked = connection.sentOf("Browser.setWindowBounds").at(-1);
	assert.deepEqual(parked?.params, { windowId: 1, bounds: { left: -32000, top: -32000, width: 1280, height: 900, windowState: "normal" } });
	assert.deepEqual(connection.sentOf("Page.navigate").at(-1)?.params, { url: "https://canvas.example/unit4" });
	assert.equal(connection.sentOf("Target.createTarget").length, 0);
	const status = await browserDriver().status();
	assert.equal(status.tabs.length, 1);
	assertNoRuntimeEnable(connection);
});

test("open on a non-blank tab creates a new tab and follows it", async () => {
	const connection = makeConnection([pageTarget("t1", "Canvas", "https://canvas.example/")]);
	await prepare(connection);
	await browserDriver().open("https://drive.example/file");
	const created = connection.sentOf("Target.createTarget").at(-1);
	assert.deepEqual(created?.params, { url: "https://drive.example/file" });
	const status = await browserDriver().status();
	assert.equal(status.tabs.length, 2);
	assert.deepEqual(status.tabs.find((tab) => tab.url === "https://drive.example/file"), {
		id: status.tabs[1]?.id,
		title: "",
		url: "https://drive.example/file",
		active: true,
	});
	assertNoRuntimeEnable(connection);
});

test("input maps coordinates to the latest frame and key events to CDP", async () => {
	const connection = makeConnection([pageTarget("t1", "A", "https://a.example/")]);
	await prepare(connection);
	const driver = browserDriver();
	await driver.open();
	const changes: string[] = [];
	const unsubscribe = subscribe((event) => {
		if (event.type === "browser-changed") changes.push(event.type);
	});
	const off = driver.subscribeFrames(() => {});
	await settle();
	const sessionId = connection.sentOf("Page.startScreencast").at(-1)?.sessionId;
	assert.ok(sessionId, "screencast started on the active tab's session");
	connection.emitEvent(
		"Page.screencastFrame",
		{ data: Buffer.from("frame").toString("base64"), metadata: { deviceWidth: 800, deviceHeight: 600 }, sessionId: 7 },
		sessionId,
	);

	driver.setController("agent");
	// Watching while the agent drives: moving, scrolling, a stray release or key-up neither reach the page nor take over.
	await driver.input({ kind: "mouse", type: "move", x: 0.5, y: 0.25, button: "none", clickCount: 0, modifiers: 0 });
	await driver.input({ kind: "wheel", x: 0.5, y: 0.5, deltaX: 0, deltaY: 120, modifiers: 0 });
	await driver.input({ kind: "mouse", type: "up", x: 0.5, y: 0.25, button: "left", clickCount: 1, modifiers: 0 });
	await driver.input({ kind: "key", type: "up", key: "a", code: "KeyA", modifiers: 0 });
	assert.equal(connection.sentOf("Input.dispatchMouseEvent").length + connection.sentOf("Input.dispatchKeyEvent").length, 0, "nothing reached the agent's page");
	assert.equal((await driver.status()).controller, "agent", "hovering or scrolling over the live view does not take over");

	await driver.input({ kind: "mouse", type: "down", x: 0.5, y: 0.25, button: "left", clickCount: 1, modifiers: 0 });
	assert.equal((await driver.status()).controller, "owner", "a click takes over");
	const mouse = connection.sentOf("Input.dispatchMouseEvent").at(-1);
	assert.equal(mouse?.params.type, "mousePressed");
	assert.equal(mouse?.params.x, 400);
	assert.equal(mouse?.params.y, 150);
	assert.equal(mouse?.params.buttons, 1);
	assert.equal(mouse?.sessionId, sessionId);

	await driver.input({ kind: "wheel", x: 0.5, y: 0.5, deltaX: 0, deltaY: 120, modifiers: 0 });
	const wheel = connection.sentOf("Input.dispatchMouseEvent").at(-1);
	assert.equal(wheel?.params.type, "mouseWheel");
	assert.equal(wheel?.params.x, 400);
	assert.equal(wheel?.params.y, 300);

	await driver.input({ kind: "key", type: "down", key: "Enter", code: "Enter", modifiers: 0 });
	const enter = connection.sentOf("Input.dispatchKeyEvent").at(-1);
	assert.equal(enter?.params.type, "rawKeyDown");
	assert.equal(enter?.params.windowsVirtualKeyCode, 13);

	await driver.input({ kind: "key", type: "down", key: "a", code: "KeyA", text: "a", modifiers: 0 });
	const letter = connection.sentOf("Input.dispatchKeyEvent").at(-1);
	assert.equal(letter?.params.type, "keyDown");
	assert.equal(letter?.params.text, "a");
	assert.equal(letter?.params.windowsVirtualKeyCode, 65);

	await driver.input({ kind: "text", text: "hello" });
	assert.deepEqual(connection.sentOf("Input.insertText").at(-1)?.params, { text: "hello" });

	flushBrowserChangedForTests();
	assert.ok(changes.length > 0, "browser-changed fired");
	assert.equal((await driver.status()).controller, "owner");
	off();
	unsubscribe();
	await settle();
	assertNoRuntimeEnable(connection);
});

test("screencast starts on the first subscriber, acks, replays and stops", async () => {
	const connection = makeConnection([pageTarget("t1", "A", "https://a.example/")]);
	await prepare(connection);
	const driver = browserDriver();
	await driver.open();
	const seen: Array<{ jpeg: number; width: number; height: number }> = [];
	const off1 = driver.subscribeFrames((frame) => seen.push({ jpeg: frame.jpeg.length, width: frame.width, height: frame.height }));
	await settle();
	const start = connection.sentOf("Page.startScreencast").at(-1);
	assert.deepEqual(start?.params, { format: "jpeg", quality: 70, maxWidth: 1280, maxHeight: 900 });
	const sessionId = start?.sessionId;
	assert.ok(sessionId);

	connection.emitEvent(
		"Page.screencastFrame",
		{ data: Buffer.from("abcd").toString("base64"), metadata: { deviceWidth: 1024, deviceHeight: 768 }, sessionId: 3 },
		sessionId,
	);
	assert.deepEqual(seen, [{ jpeg: 4, width: 1024, height: 768 }]);
	const ack = connection.sentOf("Page.screencastFrameAck").at(-1);
	assert.deepEqual(ack?.params, { sessionId: 3 });
	assert.equal(ack?.sessionId, sessionId);

	// A late subscriber gets the latest frame immediately.
	const replayed: number[] = [];
	const off2 = driver.subscribeFrames((frame) => replayed.push(frame.width));
	assert.deepEqual(replayed, [1024]);

	off1();
	off2();
	await settle();
	assert.ok(connection.sentOf("Page.stopScreencast").length >= 1, "last unsubscribe stops the screencast");
	assertNoRuntimeEnable(connection);
});

test("the screencast follows the active tab", async () => {
	const connection = makeConnection([pageTarget("t1", "One", "https://one.example/"), pageTarget("t2", "Two", "https://two.example/")]);
	await prepare(connection);
	const driver = browserDriver();
	await driver.open();
	const off = driver.subscribeFrames(() => {});
	await settle();
	const firstSessions = connection.sentOf("Page.startScreencast").map((entry) => entry.sessionId);
	assert.equal(firstSessions.length, 1);

	await driver.activateTab("t2");
	await settle(25);
	const sessions = connection.sentOf("Page.startScreencast").map((entry) => entry.sessionId);
	assert.deepEqual(sessions, [connection.sessionFor("t1"), connection.sessionFor("t2")]);
	assert.ok(connection.sentOf("Page.stopScreencast").some((entry) => entry.sessionId === connection.sessionFor("t1")));
	off();
	await settle();
	assertNoRuntimeEnable(connection);
});

test("dialogs are tracked and answered on the tab that raised them", async () => {
	const connection = makeConnection([pageTarget("t1", "A", "https://a.example/")]);
	await prepare(connection);
	const driver = browserDriver();
	await driver.open();
	const sessionId = connection.sessionFor("t1");
	assert.ok(sessionId);

	connection.emitEvent("Page.javascriptDialogOpening", { type: "confirm", message: "Leave?", defaultPrompt: "x" }, sessionId);
	let status = await driver.status();
	assert.deepEqual(status.dialog, { type: "confirm", message: "Leave?", defaultPrompt: "x" });

	await driver.answerDialog(true);
	const handled = connection.sentOf("Page.handleJavaScriptDialog").at(-1);
	assert.deepEqual(handled?.params, { accept: true });
	assert.equal(handled?.sessionId, sessionId);
	status = await driver.status();
	assert.equal(status.dialog, null);

	connection.emitEvent("Page.javascriptDialogClosed", {}, sessionId);
	assert.equal((await driver.status()).dialog, null);
	assertNoRuntimeEnable(connection);
});

test("human checks and passkey steps bring up the real window, watched from outside the page", async () => {
	const connection = makeConnection([pageTarget("t1", "A", "https://a.example/")]);
	await prepare(connection);
	const driver = browserDriver();
	await driver.open();
	// Nothing a page could notice is ever installed (bot checks look for it).
	for (const method of ["Runtime.addBinding", "Page.addScriptToEvaluateOnNewDocument", "Runtime.evaluate"]) {
		assert.equal(connection.sentOf(method).length, 0, method);
	}

	connection.emitEvent("Target.targetCreated", { targetInfo: { targetId: "f1", type: "iframe", title: "", url: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0" } });
	await settle();
	let status = await driver.status();
	assert.equal(status.needsWindow, HUMAN_CHECK_REASON);
	assert.equal(status.windowShown, true);
	assert.deepEqual(status.tabs.map((t) => t.id), ["t1"], "a check's frame is not a tab");

	await driver.hideWindow();
	connection.emitEvent("Target.targetInfoChanged", { targetInfo: { targetId: "t1", type: "page", title: "A", url: "https://accounts.google.com/v3/signin/challenge/pk?TL=x" } });
	await settle();
	status = await driver.status();
	assert.equal(status.needsWindow, PASSKEY_REASON);
	assert.equal(status.windowShown, true);
	assertNoRuntimeEnable(connection);
});

test("windowNeedFor: checks and passkey steps only", () => {
	assert.equal(windowNeedFor("https://challenges.cloudflare.com/cdn-cgi/x"), HUMAN_CHECK_REASON);
	assert.equal(windowNeedFor("https://www.google.com/recaptcha/api2/anchor?k=1"), HUMAN_CHECK_REASON);
	assert.equal(windowNeedFor("https://newassets.hcaptcha.com/captcha/v1/x"), HUMAN_CHECK_REASON);
	assert.equal(windowNeedFor("https://www.nelson.com/", "Just a moment..."), HUMAN_CHECK_REASON);
	assert.equal(windowNeedFor("https://accounts.google.com/v3/signin/challenge/sk?x"), PASSKEY_REASON);
	assert.equal(windowNeedFor("https://www.google.com/search?q=recaptcha"), null);
	assert.equal(windowNeedFor("https://canvas.example/courses/1"), null);
	assert.equal(windowNeedFor("https://accounts.google.com/v3/signin/identifier"), null);
});

test("showWindow restores on-screen bounds, hideWindow parks and clears needsWindow", async () => {
	const connection = makeConnection([pageTarget("t1", "A", "https://a.example/")]);
	await prepare(connection);
	const driver = browserDriver();
	await driver.open();

	await driver.showWindow();
	const shown = connection.sentOf("Browser.setWindowBounds").at(-1);
	assert.deepEqual(shown?.params, { windowId: 1, bounds: { left: 80, top: 60, width: 1280, height: 900, windowState: "normal" } });
	assert.equal((await driver.status()).windowShown, true);

	await driver.hideWindow();
	const hidden = connection.sentOf("Browser.setWindowBounds").at(-1);
	assert.deepEqual(hidden?.params, { windowId: 1, bounds: { left: -32000, top: -32000, width: 1280, height: 900, windowState: "normal" } });
	const status = await driver.status();
	assert.equal(status.windowShown, false);
	assert.equal(status.needsWindow, null);
	assertNoRuntimeEnable(connection);
});

test("navigate, back, forward and reload act on the active tab", async () => {
	const connection = makeConnection([pageTarget("t1", "A", "https://a.example/")]);
	await prepare(connection);
	const driver = browserDriver();
	await driver.open();
	const sessionId = connection.sessionFor("t1");

	await driver.navigate("https://b.example/");
	assert.deepEqual(connection.sentOf("Page.navigate").at(-1)?.params, { url: "https://b.example/" });

	await driver.back();
	assert.deepEqual(connection.sentOf("Page.navigateToHistoryEntry").at(-1)?.params, { entryId: 10 });
	await driver.forward();
	assert.deepEqual(connection.sentOf("Page.navigateToHistoryEntry").at(-1)?.params, { entryId: 12 });

	await driver.reload();
	assert.equal(connection.sentOf("Page.reload").at(-1)?.sessionId, sessionId);
	assertNoRuntimeEnable(connection);
});

test("newTab creates, activates and closes tabs", async () => {
	const connection = makeConnection([pageTarget("t1", "One", "https://one.example/")]);
	await prepare(connection);
	const driver = browserDriver();
	await driver.open();

	await driver.newTab("https://two.example/");
	let status = await driver.status();
	assert.equal(status.tabs.length, 2);
	const newTab = status.tabs.find((tab) => tab.url === "https://two.example/");
	assert.ok(newTab);
	assert.equal(newTab.active, true);
	assert.equal(connection.sentOf("Target.activateTarget").at(-1)?.params.targetId, newTab.id);

	await driver.closeTab(newTab.id);
	status = await driver.status();
	assert.deepEqual(status.tabs.map((tab) => tab.id), ["t1"]);
	assert.equal(status.tabs[0]?.active, true);
	assertNoRuntimeEnable(connection);
});

test("close reports closed and stops the connection", async () => {
	const connection = makeConnection([pageTarget("t1", "A", "https://a.example/")]);
	await prepare(connection);
	const driver = browserDriver();
	await driver.open();
	await driver.close();
	assert.ok(connection.sentOf("Browser.close").length === 1);
	const status = await driver.status();
	assert.equal(status.open, false);
	assert.deepEqual(status.tabs, []);
	assertNoRuntimeEnable(connection);
});

test("a closed socket resets the view", async () => {
	const connection = makeConnection([pageTarget("t1", "A", "https://a.example/")]);
	await prepare(connection);
	const driver = browserDriver();
	await driver.open();
	connection.close();
	await settle();
	const status = await driver.status();
	assert.equal(status.open, false);
	assert.deepEqual(status.tabs, []);
	assertNoRuntimeEnable(connection);
});

test("a main-frame navigation restarts the screencast (a new renderer would end it)", async () => {
	const connection = makeConnection();
	await prepare(connection);
	const driver = browserDriver();
	await driver.open();
	const off = driver.subscribeFrames(() => {});
	await settle();
	const session = connection.sessionFor("t1");
	assert.equal(connection.sentOf("Page.startScreencast").length, 1);
	connection.emitEvent("Page.frameNavigated", { frame: { id: "child", parentId: "main" } }, session);
	await settle(25);
	assert.equal(connection.sentOf("Page.startScreencast").length, 1, "a child frame changes nothing");
	connection.emitEvent("Page.frameNavigated", { frame: { id: "main" } }, session);
	await settle(25);
	assert.equal(connection.sentOf("Page.startScreencast").length, 2);
	assert.equal(connection.sentOf("Page.startScreencast").at(-1)?.sessionId, session);
	off();
	await settle();
	assertNoRuntimeEnable(connection);
});

test("the tab strip keeps its order; new tabs go last; '+' opens Chrome's new-tab page", async () => {
	const connection = makeConnection([pageTarget("t1", "One", "https://one.example/"), pageTarget("t2", "Two", "https://two.example/")]);
	await prepare(connection);
	const driver = browserDriver();
	await driver.open();
	assert.deepEqual((await driver.status()).tabs.map((tab) => tab.id), ["t1", "t2"]);
	await driver.newTab();
	const status = await driver.status();
	assert.equal(status.tabs.length, 3);
	assert.deepEqual(status.tabs.slice(0, 2).map((tab) => tab.id), ["t1", "t2"]);
	assert.equal(status.tabs[2]?.active, true);
	assert.equal(connection.sentOf("Target.createTarget").at(-1)?.params.url, "chrome://newtab/");
});

test("tests can never reach the learner's real Cramsesh Chrome profile", async () => {
	const { browserProfileLocation } = await import("../config.ts");
	const { tmpdir } = await import("node:os");
	assert.equal(process.env.NODE_ENV, "test");
	const dir = browserProfileLocation();
	assert.ok(dir.startsWith(tmpdir()), `under tests the profile is a throwaway folder, got ${dir}`);
	assert.ok(!/Cramsesh.browser-profile$/i.test(dir));
	// The real location is still what a running app gets.
	assert.match(browserProfileLocation({ LOCALAPPDATA: "C:/Users/x/AppData/Local" }, "win32", "C:/Users/x"), /Cramsesh.browser-profile$/);
});
