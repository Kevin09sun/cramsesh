/**
 * The sync core against an in-memory Drive and several data folders.
 * The point of every test: nothing the learner made may disappear.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createSyncEngine, syncsPath, type SyncEngineOptions } from "../src/sync/engine.ts";
import { mergeRecord, tooNew } from "../src/sync/merge.ts";
import { SyncError, versionKey, type RemoteStore, type RemoteVersion } from "../src/sync/types.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-sync-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

function fakeDrive() {
	const files = new Map<string, { version: RemoteVersion; content: Uint8Array }>();
	let serial = 0;
	const drive = {
		files,
		accountId: "learner",
		/** Throws before (or after) the n-th call from now, like a lost connection. */
		failAfter: Infinity,
		loseAnswer: false,
		step<T>(work: () => T): T {
			if (drive.failAfter-- <= 0) {
				if (drive.loseAnswer) work();
				throw new SyncError("offline");
			}
			return work();
		},
		onRead: null as null | (() => void),
		live: (record: string) => {
			const group = [...files.values()].filter((file) => file.version.path === record);
			const named = new Set(group.flatMap((file) => file.version.ancestors));
			return group.filter((file) => !named.has(versionKey(file.version.id)));
		},
	};
	const store: RemoteStore = {
		account: async () => ({ id: drive.accountId, email: null }),
		list: async () => drive.step(() => [...files.values()].map((file) => structuredClone(file.version))),
		read: async (id) => {
			drive.onRead?.();
			return drive.step(() => {
				const file = files.get(id);
				if (!file) throw new SyncError("gone");
				return file.content;
			});
		},
		create: async ({ path: record, ancestors, content }) => drive.step(() => {
			assert.ok(ancestors.length <= 60);
			const id = `file-${++serial}-${createHash("sha1").update(`${serial}`).digest("hex")}`;
			const version = { id, path: record, ancestors, md5: content ? createHash("md5").update(content).digest("hex") : "", deleted: content === null, createdTime: new Date(1_800_000_000_000 + serial * 1000).toISOString() };
			files.set(id, { version, content: content ?? new Uint8Array() });
			return structuredClone(version);
		}),
		remove: async (id) => drive.step(() => void files.delete(id)),
	};
	return { drive, store };
}

let folders = 0;
function computer(store: RemoteStore, options: Partial<SyncEngineOptions> = {}, dataDir = path.join(root, `computer-${++folders}`)) {
	fs.mkdirSync(dataDir, { recursive: true });
	const make = () => createSyncEngine({ dataDir, remote: store, merge: mergeRecord, tooNew, busy: () => false, unfinished: () => false, ...options });
	let engine = make();
	const file = (record: string) => path.join(dataDir, record);
	return {
		dataDir,
		pass: () => engine.pass(),
		restart: () => { engine = make(); },
		write(record: string, value: unknown) {
			fs.mkdirSync(path.dirname(file(record)), { recursive: true });
			fs.writeFileSync(file(record), typeof value === "string" ? value : JSON.stringify(value, null, "\t"));
		},
		read: (record: string) => fs.existsSync(file(record)) ? fs.readFileSync(file(record), "utf8") : null,
		json: (record: string) => JSON.parse(fs.readFileSync(file(record), "utf8")),
		remove: (record: string) => fs.rmSync(file(record)),
		list: (folder: string) => fs.existsSync(file(folder)) ? fs.readdirSync(file(folder)).sort() : [],
	};
}
type Computer = ReturnType<typeof computer>;

const chat = (id: string, texts: string[], extra: object = {}) => ({
	id, title: "Vectors", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: `2026-12-01T00:00:${String(texts.length).padStart(2, "0")}.000Z`,
	messages: texts.map((text) => ({ id: `m_${text}`, role: "user", content: text, timestamp: 1 })), version: 1, ...extra,
});
const texts = (value: { messages: { content: string }[] }) => value.messages.map((message) => message.content);
const settle = async (...computers: Computer[]) => { for (let round = 0; round < 4; round++) for (const one of computers) await one.pass(); };

