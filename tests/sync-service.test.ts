/** Sync inside the app: what is held back, what windows are told, the states
 *  Settings shows, and who may change them. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-sync-service-"));
process.env.LH_DATA_DIR = path.join(root, "data");
process.env.LH_GOOGLE_SYNC_FILE = path.join(root, "private", "sign-in.json");
delete process.env.LH_GOOGLE_CLIENT_ID;
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { announce, createSyncService, minorChange, recordUnfinished } = await import("../src/server/sync.ts");
const { subscribe } = await import("../src/core/events.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { SyncError } = await import("../src/sync/types.ts");
const { syncStatusText } = await import("../components/settings/sync-settings.tsx");

const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));

function fakes(overrides: { list?: () => Promise<never[]> } = {}) {
	let signed = false;
	let url: string | null = null;
	const seen: string[] = [];
	const auth = {
		signIn: async () => { url = "https://accounts.google.com/x"; return { url }; },
		cancel: () => { url = null; },
		pending: () => url,
		lastError: () => null,
		signedIn: () => signed,
		accessToken: async () => "token",
		signOut: async () => { signed = false; },
	};
	const remote = {
		account: async () => ({ id: "a", email: "learner@example.com" }),
		list: overrides.list ?? (async () => []),
		read: async () => new Uint8Array(),
		create: async ({ path: record, ancestors, content }: { path: string; ancestors: string[]; content: Uint8Array | null }) => {
			seen.push(record);
			const { createHash } = await import("node:crypto");
			return { id: `v${seen.length}`, path: record, ancestors, md5: content ? createHash("md5").update(content).digest("hex") : "", deleted: !content, createdTime: "2026-12-27T00:00:00Z" };
		},
		remove: async () => {},
	};
	const dataDir = fs.mkdtempSync(path.join(root, "folder-"));
	return { service: createSyncService({ dataDir, auth, remote }), dataDir, seen, finish: () => { url = null; signed = true; }, withdraw: () => { signed = false; } };
}

describe("sync service", () => {
	it("unfinished work stays on this computer", () => {
		assert.ok(recordUnfinished("jobs/j.json", bytes({ status: "running" })));
		assert.ok(recordUnfinished("jobs/j.json", bytes({ status: "done", delivery: { kind: "result", status: "pending" } })));
		assert.ok(!recordUnfinished("jobs/j.json", bytes({ status: "done", delivery: { kind: "result", status: "delivered" } })));
		assert.ok(recordUnfinished("tests/t.json", bytes({ sweep: { status: "running" } })));
		assert.ok(recordUnfinished("tests/t.json", bytes({ cheatSheetBuild: { status: "running" } })));
		assert.ok(!recordUnfinished("tests/t.json", bytes({ sweep: { status: "done" } })));
		assert.ok(recordUnfinished("chats/c.json", Buffer.from('{"id":"c","mess')), "a torn file is not shared");
	});

	it("study time alone is a minor change, a new message is not", () => {
		const chat = { id: "c", messages: [{ id: "m" }], studyTime: [{ day: "d", ms: 1 }] };
		assert.ok(minorChange("chats/c.json", bytes({ ...chat, studyTime: [{ day: "d", ms: 9 }] }), bytes(chat)));
		assert.ok(!minorChange("chats/c.json", bytes({ ...chat, messages: [{ id: "m" }, { id: "n" }] }), bytes(chat)));
		assert.ok(minorChange("graph/positions.json", bytes({}), bytes({})));
	});

	it("tells open windows what arrived, and nothing when nothing did", () => {
		const events: string[] = [];
		const stop = subscribe((event) => events.push(event.type));
		announce([]);
		assert.deepEqual(events, []);
		announce(["chats/chat_1.json", "tests/t.json", "graph/nodes.jsonl", "jobs/j.json", "ap/x.json"]);
		stop();
		assert.deepEqual(events, ["tests-changed", "ap-changed", "sources-changed", "jobs-changed", "record-changed", "chats-changed", "synced"]);
	});

	it("goes from signed out to synced and back", async () => {
		const { service, dataDir, seen, finish } = fakes();
		fs.mkdirSync(path.join(dataDir, "chats"));
		fs.writeFileSync(path.join(dataDir, "chats/chat_live.json"), "{}");
		fs.writeFileSync(path.join(dataDir, "chats/chat_idle.json"), '{"id":"chat_idle"}');
		assert.deepEqual(service.status(), { state: "signed-out" });
		await service.act("sign-in");
		assert.equal(service.status().state, "signing-in");
		beginTurn("chat_live");
		finish();
		assert.equal(service.status().state, "on");
		await service.act("sync");
		assert.deepEqual(seen, ["chats/chat_idle.json"], "a chat with a running turn waits");
		endTurn("chat_live");
		await service.act("sync");
		const status = service.status();
		assert.ok(status.state === "on" && status.email === "learner@example.com" && status.lastSyncedAt && !status.problem);
		assert.ok(seen.includes("chats/chat_live.json"));
		await service.act("sign-out");
		assert.deepEqual(service.status(), { state: "signed-out" });
		assert.ok(fs.existsSync(path.join(dataDir, "chats/chat_idle.json")), "signing out keeps everything here");
	});

	it("names the problem, and asks to sign in again when Google ended the access", async () => {
		let code: "offline" | "signed-out" = "offline";
		const { service, finish, withdraw } = fakes({ list: async () => { throw new SyncError(code); } });
		finish();
		service.status();
		await service.act("sync");
		assert.deepEqual((service.status() as { problem?: string }).problem, "offline");
		code = "signed-out";
		await service.act("sync");
		withdraw();
		assert.deepEqual(service.status(), { state: "signed-out", error: "expired" });
	});

	it("every state has words, without technical terms", () => {
		const now = Date.parse("2026-12-27T12:00:00Z");
		const on = { state: "on", email: null, syncing: false, lastSyncedAt: "2026-12-27T11:55:00Z" } as const;
		assert.equal(syncStatusText(on, now)?.text, "Last synced 5 minutes ago.");
		assert.equal(syncStatusText({ ...on, lastSyncedAt: null }, now)?.text.startsWith("Syncing for the first time"), true);
		for (const problem of ["offline", "busy", "full", "failed", "update-app"] as const) assert.ok(syncStatusText({ ...on, problem }, now)?.text, problem);
		for (const error of ["no-access", "expired", "failed"] as const) assert.ok(syncStatusText({ state: "signed-out", error })?.alert, error);
		assert.equal(syncStatusText({ state: "signed-out", error: "cancelled" }), null);
	});

	it("sync needs a complete Google client, and one set at run time wins", async () => {
		const { googleClient } = await import("../src/sync/google-client.ts");
		const built = { id: "built", secret: "s" };
		assert.equal(googleClient({}, { id: "", secret: "" }), null);
		assert.equal(googleClient({}, { id: "built", secret: "" }), null);
		assert.deepEqual(googleClient({}, built), built);
		assert.deepEqual(googleClient({ LH_GOOGLE_CLIENT_ID: "own", LH_GOOGLE_CLIENT_SECRET: "t" }, built), { id: "own", secret: "t" });
	});

	it("only this computer may change sync, and a build without a client offers none", async () => {
		const route = await import("../app/api/sync/route.ts");
		const get = (host: string) => route.GET(new Request("http://127.0.0.1:3000/api/sync", { headers: { host } })).json();
		assert.deepEqual(await get("127.0.0.1:3000"), { state: "unavailable" });
		assert.deepEqual(await get("laptop.tail1234.ts.net:8443"), { state: "unavailable" });
		const post = (headers: Record<string, string>, body = '{"action":"sync"}') => route.POST(new Request("http://127.0.0.1:3000/api/sync", { method: "POST", headers, body }));
		assert.equal((await post({ host: "127.0.0.1:3000" })).status, 403, "no origin");
		assert.equal((await post({ host: "127.0.0.1:3000", origin: "https://evil.example" })).status, 403);
		assert.equal((await post({ host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" })).status, 200);
		assert.equal((await post({ host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" }, '{"action":"x"}')).status, 400);
	});
});
