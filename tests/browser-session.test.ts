import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const testData = mkdtempSync(join(tmpdir(), "lh-browser-data-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true }));

const { normalizeBrowserUrl, sanitizeBrowserSettings, STARTING_PLACES_MAX } = await import("../src/core/browser.ts");
const { sanitizeUserSettings } = await import("../src/core/settings.ts");
const { parseBrowserSettingsBody } = await import("../src/server/settings-body.ts");
const { browserProfileDir, chromeArgs, isInsideDir, parseDevToolsActivePort, setBrowserDriverForTests } =
	await import("../src/server/browser-session.ts");
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const openRoute = await import("../app/api/browser/open/route.ts");
const closeRoute = await import("../app/api/browser/close/route.ts");
const statusRoute = await import("../app/api/browser/route.ts");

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

test("Chrome starts with the profile, a picked debugging port and no automation switches", () => {
	const args = chromeArgs("P", "https://canvas.example/");
	assert.deepEqual(args, ["--user-data-dir=P", "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "https://canvas.example/"]);
	assert.ok(!args.some((a) => a.includes("enable-automation") || a.includes("headless")));
	assert.deepEqual(chromeArgs("P"), args.slice(0, 4));
});

test("DevToolsActivePort parsing", () => {
	assert.equal(parseDevToolsActivePort("53219\n/devtools/browser/abc\n"), 53219);
	assert.equal(parseDevToolsActivePort("53219\r\n/x"), 53219);
	assert.equal(parseDevToolsActivePort(""), null);
	assert.equal(parseDevToolsActivePort("0\n"), null);
	assert.equal(parseDevToolsActivePort("70000\n"), null);
	assert.equal(parseDevToolsActivePort("abc\n"), null);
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

function fakeDriver() {
	const calls: string[] = [];
	let open = false;
	setBrowserDriverForTests({
		async status() { return { available: true, open }; },
		async open(url) { calls.push(`open ${url ?? ""}`); open = true; },
		async close() { calls.push("close"); open = false; },
	});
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
	assert.deepEqual(await response.json(), { available: true, open: true });
	assert.deepEqual(await (await statusRoute.GET()).json(), { available: true, open: true });
	response = await closeRoute.POST(trusted("/api/browser/close", {}));
	assert.deepEqual(await response.json(), { available: true, open: false });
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