describe("sync engine", () => {
	it("knows what travels and refuses every other path", () => {
		for (const yes of ["chats/chat_a.json", "jobs/job_1.json", "tests/t_1.json", "tests/t_1/sweep/abc123.md", "ap/ap_1.json", "ap-index/ap_1.json", "graph/nodes.jsonl", "graph/positions.json", "speed-tests/runs/r.json"]) assert.ok(syncsPath(yes), yes);
		for (const no of ["settings.json", "../chats/a.json", "chats/../settings.json", "chats/a/b.json", "chats/..json", "chats\\a.json", "ap-papers/x/a.pdf", "ap-papers/a.json", "browser-maps.json", "prompts/x.md", "graph/render-settings.json", ".sync/state.json", "chats/a.json.tmp-1", "debug/a.json", "/chats/a.json", "chats/a.json\n"]) assert.ok(!syncsPath(no), no);
	});

	it("a new computer gets everything, and a deletion reaches both", async () => {
		const { store, drive } = fakeDrive();
		const a = computer(store), b = computer(store);
		a.write("chats/chat_1.json", chat("chat_1", ["hello"]));
		a.write("graph/nodes.jsonl", '{"id":"n1","createdAt":"1"}\n');
		a.write("settings.json", { secret: true });
		await a.pass();
		assert.deepEqual((await b.pass()).applied.sort(), ["chats/chat_1.json", "graph/nodes.jsonl"]);
		assert.equal(b.read("chats/chat_1.json"), a.read("chats/chat_1.json"));
		assert.equal(b.read("settings.json"), null);
		b.remove("chats/chat_1.json");
		await settle(b, a);
		assert.equal(a.read("chats/chat_1.json"), null);
		assert.ok(![...drive.files.values()].some((file) => Buffer.from(file.content).includes("hello")), "a deleted chat leaves nothing in Drive");
		assert.ok(!fs.existsSync(path.join(a.dataDir, ".sync/base")) || !fs.readdirSync(path.join(a.dataDir, ".sync/base")).some((file) => fs.readFileSync(path.join(a.dataDir, ".sync/base", file), "utf8").includes("hello")), "nor in the merge origins");
	});

	it("does nothing when nothing changed", async () => {
		const { store } = fakeDrive();
		const a = computer(store), b = computer(store);
		a.write("chats/chat_1.json", chat("chat_1", ["hello"]));
		await settle(a, b);
		for (const one of [a, b]) assert.deepEqual(await one.pass(), { applied: [], uploaded: 0, updateApp: false, waiting: 0 });
	});

	it("joins two computers that both already have data", async () => {
		const { store } = fakeDrive();
		const a = computer(store), b = computer(store);
		a.write("chats/chat_a.json", chat("chat_a", ["a"]));
		b.write("chats/chat_b.json", chat("chat_b", ["b"]));
		a.write("graph/nodes.jsonl", '{"id":"n1","createdAt":"1"}\n');
		b.write("graph/nodes.jsonl", '{"id":"n2","createdAt":"2"}\n');
		await settle(a, b);
		for (const one of [a, b]) {
			assert.deepEqual(one.list("chats"), ["chat_a.json", "chat_b.json"]);
			assert.equal(one.read("graph/nodes.jsonl"), '{"id":"n1","createdAt":"1"}\n{"id":"n2","createdAt":"2"}\n');
		}
	});

	it("keeps both conversations when a chat went on in two places", async () => {
		const { store } = fakeDrive();
		const a = computer(store), b = computer(store);
		a.write("chats/chat_1.json", chat("chat_1", ["start"]));
		await settle(a, b);
		a.write("chats/chat_1.json", chat("chat_1", ["start", "from a"]));
		b.write("chats/chat_1.json", chat("chat_1", ["start", "from b", "more b"]));
		await settle(a, b);
		assert.deepEqual(a.list("chats"), b.list("chats"));
		const all = a.list("chats").map((file) => texts(a.json(`chats/${file}`)));
		assert.equal(all.length, 2, "exactly one copy, however many computers merged");
		assert.deepEqual(all.sort((x, y) => x.length - y.length), [["start", "from a"], ["start", "from b", "more b"]]);
	});

	it("an edit survives a deletion made elsewhere", async () => {
		const { store } = fakeDrive();
		const a = computer(store), b = computer(store);
		a.write("chats/chat_1.json", chat("chat_1", ["start"]));
		await settle(a, b);
		a.remove("chats/chat_1.json");
		b.write("chats/chat_1.json", chat("chat_1", ["start", "important"]));
		await settle(a, b);
		for (const one of [a, b]) assert.deepEqual(texts(one.json("chats/chat_1.json")), ["start", "important"]);
	});

	it("a line one computer never had is not taken for a deleted one", async () => {
		const { store } = fakeDrive();
		const a = computer(store), b = computer(store);
		const line = (id: string) => `{"id":"${id}","createdAt":"${id}"}\n`;
		a.write("graph/nodes.jsonl", line("n1"));
		await settle(a, b);
		a.write("graph/nodes.jsonl", line("n1") + line("n2"));
		await a.pass(); // a now agrees on n1+n2; b changes the older version
		b.write("graph/nodes.jsonl", line("n1") + line("n3"));
		await settle(b, a);
		for (const one of [a, b]) assert.equal(one.read("graph/nodes.jsonl"), line("n1") + line("n2") + line("n3"));
	});

	it("a wiped data folder is a first sync, not a mass deletion", async () => {
		const { store } = fakeDrive();
		const a = computer(store), b = computer(store);
		a.write("chats/chat_1.json", chat("chat_1", ["hello"]));
		await settle(a, b);
		fs.rmSync(a.dataDir, { recursive: true });
		fs.mkdirSync(a.dataDir);
		a.restart();
		await settle(a, b);
		assert.ok(a.read("chats/chat_1.json") && b.read("chats/chat_1.json"));
	});

	it("cleared app data in Drive is filled again, never applied as a deletion", async () => {
		const { store, drive } = fakeDrive();
		let clock = 0;
		const a = computer(store, { now: () => clock });
		a.write("chats/chat_1.json", chat("chat_1", ["hello"]));
		await a.pass();
		drive.files.clear();
		clock += 3_600_000;
		await a.pass();
		assert.ok(a.read("chats/chat_1.json"));
		assert.equal(drive.live("chats/chat_1.json").length, 1);
	});

	for (const lost of [["chats"], [".sync", "chats"]]) it(`folders that vanish while the app runs come back (${lost.join(" and ")})`, async () => {
		const { store } = fakeDrive();
		const a = computer(store), b = computer(store);
		for (const id of ["chat_1", "chat_2"]) a.write(`chats/${id}.json`, chat(id, ["hello"]));
		await settle(a, b);
		for (const folder of lost) fs.rmSync(path.join(b.dataDir, folder), { recursive: true });
		await settle(b, a);
		for (const one of [a, b]) for (const id of ["chat_1", "chat_2"]) assert.deepEqual(texts(one.json(`chats/${id}.json`)), ["hello"]);
	});

	it("a folder that lost its many records at once comes back, one deleted by hand does not", async () => {
		const { store } = fakeDrive();
		const a = computer(store), b = computer(store);
		const ids = Array.from({ length: 12 }, (_, i) => `chat_${i}`);
		for (const id of ids) a.write(`chats/${id}.json`, chat(id, ["hello"]));
		await settle(a, b);
		b.remove("chats/chat_0.json");
		await settle(b, a);
		assert.equal(a.list("chats").length, 11);
		for (const id of ids.slice(1)) b.remove(`chats/${id}.json`);
		await settle(b, a);
		assert.equal(a.list("chats").length, 11);
		assert.equal(b.list("chats").length, 11);
	});

	it("deleting a test with many read files stays deleted, and a lost graph file comes back", async () => {
		const { store } = fakeDrive();
		const a = computer(store), b = computer(store);
		a.write("tests/test_1.json", { version: 1, id: "test_1" });
		a.write("graph/nodes.jsonl", '{"id":"n1"}\n');
		for (let i = 0; i < 12; i++) a.write(`tests/test_1/sweep/file${i}.md`, `text ${i}`);
		await settle(a, b);
		b.remove("tests/test_1.json");
		fs.rmSync(path.join(b.dataDir, "tests/test_1"), { recursive: true });
		b.remove("graph/nodes.jsonl");
		await settle(b, a);
		for (const one of [a, b]) {
			assert.equal(one.read("tests/test_1.json"), null);
			assert.equal(one.read("tests/test_1/sweep/file3.md"), null);
			assert.ok(one.read("graph/nodes.jsonl")?.includes("n1"));
		}
	});

	it("a listing without a checksum stops the pass instead of deleting", async () => {
		const { store, drive } = fakeDrive();
		const a = computer(store), b = computer(store);
		a.write("chats/chat_1.json", chat("chat_1", ["hello"]));
		await settle(a, b);
		a.write("chats/chat_1.json", chat("chat_1", ["hello", "more"]));
		await a.pass();
		for (const file of drive.files.values()) file.version.md5 = "";
		await assert.rejects(b.pass(), SyncError);
		assert.deepEqual(texts(b.json("chats/chat_1.json")), ["hello"]);
	});

	it("another Google account gets its own full sync", async () => {
		const first = fakeDrive(), second = fakeDrive();
		second.drive.accountId = "other";
		let current = first.store;
		const a = computer(new Proxy({} as RemoteStore, { get: (_, key) => Reflect.get(current, key) }));
		a.write("chats/chat_1.json", chat("chat_1", ["hello"]));
		await a.pass();
		current = second.store;
		await a.pass();
		assert.equal(second.drive.live("chats/chat_1.json").length, 1);
		assert.ok(a.read("chats/chat_1.json"));
	});

	it("leaves records alone while they are being written, and never overwrites a newer file", async () => {
		const { store, drive } = fakeDrive();
		let busy = true;
		const a = computer(store), b = computer(store, { busy: () => busy });
		a.write("chats/chat_1.json", chat("chat_1", ["one"]));
		await a.pass();
		assert.equal((await b.pass()).waiting, 1);
		assert.equal(b.read("chats/chat_1.json"), null);
		busy = false;
		await b.pass();
		a.write("chats/chat_1.json", chat("chat_1", ["one", "two"]));
		await a.pass();
		// The learner writes on b while the download is under way.
		drive.onRead = () => { drive.onRead = null; b.write("chats/chat_1.json", chat("chat_1", ["one", "typed meanwhile"])); };
		await b.pass();
		assert.deepEqual(texts(b.json("chats/chat_1.json")), ["one", "typed meanwhile"]);
		await settle(b, a);
		assert.deepEqual(a.list("chats").flatMap((file) => texts(a.json(`chats/${file}`))).sort(), ["one", "one", "two", "typed meanwhile"]);
	});

	it("does not share unfinished work", async () => {
		const { store, drive } = fakeDrive();
		const a = computer(store, { unfinished: (_, content) => Buffer.from(content).includes('"running"') });
		a.write("jobs/job_1.json", { id: "job_1", status: "running" });
		assert.equal((await a.pass()).uploaded, 0);
		a.write("jobs/job_1.json", { id: "job_1", status: "done" });
		await a.pass();
		assert.equal(drive.live("jobs/job_1.json").length, 1);
	});

	it("holds back minor changes, but not when something else changed", async () => {
		const { store } = fakeDrive();
		let clock = 0;
		const a = computer(store, { now: () => clock, minor: (_, content, before) => JSON.stringify(JSON.parse(Buffer.from(content).toString()).messages) === JSON.stringify(JSON.parse(Buffer.from(before).toString()).messages) });
		a.write("chats/chat_1.json", chat("chat_1", ["one"]));
		await a.pass();
		a.write("chats/chat_1.json", chat("chat_1", ["one"], { studyTime: [{ day: "d", ms: 1 }] }));
		assert.equal((await a.pass()).uploaded, 0);
		clock += 11 * 60_000;
		assert.equal((await a.pass()).uploaded, 1);
		a.write("chats/chat_1.json", chat("chat_1", ["one", "two"]));
		assert.equal((await a.pass()).uploaded, 1);
	});

	it("does not touch records from a newer app", async () => {
		const { store } = fakeDrive();
		const a = computer(store, { tooNew: () => false }), b = computer(store);
		a.write("chats/chat_1.json", { ...chat("chat_1", ["x"]), version: 99 });
		a.write("graph/format.json", { version: 99 });
		a.write("graph/nodes.jsonl", '{"new":"format"}\n');
		await a.pass();
		b.write("graph/nodes.jsonl", '{"id":"n1","createdAt":"1"}\n');
		const result = await b.pass();
		assert.equal(result.updateApp, true);
		assert.equal(b.read("chats/chat_1.json"), null);
		assert.equal(b.read("graph/nodes.jsonl"), '{"id":"n1","createdAt":"1"}\n');
	});

	it("random work on three computers with lost connections and restarts loses nothing", { timeout: 120_000 }, async () => {
		for (let seed = 1; seed <= 25; seed++) {
			let x = seed * 7919;
			const random = (n: number) => { x = (x * 1103515245 + 12345) % 2147483648; return Math.floor(x / 65536) % n; };
			const { store, drive } = fakeDrive();
			const all = [computer(store), computer(store), computer(store)];
			const written = new Set<string>(), lines = new Set<string>(), deletedLines = new Set<string>();
			let serial = 0;
			for (let step = 0; step < 60; step++) {
				const one = all[random(3)]!;
				const id = `chat_${random(3)}`;
				const what = random(10);
				if (what < 4) {
					const before = one.read(`chats/${id}.json`);
					const text = `s${seed}t${++serial}`;
					const messages = before ? texts(JSON.parse(before)) : [];
					one.write(`chats/${id}.json`, { ...chat(id, [...messages, text]), updatedAt: new Date(1_800_000_000_000 + serial * 1000).toISOString() });
					written.add(text);
				} else if (what < 6) {
					const text = `{"id":"n${++serial}","createdAt":"${String(serial).padStart(5, "0")}"}`;
					one.write("graph/nodes.jsonl", `${one.read("graph/nodes.jsonl") ?? ""}${text}\n`);
					lines.add(text);
				} else if (what === 6) {
					const have = (one.read("graph/nodes.jsonl") ?? "").split("\n").filter(Boolean);
					if (have.length > 0) {
						const gone = have.splice(random(have.length), 1)[0]!;
						deletedLines.add(gone);
						one.write("graph/nodes.jsonl", have.map((line) => `${line}\n`).join(""));
					}
				} else {
					drive.failAfter = random(3) === 0 ? random(6) : Infinity;
					drive.loseAnswer = random(2) === 0;
					await one.pass().catch((error) => assert.ok(error instanceof SyncError));
					drive.failAfter = Infinity;
					if (random(3) === 0) one.restart();
				}
			}
			await settle(...all);
			for (const one of all) {
				const found = new Set(one.list("chats").flatMap((file) => texts(one.json(`chats/${file}`))));
				for (const text of written) assert.ok(found.has(text), `seed ${seed}: message ${text} is gone`);
				const nodes = new Set((one.read("graph/nodes.jsonl") ?? "").split("\n").filter(Boolean));
				for (const line of lines) if (!deletedLines.has(line)) assert.ok(nodes.has(line), `seed ${seed}: line ${line} is gone`);
				assert.deepEqual(one.list("chats").map((file) => one.read(`chats/${file}`)), all[0]!.list("chats").map((file) => all[0]!.read(`chats/${file}`)), `seed ${seed}: the computers agree`);
				assert.equal(one.read("graph/nodes.jsonl"), all[0]!.read("graph/nodes.jsonl"));
				assert.deepEqual(await one.pass(), { applied: [], uploaded: 0, updateApp: false, waiting: 0 }, `seed ${seed}: at rest`);
			}
			for (const file of drive.files.values()) assert.ok(drive.live(file.version.path).some((live) => live.version.id === file.version.id), "no superseded version is left behind");
		}
	});
});
