/**
 * Side chats across computers: deterministic lossless merging of sideChats
 * (never a "copy" chat for a sideChats-only difference), and sync skipping a
 * chat whose side answer is still running.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-side-sync-"));
process.env.LH_DATA_DIR = path.join(root, "data");
process.env.LH_AUTH_FILE = path.join(root, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { mergeRecord, tooNew } = await import("../src/sync/merge.ts");
const { createSyncEngine } = await import("../src/sync/engine.ts");
const typePi = await import("@earendil-works/pi-ai");
const { chatStore } = await import("../src/store/chats.ts");
const { createSideChatService, sideAnswerRunning } = await import("../src/server/side-chat.ts");
const { recordBusy } = await import("../src/server/sync.ts");

after(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value, null, "\t"));
const parsed = (content: Uint8Array | null) => JSON.parse(decoder.decode(content!));
const side = (id: string, createdTime: string, value: unknown) => ({ id, createdTime, content: bytes(value) });
const chat = (extra: Record<string, unknown> = {}) => ({
	id: "chat_s",
	title: "Side sync",
	createdAt: "2026-12-01T00:00:00.000Z",
	updatedAt: "2026-12-01T00:00:01.000Z",
	messages: [{ id: "m1", role: "user", content: "hello", timestamp: 1 }],
	version: 1,
	...extra,
});
const thread = (id: string, createdAt: string, messages: unknown[]) => ({ id, anchor: null, createdAt, messages });
const message = (id: string, role: "user" | "assistant", text: string, at: string) => ({ id, role, text, at });

function assertSameResult(a: { content: Uint8Array | null; extra: { path: string; content: Uint8Array }[] }, b: { content: Uint8Array | null; extra: { path: string; content: Uint8Array }[] }) {
	if (a.content === null || b.content === null) assert.equal(a.content, b.content);
	else assert.deepEqual(Buffer.from(a.content), Buffer.from(b.content));
	assert.equal(a.extra.length, b.extra.length);
	for (let i = 0; i < a.extra.length; i++) {
		assert.equal(a.extra[i]!.path, b.extra[i]!.path);
		assert.deepEqual(Buffer.from(a.extra[i]!.content), Buffer.from(b.extra[i]!.content));
	}
}

describe("mergeChat sideChats", () => {
	it("merges threads by id and messages by id ordered by at, independent of side order", () => {
		const base = chat();
		const a = chat({ sideChats: [thread("t1", "2026-12-01T00:00:02Z", [message("u1", "user", "q1", "2026-12-01T00:00:03Z"), message("a1", "assistant", "ans1", "2026-12-01T00:00:05Z")])] });
		const b = chat({ sideChats: [thread("t2", "2026-12-01T00:00:01Z", [message("u2", "user", "q2", "2026-12-01T00:00:02Z"), message("a2", "assistant", "ans2", "2026-12-01T00:00:04Z")])] });
		const forward = mergeRecord("chats/chat_s.json", [side("a", "2026-12-02T00:00:00Z", a), side("b", "2026-12-03T00:00:00Z", b)], bytes(base));
		const backward = mergeRecord("chats/chat_s.json", [side("b", "2026-12-03T00:00:00Z", b), side("a", "2026-12-02T00:00:00Z", a)], bytes(base));
		assertSameResult(forward, backward);
		assert.deepEqual(forward.extra, [], "a sideChats difference never creates a copy chat");
		const merged = parsed(forward.content);
		assert.deepEqual(merged.sideChats.map((entry: { id: string }) => entry.id), ["t2", "t1"]);
		assert.deepEqual(merged.sideChats.find((entry: { id: string }) => entry.id === "t2").messages.map((m: { text: string }) => m.text), ["q2", "ans2"]);
	});

	it("unions messages of the same thread by id and orders them by at, with stable duplicates", () => {
		const base = chat();
		const a = chat({ sideChats: [thread("t1", "2026-12-01T00:00:00Z", [
			message("u1", "user", "q1", "2026-12-01T00:00:01Z"),
			message("a1", "assistant", "late", "2026-12-01T00:00:05Z"),
		])] });
		const b = chat({ sideChats: [thread("t1", "2026-12-01T00:00:00Z", [
			message("u1", "user", "q1", "2026-12-01T00:00:01Z"),
			message("a2", "assistant", "early", "2026-12-01T00:00:02Z"),
			message("a1", "assistant", "late", "2026-12-01T00:00:05Z"),
		])] });
		const forward = mergeRecord("chats/chat_s.json", [side("a", "2026-12-02T00:00:00Z", a), side("b", "2026-12-03T00:00:00Z", b)], bytes(base));
		const backward = mergeRecord("chats/chat_s.json", [side("b", "2026-12-03T00:00:00Z", b), side("a", "2026-12-02T00:00:00Z", a)], bytes(base));
		assertSameResult(forward, backward);
		assert.deepEqual(forward.extra, []);
		const merged = parsed(forward.content);
		assert.deepEqual(merged.sideChats[0].messages.map((m: { id: string }) => m.id), ["u1", "a2", "a1"]);
		assert.deepEqual(merged.sideChats[0].messages.map((m: { text: string }) => m.text), ["q1", "early", "late"]);
	});

	it("a difference only in sideChats leaves messages, title and other fields untouched with no copy", () => {
		const base = chat();
		const withSide = chat({ sideChats: [thread("t1", "2026-12-01T00:00:00Z", [message("u1", "user", "only side", "2026-12-01T00:00:01Z")])] });
		const none = chat();
		for (const [left, right] of [[base, withSide], [withSide, none]] as const) {
			const forward = mergeRecord("chats/chat_s.json", [side("a", "2026-12-02T00:00:00Z", left), side("b", "2026-12-03T00:00:00Z", right)], bytes(base));
			const backward = mergeRecord("chats/chat_s.json", [side("b", "2026-12-03T00:00:00Z", right), side("a", "2026-12-02T00:00:00Z", left)], bytes(base));
			assertSameResult(forward, backward);
			assert.deepEqual(forward.extra, []);
			const merged = parsed(forward.content);
			assert.equal(merged.messages.length, 1);
			assert.equal(merged.title, "Side sync");
			assert.equal(merged.sideChats?.length, 1);
		}
		// Both sides changed only sideChats differently: union, still no copy.
		const a = chat({ sideChats: [thread("ta", "2026-12-01T00:00:00Z", [message("ua", "user", "qa", "2026-12-01T00:00:01Z")])] });
		const b = chat({ sideChats: [thread("tb", "2026-12-01T00:00:02Z", [message("ub", "user", "qb", "2026-12-01T00:00:03Z")])] });
		const merged = mergeRecord("chats/chat_s.json", [side("a", "2026-12-02T00:00:00Z", a), side("b", "2026-12-03T00:00:00Z", b)], bytes(base));
		assert.deepEqual(merged.extra, []);
		assert.deepEqual(parsed(merged.content).sideChats.map((t: { id: string }) => t.id), ["ta", "tb"]);
	});
});

describe("sync busy while a side answer runs", () => {
	it("skips the chat while the answer is in flight, then uploads the completed answer", async () => {
		const chatRecord = chatStore.createChat("busy side sync");
		const base = typePi.fauxAssistantMessage("x");
		const prose = { ...base, id: "prose_sync", content: [{ type: "text", text: "Prose." }] } as never;
		chatStore.saveMessages(chatRecord.id, [prose]);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const faux = typePi.createFauxCore({});
		faux.appendResponses([async () => {
			await gate;
			return typePi.fauxAssistantMessage("completed side answer");
		}]);
		const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
		const service = createSideChatService({ chatStore, engineFor: async () => engine, instructions: () => "SIDE" });
		const response = await service.ask(chatRecord.id, { anchor: { messageId: "prose_sync" }, text: "question", quotes: [] });
		const threadId = chatStore.getChat(chatRecord.id)!.sideChats![0]!.id;
		assert.equal(recordBusy(`chats/${chatRecord.id}.json`), true);
		assert.equal(sideAnswerRunning(chatRecord.id), true);

		const files = new Map<string, Uint8Array>();
		let serial = 0;
		const remote = {
			account: async () => ({ id: "acct", email: null }),
			list: async () => [],
			read: async (id: string) => files.get(id)!,
			create: async ({ path: recordPath, content }: { path: string; ancestors: string[]; content: Uint8Array | null }) => {
				const id = `v${++serial}`;
				if (content) files.set(id, content);
				return {
					id,
					path: recordPath,
					ancestors: [],
					md5: content ? createHash("md5").update(content).digest("hex") : "",
					deleted: content === null,
					createdTime: new Date(serial * 1000).toISOString(),
				};
			},
			remove: async (id: string) => void files.delete(id),
		};
		const syncEngine = createSyncEngine({ dataDir: process.env.LH_DATA_DIR!, remote, merge: mergeRecord, tooNew, busy: recordBusy, unfinished: () => false });
		const busyPass = await syncEngine.pass();
		assert.equal(busyPass.uploaded, 0);
		assert.equal(busyPass.waiting, 1);
		// While in flight, the saved thread has only the learner's question.
		assert.deepEqual(chatStore.getChat(chatRecord.id)!.sideChats![0]!.messages.map((m) => m.role), ["user"]);

		release();
		await response.text();
		await service.settled(chatRecord.id, threadId);
		assert.equal(recordBusy(`chats/${chatRecord.id}.json`), false);
		assert.equal(chatStore.getChat(chatRecord.id)!.sideChats![0]!.messages.at(-1)!.text, "completed side answer");
		const donePass = await syncEngine.pass();
		assert.equal(donePass.uploaded, 1);
	});
});
