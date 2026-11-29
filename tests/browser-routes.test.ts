import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { BrowserStatus } from "../src/core/browser.ts";

const testData = mkdtempSync(join(tmpdir(), "lh-browser-routes-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true }));

const { setBrowserDriverForTests } = await import("../src/server/browser-session.ts");
type Driver = Parameters<typeof setBrowserDriverForTests>[0] & object;
const act = await import("../app/api/browser/act/route.ts");
const view = await import("../app/api/browser/view/route.ts");
const status = await import("../app/api/browser/route.ts");

function fake(open = true) {
	const calls: string[] = [];
	const listeners = new Set<(f: { jpeg: Buffer; width: number; height: number }) => void>();
	const status: BrowserStatus = { available: true, open, tabs: [], controller: "owner", windowShown: false, dialog: null, needsWindow: null, agent: null };
	const driver: Driver = {
		async status() { return status; },
		async open(url) { calls.push(`open ${url ?? ""}`); },
		async close() { calls.push("close"); },
		subscribeFrames(cb) { listeners.add(cb); calls.push("subscribe"); return () => { listeners.delete(cb); calls.push("unsubscribe"); }; },
		async input(e) { calls.push(`input ${e.kind}`); },
		async navigate(url) { calls.push(`navigate ${url}`); },
		async back() { calls.push("back"); },
		async forward() { calls.push("forward"); },
		async reload() { calls.push("reload"); },
		async newTab(url) { calls.push(`new-tab ${url ?? ""}`); },
		async activateTab(id) { calls.push(`activate ${id}`); },
		async closeTab(id) { calls.push(`close-tab ${id}`); },
		setController(c) { calls.push(`controller ${c}`); },
		async showWindow() { calls.push("show"); },
		async hideWindow() { calls.push("hide"); },
		async answerDialog(accept, text) { calls.push(`dialog ${accept} ${text ?? ""}`); },
	};
	setBrowserDriverForTests(driver);
	return { calls, status, emit: (jpeg: Buffer) => { for (const l of listeners) l({ jpeg, width: 100, height: 50 }); } };
}
after(() => setBrowserDriverForTests(null));

const post = (body: unknown, origin = "http://localhost:3000") => new Request("http://localhost:3000/api/browser/act", {
	method: "POST",
	headers: { "Content-Type": "application/json", origin, "sec-fetch-site": origin === "http://localhost:3000" ? "same-origin" : "cross-site" },
	body: JSON.stringify(body),
});

test("act: every panel action reaches the driver", async () => {
	const { calls } = fake();
	const bodies = [
		{ action: "input", input: { kind: "text", text: "hi" } },
		{ action: "navigate", url: "https://canvas.example" },
		{ action: "back" }, { action: "forward" }, { action: "reload" },
		{ action: "new-tab" }, { action: "activate-tab", id: "T1" }, { action: "close-tab", id: "T1" },
		{ action: "show-window" }, { action: "hide-window" },
		{ action: "dialog", accept: true, promptText: "x" },
	];
	for (const body of bodies) assert.equal((await act.POST(post(body))).status, 200, body.action);
	assert.deepEqual(calls, ["input text", "navigate https://canvas.example/", "back", "forward", "reload", "new-tab ", "activate T1", "close-tab T1", "show", "hide", "dialog true x"]);
});

test("act: hand back resumes a paused browsing run and hides a real window it needed", async () => {
	const { calls, status } = fake();
	assert.equal((await act.POST(post({ action: "hand-back" }))).status, 400, "nothing to hand back to");
	status.agent = { chatId: "c", goal: "g", activity: "Waiting for you", waitingFor: "Please sign in.", };
	status.windowShown = true;
	assert.equal((await act.POST(post({ action: "hand-back" }))).status, 200);
	assert.deepEqual(calls, ["hide", "controller agent"]);
});

test("act: refuses cross-site requests, bad input, unsafe addresses and unknown actions", async () => {
	const { calls } = fake();
	assert.equal((await act.POST(post({ action: "back" }, "https://evil.example"))).status, 403);
	assert.equal((await act.POST(post({ action: "input", input: { kind: "mouse", x: 9 } }))).status, 400);
	assert.equal((await act.POST(post({ action: "navigate", url: "javascript:alert(1)" }))).status, 400);
	assert.equal((await act.POST(post({ action: "navigate", url: "file:///C:/" }))).status, 400);
	assert.equal((await act.POST(post({ action: "activate-tab" }))).status, 400);
	assert.equal((await act.POST(post({ action: "dialog" }))).status, 400);
	assert.equal((await act.POST(post({ action: "format-disk" }))).status, 400);
	assert.deepEqual(calls, []);
});

test("reads refuse rebinding hosts and cross-site requests; loopback same-origin passes", async () => {
	fake(true);
	const read = (url: string, site?: string) => new Request(url, { headers: site ? { "sec-fetch-site": site } : {} });
	assert.equal((await status.GET(read("http://127.0.0.1:3000/api/browser", "same-origin"))).status, 200);
	assert.equal((await status.GET(read("http://localhost:3000/api/browser", "same-origin"))).status, 200);
	assert.equal((await status.GET(read("http://[::1]:3000/api/browser", "same-origin"))).status, 200);
	assert.equal((await status.GET(read("http://rebind.evil.example:3000/api/browser", "same-origin"))).status, 403);
	assert.equal((await status.GET(read("http://localhost:3000/api/browser", "cross-site"))).status, 403);
	assert.equal((await status.GET(read("http://localhost:3000/api/browser"))).status, 403);
	assert.equal((await view.GET(read("http://rebind.evil.example:3000/api/browser/view", "same-origin"))).status, 403);
});

test("view: same-origin only, closed browser is a 409, frames stream as multipart JPEG", async () => {
	fake(false);
	const sameOrigin = (signal?: AbortSignal) => new Request("http://localhost:3000/api/browser/view", { headers: { "sec-fetch-site": "same-origin" }, signal });
	assert.equal((await view.GET(new Request("http://localhost:3000/api/browser/view"))).status, 403);
	assert.equal((await view.GET(new Request("http://localhost:3000/api/browser/view", { headers: { "sec-fetch-site": "cross-site" } }))).status, 403);
	assert.equal((await view.GET(sameOrigin())).status, 409);

	const { calls, emit } = fake(true);
	const controller = new AbortController();
	const response = await view.GET(sameOrigin(controller.signal));
	assert.equal(response.status, 200);
	assert.match(response.headers.get("content-type") ?? "", /^multipart\/x-mixed-replace; boundary=/);
	const reader = response.body!.getReader();
	emit(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
	let text = "";
	// The frame must be followed by the next boundary, or browsers never show it.
	while (!/\xff\xd9\r\n--\w+\r\n$/.test(text)) text += Buffer.from((await reader.read()).value!).toString("latin1");
	assert.match(text, /^--(\w+)\r\nContent-Type: image\/jpeg\r\nContent-Length: 4\r\n\r\n\xff\xd8\xff\xd9\r\n--\1\r\n$/);
	controller.abort();
	assert.ok(calls.includes("unsubscribe"));
});
