/**
 * Listings remember what they read from each record file (src/store/file-cache.ts).
 * Pinned here: a listing never shows an old record after a write from
 * anywhere, never keeps a deleted one, never remembers a failed read, and
 * does not re-read files that did not change.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-file-cache-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { createFileCache } = await import("../src/store/file-cache.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { jobStore } = await import("../src/store/jobs.ts");

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

const chatFile = (id: string) => path.join(TMP_DATA, "chats", `${id}.json`);
const titles = () => chatStore.listChats().map((chat) => chat.title).sort();

describe("createFileCache", () => {
	it("reads a file once until it changes, and forgets deleted files", () => {
		const dir = fs.mkdtempSync(path.join(TMP_DATA, "plain-"));
		const file = path.join(dir, "a.json");
		let reads = 0;
		const cache = createFileCache((f) => {
			reads++;
			return fs.readFileSync(f, "utf8");
		});
		fs.writeFileSync(file, "one");
		assert.deepEqual([cache.read(file), cache.read(file), ...cache.readAll(dir)], ["one", "one", "one"]);
		assert.equal(reads, 1);
		fs.writeFileSync(file, "longer");
		assert.equal(cache.read(file), "longer");
		assert.equal(reads, 2);
		fs.unlinkSync(file);
		assert.equal(cache.read(file), null);
		assert.deepEqual(cache.readAll(dir), []);
	});

	it("does not remember a failed read", () => {
		const file = path.join(TMP_DATA, "locked.json");
		fs.writeFileSync(file, "x");
		let locked = true;
		const cache = createFileCache(() => (locked ? null : "content"));
		assert.equal(cache.read(file), null);
		locked = false;
		assert.equal(cache.read(file), "content");
	});
});

describe("chat listings after writes", () => {
	it("follows renames, messages, study time, usage and deletion", () => {
		const chat = chatStore.createChat("First");
		assert.deepEqual(titles(), ["First"]);
		chatStore.renameChat(chat.id, "Other");
		assert.deepEqual(titles(), ["Other"], "same length title, same clock tick");
		chatStore.saveMessages(chat.id, [{ id: "m1", role: "user", content: "hi", timestamp: 1 } as never]);
		chatStore.addStudyTime(chat.id, "2026-12-22", 60_000);
		chatStore.appendTurnUsage(chat.id, { id: "t1", messageId: "m1", at: "2026-12-22T00:00:00.000Z", model: "x:y", steps: [] });
		const [row] = chatStore.listChats();
		assert.equal(row?.messageCount, 1);
		assert.equal(row?.timeMs, 60_000);
		assert.deepEqual(chatStore.studyTimeByDay(), [{ day: "2026-12-22", ms: 60_000 }]);
		assert.equal(chatStore.chatUsage(chat.id)?.turns.length, 1);
		assert.equal(chatStore.deleteChat(chat.id), true);
		assert.deepEqual(titles(), []);
		assert.equal(chatStore.chatUsage(chat.id), null);
	});

	it("sees a record another program wrote", () => {
		const chat = chatStore.createChat("Mine");
		assert.deepEqual(titles(), ["Mine"]);
		const record = JSON.parse(fs.readFileSync(chatFile(chat.id), "utf8"));
		fs.writeFileSync(chatFile(chat.id), JSON.stringify({ ...record, title: "Restored" }));
		assert.deepEqual(titles(), ["Restored"]);
		chatStore.deleteChat(chat.id);
	});

	it("a caller changing its row does not change the next listing", () => {
		const chat = chatStore.createChat("Kept");
		chatStore.listChats()[0]!.title = "Scribbled";
		assert.deepEqual(titles(), ["Kept"]);
		chatStore.deleteChat(chat.id);
	});
});

describe("job listings after writes", () => {
	it("follows updates and deletion, and gives each listJobs caller its own copy", () => {
		const job = jobStore.createJob({ kind: "research", chatId: "chat_a", toolCallId: "call_1" } as never);
		assert.equal(jobStore.listJobsByChat().get("chat_a")?.[0]?.status, "running");
		jobStore.listJobs("chat_a")[0]!.activity = "scribbled";
		assert.equal(jobStore.listJobs("chat_a")[0]?.activity, "starting");
		jobStore.updateJob(job.id, { status: "done" });
		assert.equal(jobStore.listJobsByChat().get("chat_a")?.[0]?.status, "done");
		assert.equal(jobStore.deleteJobsForChat("chat_a"), 1);
		assert.equal(jobStore.listJobsByChat().size, 0);
	});
});
