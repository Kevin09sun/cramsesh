/**
 * SYNC MERGE PINS — the deterministic, order-independent record merge
 * (src/sync/merge.ts): rules for chats, ledgers, generic JSON, raw files,
 * deletions, unparseable JSON, tooNew, plus a seeded randomized property
 * check of order independence, byte determinism, nothing lost, and idempotence
 * when a merge result is merged again with one of its inputs.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { mergeRecord, tooNew } from "../src/sync/merge.ts";
import type { MergeSide, MergeResult } from "../src/sync/types.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytes(value: unknown): Uint8Array {
	if (typeof value === "string") return encoder.encode(value);
	return encoder.encode(JSON.stringify(value, null, "\t"));
}

function text(content: Uint8Array | null): string {
	assert.notEqual(content, null);
	return decoder.decode(content as Uint8Array);
}

function parsed(content: Uint8Array | null): any {
	return JSON.parse(text(content));
}

function side(id: string, createdTime: string, content: Uint8Array | null): MergeSide {
	return { id, createdTime, content };
}

function jsonSide(id: string, createdTime: string, value: unknown): MergeSide {
	return side(id, createdTime, bytes(value));
}

function assertSameResult(a: MergeResult, b: MergeResult): void {
	if (a.content === null || b.content === null) assert.equal(a.content, b.content);
	else assert.deepEqual(Buffer.from(a.content), Buffer.from(b.content));
	assert.equal(a.extra.length, b.extra.length);
	for (let i = 0; i < a.extra.length; i++) {
		assert.equal(a.extra[i]!.path, b.extra[i]!.path);
		assert.deepEqual(Buffer.from(a.extra[i]!.content), Buffer.from(b.extra[i]!.content));
	}
}

describe("mergeRecord basics", () => {
	it("same bytes on all sides return those bytes, any number of sides", () => {
		const c = bytes('{\n\t"a": 1\n}');
		const sides = [
			side("v1", "2026-01-01T00:00:00.000Z", c),
			side("v2", "2026-01-02T00:00:00.000Z", bytes('{\n\t"a": 1\n}')),
		];
		const result = mergeRecord("tests/t.json", sides, null);
		assert.equal(text(result.content), '{\n\t"a": 1\n}');
		assert.deepEqual(result.extra, []);
	});

	it("all deleted stays deleted", () => {
		const result = mergeRecord(
			"tests/t.json",
			[
				side("a", "2026-01-01T00:00:00.000Z", null),
				side("b", "2026-01-02T00:00:00.000Z", null),
			],
			bytes('{"x":1}'),
		);
		assert.equal(result.content, null);
		assert.deepEqual(result.extra, []);
	});

	it("deleted against an unchanged edited side: deletion wins", () => {
		const base = bytes('{\n\t"updatedAt": "2026-01-01T00:00:00.000Z"\n}');
		const result = mergeRecord(
			"tests/t.json",
			[
				side("a", "2026-01-02T00:00:00.000Z", null),
				side("b", "2026-01-03T00:00:00.000Z", base),
			],
			base,
		);
		assert.equal(result.content, null);
	});

	it("deleted against an edited side that differs from base: edit wins", () => {
		const base = bytes('{"updatedAt":"2026-01-01T00:00:00.000Z"}');
		const edited = bytes('{"updatedAt":"2026-01-03T00:00:00.000Z"}');
		const result = mergeRecord(
			"tests/t.json",
			[
				side("a", "2026-01-02T00:00:00.000Z", null),
				side("b", "2026-01-03T00:00:00.000Z", edited),
			],
			base,
		);
		assert.equal(text(result.content), text(edited));
	});

	it("deleted against an edited side with no known base: edit wins", () => {
		const edited = bytes('{"updatedAt":"2026-01-03T00:00:00.000Z"}');
		const result = mergeRecord(
			"tests/t.json",
			[
				side("a", "2026-01-02T00:00:00.000Z", null),
				side("b", "2026-01-03T00:00:00.000Z", edited),
			],
			null,
		);
		assert.equal(text(result.content), text(edited));
	});

	it("unparseable JSON on one side: the parseable side wins", () => {
		const good = bytes('{\n\t"a": 2\n}');
		const result = mergeRecord(
			"tests/t.json",
			[
				side("a", "2026-01-01T00:00:00.000Z", encoder.encode("{oops")),
				side("b", "2026-01-02T00:00:00.000Z", good),
			],
			null,
		);
		assert.equal(text(result.content), text(good));
	});

	it("both unparseable: the one that sorts last (content, then id)", () => {
		const one = encoder.encode("{aaa");
		const two = encoder.encode("{zzz");
		const result = mergeRecord(
			"tests/t.json",
			[side("a", "2026-01-01T00:00:00.000Z", one), side("b", "2026-01-02T00:00:00.000Z", two)],
			null,
		);
		assert.equal(text(result.content), "{zzz");
	});

	it("is independent of the order of sides (byte-identical)", () => {
		const base = { id: "t", title: "T", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", sections: [], version: 1 };
		const a = { ...base, title: "A", updatedAt: "2026-01-02T00:00:00.000Z" };
		const b = { ...base, folder: "F", updatedAt: "2026-01-03T00:00:00.000Z" };
		const sides = [
			jsonSide("v1", "2026-01-02T00:00:00.000Z", a),
			jsonSide("v2", "2026-01-03T00:00:00.000Z", b),
		];
		const forward = mergeRecord("tests/t.json", sides, bytes(base));
		const backward = mergeRecord("tests/t.json", [...sides].reverse(), bytes(base));
		assertSameResult(forward, backward);
		assert.equal(parsed(forward.content).title, "A");
		assert.equal(parsed(forward.content).folder, "F");
	});
});

describe("chats (rule a)", () => {
	const CHAT: any = {
		id: "chat_x",
		title: "Fractions",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		version: 1,
		messages: [
			{ id: "m1", role: "user", content: "hi" },
			{ id: "m2", role: "assistant", content: "hello" },
		],
		turns: [
			{ id: "t1", messageId: "m2", at: "2026-01-01T00:00:01.000Z", model: "p:m", steps: [] },
		],
		extractions: [],
		studyTime: [{ day: "2026-01-01", ms: 1000 }],
		imageSnapshots: {},
		tree: { nodes: [{ id: "n1", title: "N1" }], edges: [], version: 1 },
	};

	it("one side's messages equal base: take the other side's messages", () => {
		const base = structuredClone(CHAT);
		const a = structuredClone(CHAT);
		const b = structuredClone(CHAT);
		b.messages.push({ id: "m3", role: "user", content: "more" });
		b.updatedAt = "2026-01-02T00:00:00.000Z";
		const result = mergeRecord(
			"chats/chat_x.json",
			[
				jsonSide("a", "2026-01-01T00:00:00.000Z", a),
				jsonSide("b", "2026-01-02T00:00:00.000Z", b),
				jsonSide("base", "2026-01-01T00:00:00.000Z", base),
			].slice(0, 2),
			bytes(base),
		);
		assert.deepEqual(parsed(result.content).messages.map((m: any) => m.id), ["m1", "m2", "m3"]);
		assert.equal(parsed(result.content).updatedAt, "2026-01-02T00:00:00.000Z");
	});

	it("prefix extension takes the longer list", () => {
		const base = structuredClone(CHAT);
		const a = structuredClone(CHAT);
		a.messages.push({ id: "m3", role: "user", content: "a" });
		const b = structuredClone(CHAT);
		b.messages.push(
			{ id: "m3", role: "user", content: "a" },
			{ id: "m4", role: "assistant", content: "b" },
		);
		b.updatedAt = "2026-01-03T00:00:00.000Z";
		const result = mergeRecord(
			"chats/chat_x.json",
			[
				jsonSide("a", "2026-01-02T00:00:00.000Z", a),
				jsonSide("b", "2026-01-03T00:00:00.000Z", b),
			],
			bytes(base),
		);
		assert.deepEqual(parsed(result.content).messages.map((m: any) => m.id), ["m1", "m2", "m3", "m4"]);
	});

	it("combines turns/extractions/studyTime/snapshots and the tree rule", () => {
		const base = structuredClone(CHAT);
		const a = structuredClone(CHAT);
		a.updatedAt = "2026-01-02T00:00:00.000Z";
		a.messages.push({ id: "m3", role: "user", content: "a" });
		a.turns.push({ id: "t2", messageId: "m3", at: "2026-01-02T00:00:00.000Z", model: "p:m", steps: [] });
		a.extractions.push({ startedAt: 10, at: "2026-01-02T00:00:00.000Z", durationMs: 1, stages: {} });
		a.studyTime = [{ day: "2026-01-01", ms: 1500 }, { day: "2026-01-02", ms: 500 }];
		a.imageSnapshots = { s1: { mimeType: "image/png", data: "a", width: 1, height: 1 } };
		a.tree = { nodes: [{ id: "n1", title: "N1" }, { id: "n2", title: "A" }], edges: [], version: 2 };

		const b = structuredClone(CHAT);
		b.updatedAt = "2026-01-01T12:00:00.000Z";
		b.turns.push({ id: "t3", messageId: "m2", at: "2026-01-02T00:00:00.000Z", model: "p:m", steps: [] });
		b.extractions.push({ startedAt: 20, at: "2026-01-02T00:00:00.000Z", durationMs: 1, stages: {} });
		b.studyTime = [{ day: "2026-01-01", ms: 1200 }, { day: "2026-01-03", ms: 700 }];
		b.imageSnapshots = { s2: { mimeType: "image/png", data: "b", width: 1, height: 1 } };
		b.tree = { nodes: [{ id: "n1", title: "N1" }, { id: "n9", title: "B" }], edges: [], version: 2 };

		const result = mergeRecord(
			"chats/chat_x.json",
			[
				jsonSide("a", "2026-01-02T00:00:00.000Z", a),
				jsonSide("b", "2026-01-01T12:00:00.000Z", b),
			],
			bytes(base),
		);
		const merged = parsed(result.content);
		assert.equal(merged.messages.at(-1).id, "m3");
		assert.deepEqual(merged.turns.map((t: any) => t.id), ["t1", "t3", "t2"]);
		assert.deepEqual(merged.extractions.map((e: any) => e.startedAt), [10, 20]);
		assert.deepEqual(merged.studyTime, [
			{ day: "2026-01-01", ms: 1000 + 500 + 200 },
			{ day: "2026-01-02", ms: 500 },
			{ day: "2026-01-03", ms: 700 },
		]);
		assert.deepEqual(Object.keys(merged.imageSnapshots).sort(), ["s1", "s2"]);
		// Messages came from a, so the tree follows a (both changed it).
		assert.deepEqual(merged.tree.nodes.map((n: any) => n.id), ["n1", "n2"]);
		assert.equal(result.extra.length, 0);
	});

	it("tree takes the other side when only it changed since base", () => {
		const base = structuredClone(CHAT);
		const a = structuredClone(CHAT);
		a.messages.push({ id: "m3", role: "user", content: "a" });
		a.updatedAt = "2026-01-02T00:00:00.000Z";
		const b = structuredClone(CHAT);
		b.tree = { nodes: [{ id: "n1", title: "N1" }, { id: "n2", title: "B" }], edges: [], version: 2 };
		b.updatedAt = "2026-01-01T12:00:00.000Z";
		const result = mergeRecord(
			"chats/chat_x.json",
			[
				jsonSide("a", "2026-01-02T00:00:00.000Z", a),
				jsonSide("b", "2026-01-01T12:00:00.000Z", b),
			],
			bytes(base),
		);
		const merged = parsed(result.content);
		assert.deepEqual(merged.tree.nodes.map((n: any) => n.id), ["n1", "n2"]);
	});

	it("without base studyTime takes the larger value per day", () => {
		const a = structuredClone(CHAT);
		const b = structuredClone(CHAT);
		a.studyTime = [{ day: "2026-01-01", ms: 800 }];
		b.studyTime = [{ day: "2026-01-01", ms: 1200 }, { day: "2026-01-02", ms: 300 }];
		const result = mergeRecord(
			"chats/chat_x.json",
			[jsonSide("a", "2026-01-02T00:00:00.000Z", a), jsonSide("b", "2026-01-01T12:00:00.000Z", b)],
			null,
		);
		assert.deepEqual(parsed(result.content).studyTime, [
			{ day: "2026-01-01", ms: 1200 },
			{ day: "2026-01-02", ms: 300 },
		]);
	});

	it("diverged conversations: newer keeps the record, older becomes an extra copy", () => {
		const base = structuredClone(CHAT);
		const a = structuredClone(CHAT);
		a.updatedAt = "2026-01-02T00:00:00.000Z";
		a.messages.push({ id: "m3a", role: "user", content: "a path" });
		const b = structuredClone(CHAT);
		b.updatedAt = "2026-01-03T00:00:00.000Z";
		b.messages.push({ id: "m3b", role: "user", content: "b path" });
		const result = mergeRecord(
			"chats/chat_x.json",
			[jsonSide("a", "2026-01-02T00:00:00.000Z", a), jsonSide("b", "2026-01-03T00:00:00.000Z", b)],
			bytes(base),
		);
		const main = parsed(result.content);
		assert.equal(main.id, "chat_x");
		assert.equal(main.messages.at(-1).id, "m3b");
		assert.equal(main.title, "Fractions");
		assert.equal(result.extra.length, 1);
		const extraPath = result.extra[0]!.path;
		const expectedId =
			"chat_copy_" + createHash("sha256").update(`chat_x\n${JSON.stringify(a.messages)}`).digest("hex").slice(0, 12);
		assert.equal(extraPath, `chats/${expectedId}.json`);
		const copy = parsed(result.extra[0]!.content);
		assert.equal(copy.id, expectedId);
		assert.equal(copy.title, "Fractions (other computer)");
		assert.deepEqual(copy.messages.map((m: any) => m.id), ["m1", "m2", "m3a"]);
		assert.equal(copy.updatedAt, "2026-01-02T00:00:00.000Z");
	});

	it("the extra title suffix is not added twice", () => {
		const base = structuredClone(CHAT);
		const a = structuredClone(CHAT);
		a.title = "Fractions";
		a.messages.push({ id: "m3a", role: "user", content: "a" });
		a.updatedAt = "2026-01-04T00:00:00.000Z";
		const b = structuredClone(CHAT);
		b.title = "Fractions (other computer)";
		b.messages.push({ id: "m3b", role: "user", content: "b" });
		b.updatedAt = "2026-01-02T00:00:00.000Z";
		const result = mergeRecord(
			"chats/chat_x.json",
			[jsonSide("a", "2026-01-04T00:00:00.000Z", a), jsonSide("b", "2026-01-02T00:00:00.000Z", b)],
			bytes(base),
		);
		const copy = parsed(result.extra[0]!.content);
		assert.equal(copy.title, "Fractions (other computer)");
	});
});

describe("ledgers (rule b)", () => {
	const n1 = '{"id":"n1","name":"A","createdAt":"2026-01-01T00:00:00.000Z"}';
	const n2 = '{"id":"n2","name":"B","createdAt":"2026-01-02T00:00:00.000Z"}';
	const n3 = '{"id":"n3","name":"C","createdAt":"2026-01-03T00:00:00.000Z"}';
	const baseFile = `${n1}\n${n2}\n`;
	const toBytes = (lines: string[]) => bytes(lines.length === 0 ? "" : lines.join("\n") + "\n");

	it("base line missing from any side is deleted; new lines kept, ordered by time then text", () => {
		const a = `${n1}\n${n3}\n${'{"id":"n4","createdAt":"2026-01-03T00:00:00.000Z"}\n'}`;
		const b = `${n1}\n${n2}\n${'{"id":"n0","createdAt":"2026-01-01T12:00:00.000Z"}\n'}`;
		const result = mergeRecord(
			"graph/nodes.jsonl",
			[
				side("a", "2026-01-04T00:00:00.000Z", bytes(a)),
				side("b", "2026-01-05T00:00:00.000Z", bytes(b)),
			],
			toBytes([n1, n2]),
		);
		const out = text(result.content).trimEnd().split("\n");
		// n2 deleted on a; surviving base line n1 first, then new lines by createdAt.
		assert.deepEqual(out, [
			n1,
			'{"id":"n0","createdAt":"2026-01-01T12:00:00.000Z"}',
			n3,
			'{"id":"n4","createdAt":"2026-01-03T00:00:00.000Z"}',
		]);
		assert.ok(text(result.content).endsWith("\n"));
	});

	it("without base: union, ordered by foldedAt then text", () => {
		const c1 = '{"chatId":"c","foldedAt":"2026-01-02T00:00:00.000Z"}';
		const c2 = '{"chatId":"b","foldedAt":"2026-01-02T00:00:00.000Z"}';
		const c3 = '{"chatId":"a","foldedAt":"2026-01-01T00:00:00.000Z"}';
		const result = mergeRecord(
			"graph/sessions.jsonl",
			[
				side("a", "2026-01-04T00:00:00.000Z", toBytes([c1, c3])),
				side("b", "2026-01-05T00:00:00.000Z", toBytes([c1, c2])),
			],
			null,
		);
		assert.deepEqual(text(result.content).trimEnd().split("\n"), [c3, c2, c1]);
	});

	it("skips blank and torn lines; empty result is an empty file, not null", () => {
		const torn = `${n1}\n\nnot json\n`;
		const result = mergeRecord(
			"graph/nodes.jsonl",
			[
				side("a", "2026-01-04T00:00:00.000Z", bytes(torn)),
				side("b", "2026-01-05T00:00:00.000Z", bytes("{\"broken\":\n")),
			],
			null,
		);
		assert.notEqual(result.content, null);
		assert.equal(text(result.content), `${n1}\n`);

		const deleted = mergeRecord(
			"graph/nodes.jsonl",
			[
				side("a", "2026-01-04T00:00:00.000Z", bytes("")),
				side("b", "2026-01-05T00:00:00.000Z", bytes("\n")),
			],
			bytes(baseFile),
		);
		assert.notEqual(deleted.content, null);
		assert.equal((deleted.content as Uint8Array).length, 0);
	});
});

describe("generic JSON (rule c)", () => {
	const base: any = {
		id: "t",
		title: "Base",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		planConfirmed: false,
		version: 1,
		sections: [
			{
				id: "s1",
				title: "S1",
				points: [
					{
						id: "p1",
						text: "P1",
						source: "src",
						status: "unchecked",
						history: [],
						items: [
							{ id: "i1", text: "I1", status: "unchecked", history: [] },
							{ id: "i2", text: "I2", status: "unchecked", history: [] },
						],
					},
				],
			},
		],
	};

	it("objects merge key by key; removal vs unchanged removes, removal vs changed keeps", () => {
		const a = { ...structuredClone(base), title: "A", folder: "F", updatedAt: "2026-01-02T00:00:00.000Z" };
		const b = structuredClone(base);
		delete b.planConfirmed;
		b.updatedAt = "2026-01-03T00:00:00.000Z";
		// a keeps planConfirmed unchanged, b removed it -> removed.
		// a adds folder; b unchanged -> kept.
		const result = mergeRecord(
			"tests/t.json",
			[jsonSide("a", "2026-01-02T00:00:00.000Z", a), jsonSide("b", "2026-01-03T00:00:00.000Z", b)],
			bytes(base),
		);
		const m = parsed(result.content);
		assert.equal(m.title, "A");
		assert.equal(m.folder, "F");
		assert.equal("planConfirmed" in m, false);
		assert.equal(m.updatedAt, "2026-01-03T00:00:00.000Z");
	});

	it("removed on one side and changed on the other keeps the change", () => {
		const a = structuredClone(base);
		a.title = "Changed";
		a.updatedAt = "2026-01-02T00:00:00.000Z";
		const b = structuredClone(base) as any;
		delete b.title;
		b.updatedAt = "2026-01-03T00:00:00.000Z";
		const result = mergeRecord(
			"tests/t.json",
			[jsonSide("a", "2026-01-02T00:00:00.000Z", a), jsonSide("b", "2026-01-03T00:00:00.000Z", b)],
			bytes(base),
		);
		assert.equal(parsed(result.content).title, "Changed");
	});

	it("attempts recorded on two computers both survive (id arrays + appended histories)", () => {
		const a = structuredClone(base);
		a.sections[0]!.points[0]!.items[0]!.history.push({
			at: "2026-01-02T00:00:00.000Z",
			chatId: "chat_a",
			result: "wrong",
		});
		a.sections[0]!.points[0]!.items[0]!.status = "gap";
		a.updatedAt = "2026-01-02T00:00:00.000Z";
		const b = structuredClone(base);
		b.sections[0]!.points[0]!.items[1]!.history.push({
			at: "2026-01-03T00:00:00.000Z",
			chatId: "chat_b",
			result: "correct",
		});
		b.sections[0]!.points[0]!.items[1]!.status = "solid";
		b.updatedAt = "2026-01-03T00:00:00.000Z";
		// Both also append to the same item.
		a.sections[0]!.points[0]!.items[1]!.history.push({
			at: "2026-01-04T00:00:00.000Z",
			chatId: "chat_a2",
			result: "wrong",
		});
		b.sections[0]!.points[0]!.items[1]!.history.push({
			at: "2026-01-05T00:00:00.000Z",
			chatId: "chat_b2",
			result: "correct",
		});
		const result = mergeRecord(
			"tests/t.json",
			[jsonSide("a", "2026-01-02T00:00:00.000Z", a), jsonSide("b", "2026-01-03T00:00:00.000Z", b)],
			bytes(base),
		);
		const items = parsed(result.content).sections[0].points[0].items;
		assert.equal(items[0].status, "gap");
		// Right, wrong, right again: in the order they happened.
		assert.equal(items[1].status, "fixed-recheck");
		assert.deepEqual(items[0].history.map((h: any) => h.chatId), ["chat_a"]);
		assert.deepEqual(items[1].history.map((h: any) => h.chatId), ["chat_b", "chat_a2", "chat_b2"]);
	});

	it("id-array order is the newer side's order then the rest", () => {
		const a = structuredClone(base);
		a.sections[0]!.points.unshift({ id: "p0", text: "P0", source: "s", status: "unchecked", history: [], items: [] });
		a.sections[0]!.points[0]!.text = "P0";
		a.updatedAt = "2026-01-02T00:00:00.000Z";
		const b = structuredClone(base);
		b.sections[0]!.points.push({ id: "p2", text: "P2", source: "s", status: "unchecked", history: [], items: [] });
		b.updatedAt = "2026-01-03T00:00:00.000Z";
		const result = mergeRecord(
			"tests/t.json",
			[jsonSide("a", "2026-01-02T00:00:00.000Z", a), jsonSide("b", "2026-01-03T00:00:00.000Z", b)],
			bytes(base),
		);
		assert.deepEqual(parsed(result.content).sections[0].points.map((p: any) => p.id), ["p1", "p2", "p0"]);
	});

	it("non-id arrays: both start with base -> base + newer additions + older unique additions", () => {
		const baseArr = { ...structuredClone(base), leftOut: [{ id: "l1", text: "one" }] };
		const a = structuredClone(baseArr);
		a.leftOut = [{ id: "la", text: "a" }, { id: "l1", text: "one" }, { id: "la2", text: "a2" }];
		a.updatedAt = "2026-01-02T00:00:00.000Z";
		const b = structuredClone(baseArr);
		b.leftOut = [{ id: "l1", text: "one" }, { id: "lb", text: "b" }, { id: "la2", text: "a2" }];
		b.updatedAt = "2026-01-03T00:00:00.000Z";
		// Note: leftOut items have ids, so use history instead.
		const hbase = { ...structuredClone(base) };
		(hbase.sections[0]!.points[0]!.items[0]! as any).history = [{ at: "0" }];
		const ha = structuredClone(hbase);
		ha.sections[0]!.points[0]!.items[0]!.history.push({ at: "1" });
		ha.updatedAt = "2026-01-02T00:00:00.000Z";
		const hb = structuredClone(hbase);
		hb.sections[0]!.points[0]!.items[0]!.history.push({ at: "2" }, { at: "1" });
		hb.updatedAt = "2026-01-03T00:00:00.000Z";
		const res = mergeRecord(
			"tests/t.json",
			[jsonSide("a", "2026-01-02T00:00:00.000Z", ha), jsonSide("b", "2026-01-03T00:00:00.000Z", hb)],
			bytes(hbase),
		);
		assert.deepEqual(
			parsed(res.content).sections[0].points[0].items[0].history.map((h: any) => h.at),
			["0", "2", "1"],
		);
	});

	it("non-id arrays that do not share the base prefix take the newer side's array; without base, prefix longer or union", () => {
		const hbase = { ...structuredClone(base) };
		(hbase.sections[0]!.points[0]!.items[0]! as any).history = [{ at: "0" }];
		const ha = structuredClone(hbase);
		ha.sections[0]!.points[0]!.items[0]!.history = [{ at: "x" }];
		ha.updatedAt = "2026-01-02T00:00:00.000Z";
		const hb = structuredClone(hbase);
		hb.sections[0]!.points[0]!.items[0]!.history = [{ at: "0" }, { at: "y" }];
		hb.updatedAt = "2026-01-03T00:00:00.000Z";
		const res = mergeRecord(
			"tests/t.json",
			[jsonSide("a", "2026-01-02T00:00:00.000Z", ha), jsonSide("b", "2026-01-03T00:00:00.000Z", hb)],
			bytes(hbase),
		);
		assert.deepEqual(parsed(res.content).sections[0].points[0].items[0].history, [{ at: "0" }, { at: "y" }]);

		// Without base and no shared prefix: newer side's elements then older unique ones.
		const noBase = mergeRecord(
			"tests/t.json",
			[jsonSide("a", "2026-01-02T00:00:00.000Z", ha), jsonSide("b", "2026-01-03T00:00:00.000Z", hb)],
			null,
		);
		assert.deepEqual(
			parsed(noBase.content).sections[0].points[0].items[0].history.map((h: any) => h.at),
			["0", "y", "x"],
		);

		// Without base and one starts with the other: the longer.
		const prefix = structuredClone(base);
		prefix.sections[0]!.points[0]!.items[0]!.history = [{ at: "0" }];
		prefix.updatedAt = "2026-01-02T00:00:00.000Z";
		const noBasePrefix = mergeRecord(
			"tests/t.json",
			[jsonSide("a", "2026-01-02T00:00:00.000Z", prefix), jsonSide("b", "2026-01-03T00:00:00.000Z", hb)],
			null,
		);
		assert.deepEqual(
			parsed(noBasePrefix.content).sections[0].points[0].items[0].history.map((h: any) => h.at),
			["0", "y"],
		);

		// Without base and no prefix: newer side's elements then older side's not already there.
		const n1 = structuredClone(base);
		n1.sections[0]!.points[0]!.items[0]!.history = [{ at: "n" }, { at: "shared" }];
		n1.updatedAt = "2026-01-02T00:00:00.000Z";
		const n2 = structuredClone(base);
		n2.sections[0]!.points[0]!.items[0]!.history = [{ at: "o" }, { at: "shared" }];
		n2.updatedAt = "2026-01-03T00:00:00.000Z";
		const union = mergeRecord(
			"tests/t.json",
			[jsonSide("a", "2026-01-02T00:00:00.000Z", n1), jsonSide("b", "2026-01-03T00:00:00.000Z", n2)],
			null,
		);
		assert.deepEqual(
			parsed(union.content).sections[0].points[0].items[0].history.map((h: any) => h.at),
			["o", "shared", "n"],
		);
	});

	it("sweep, cheatSheet and cheatSheetBuild are atomic units: newer by their own timestamps", () => {
		const b = structuredClone(base) as any;
		b.sweep = { status: "done", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:00.000Z", fileHashes: { a: "1" } };
		b.cheatSheet = { generatedAt: "2026-01-01T00:00:00.000Z", intro: "old", sections: [{ id: "s1" }] };
		b.cheatSheetBuild = { status: "running", startedAt: "2026-01-01T00:00:00.000Z" };
		const a = structuredClone(b);
		a.updatedAt = "2026-01-05T00:00:00.000Z";
		a.sweep = { status: "done", startedAt: "2026-01-02T00:00:00.000Z", finishedAt: "2026-01-02T00:00:00.000Z", fileHashes: { b: "2" } };
		a.cheatSheet = { generatedAt: "2026-01-02T00:00:00.000Z", intro: "old", sections: [{ id: "s1" }] };
		a.cheatSheetBuild = { status: "running", startedAt: "2026-01-02T00:00:00.000Z" };
		const c = structuredClone(b);
		c.updatedAt = "2026-01-04T00:00:00.000Z";
		c.sweep = { status: "error", startedAt: "2026-01-03T00:00:00.000Z", finishedAt: "2026-01-03T00:00:00.000Z", fileHashes: { c: "3" } };
		c.cheatSheet = { generatedAt: "2026-01-03T00:00:00.000Z", intro: "old", sections: [{ id: "s1" }] };
		c.cheatSheetBuild = { status: "error", startedAt: "2026-01-03T00:00:00.000Z" };
		const res = mergeRecord(
			"tests/t.json",
			[jsonSide("a", "2026-01-05T00:00:00.000Z", a), jsonSide("c", "2026-01-04T00:00:00.000Z", c)],
			bytes(b),
		);
		const m = parsed(res.content);
		// Each unit taken whole from the side with the later unit timestamp,
		// even though side a is "newer" by updatedAt.
		assert.deepEqual(m.sweep.fileHashes, { c: "3" });
		assert.equal(m.cheatSheet.generatedAt, "2026-01-03T00:00:00.000Z");
		assert.equal(m.cheatSheetBuild.status, "error");
	});

	it("positions.json merges map entries by key and keeps the later updatedAt", () => {
		const b = {
			positions: { n1: { x: 0, y: 0 }, n2: { x: 1, y: 1 } },
			updatedAt: "2026-01-01T00:00:00.000Z",
		};
		const a = { positions: { n1: { x: 5, y: 5 } }, updatedAt: "2026-01-02T00:00:00.000Z" };
		const c = { positions: { n2: { x: 2, y: 2 }, n3: { x: 3, y: 3 } }, updatedAt: "2026-01-03T00:00:00.000Z" };
		const res = mergeRecord(
			"graph/positions.json",
			[jsonSide("a", "2026-01-02T00:00:00.000Z", a), jsonSide("c", "2026-01-03T00:00:00.000Z", c)],
			bytes(b),
		);
		const m = parsed(res.content);
		assert.deepEqual(m.positions.n1, { x: 5, y: 5 });
		assert.deepEqual(m.positions.n2, { x: 2, y: 2 });
		assert.deepEqual(m.positions.n3, { x: 3, y: 3 });
		assert.equal(m.updatedAt, "2026-01-03T00:00:00.000Z");
	});
});

describe("raw paths (rule d)", () => {
	it("takes the newer side by createdTime, ignoring base", () => {
		const result = mergeRecord(
			"tests/t1/sweep/abc.md",
			[
				side("a", "2026-01-02T00:00:00.000Z", bytes("# old")),
				side("b", "2026-01-03T00:00:00.000Z", bytes("# new")),
			],
			bytes("# base"),
		);
		assert.equal(text(result.content), "# new");
		assert.deepEqual(result.extra, []);
	});
});

describe("tooNew", () => {
	it("detects newer chat, graph format, tests, ap, ap-index and source-organization versions", () => {
		assert.equal(tooNew("chats/c.json", bytes({ version: 2 })), true);
		assert.equal(tooNew("chats/c.json", bytes({ version: 1 })), false);
		assert.equal(tooNew("chats/c.json", bytes({})), false);
		assert.equal(tooNew("chats/c.json", bytes({ version: "2" })), false);
		assert.equal(tooNew("chats/c.json", encoder.encode("not json")), false);
		assert.equal(tooNew("graph/format.json", bytes({ version: 2 })), true);
		assert.equal(tooNew("graph/format.json", bytes({ version: 1 })), false);
		assert.equal(tooNew("tests/t.json", bytes({ version: 2 })), true);
		assert.equal(tooNew("tests/t.json", bytes({ version: 1 })), false);
		assert.equal(tooNew("ap/c.json", bytes({ version: 2 })), true);
		assert.equal(tooNew("ap-index/c.json", bytes({ version: 2 })), true);
		assert.equal(tooNew("graph/source-organization.json", bytes({ version: 2 })), true);
		assert.equal(tooNew("graph/source-organization.json", bytes({ version: 1 })), false);
		assert.equal(tooNew("graph/nodes.jsonl", bytes({ version: 99 })), false);
		assert.equal(tooNew("tests/t1/sweep/a.md", encoder.encode("x")), false);
	});
});

// ─── randomized property test ────────────────────────────────────────────────

function makeRng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function iso(dayOffset: number, msOffset: number): string {
	return new Date(Date.UTC(2026, 0, 1 + dayOffset, 0, 0, 0, msOffset)).toISOString();
}

function permutations<T>(items: T[]): T[][] {
	if (items.length <= 1) return [items];
	const out: T[][] = [];
	for (let i = 0; i < items.length; i++) {
		const rest = [...items.slice(0, i), ...items.slice(i + 1)];
		for (const p of permutations(rest)) out.push([items[i]!, ...p]);
	}
	return out;
}

describe("randomized merge properties (fixed seed)", () => {
	it("order independence, byte determinism, nothing lost, and merge-again idempotence", () => {
		const rand = makeRng(0x5eed1234);
		const pick = (n: number) => Math.floor(rand() * n);

		for (let trial = 0; trial < 30; trial++) {
			const sideCount = 2 + pick(2);
			const allPaths: Array<{
				path: string;
				sides: MergeSide[];
				base: Uint8Array | null;
				addedCheck: (result: MergeResult, sides: MergeSide[]) => void;
			}> = [];

			// --- chats ---
			{
				const baseChat: any = {
					id: `chat_${trial}`,
					title: "Chat",
					createdAt: iso(0, 0),
					updatedAt: iso(0, 0),
					version: 1,
					messages: [
						{ id: "m0", role: "user", content: "start" },
						{ id: "m1", role: "assistant", content: "ok" },
					],
					turns: [{ id: "t0", messageId: "m1", at: iso(0, 1), model: "p:m", steps: [] }],
					extractions: [],
					studyTime: [{ day: "2026-01-01", ms: 100 }],
					imageSnapshots: {},
					tree: { nodes: [{ id: "n1", title: "N" }], edges: [], version: 1 },
				};
				const baseBytes = bytes(baseChat);
				const sides: MergeSide[] = [];
				const addedMsgIds: string[] = [];
				for (let s = 0; s < sideCount; s++) {
					const chat = structuredClone(baseChat);
					chat.updatedAt = iso(s + 1, s * 37);
					const mode = pick(3);
					if (mode === 0) {
						// Extend the conversation.
						const id = `m_${s}_new`;
						chat.messages.push({ id, role: "user", content: `side ${s}` });
						addedMsgIds.push(id);
					} else if (mode === 1) {
						// Branch from an earlier point (forces divergence).
						const id = `m_${s}_branch`;
						chat.messages = [...chat.messages.slice(0, 1), { id, role: "user", content: `branch ${s}` }];
						addedMsgIds.push(id);
					} else {
						// Extend with two messages and touch turns/study time.
						const id1 = `m_${s}_a`;
						const id2 = `m_${s}_b`;
						chat.messages.push(
							{ id: id1, role: "user", content: "a" },
							{ id: id2, role: "assistant", content: "b" },
						);
						addedMsgIds.push(id1, id2);
					}
					chat.turns.push({ id: `t_${s}`, messageId: chat.messages.at(-1).id, at: iso(5, s), model: "p:m", steps: [] });
					chat.extractions.push({ startedAt: trial * 100 + s, at: iso(5, s), durationMs: 1, stages: {} });
					chat.studyTime = [{ day: "2026-01-01", ms: baseChat.studyTime[0].ms + 10 * (s + 1) }];
					chat.imageSnapshots = { [`snap_${s}`]: { mimeType: "image/png", data: `d${s}`, width: 1, height: 1 } };
					sides.push(jsonSide(`v${s}`, iso(s + 1, 0), chat));
				}
				allPaths.push({
					path: `chats/chat_${trial}.json`,
					sides,
					base: baseBytes,
					addedCheck: (result) => {
						const found = new Set<string>();
						const collect = (content: Uint8Array) => {
							const rec = JSON.parse(text(content));
							for (const m of rec.messages ?? []) if (typeof m.id === "string") found.add(m.id);
						};
						collect(result.content as Uint8Array);
						for (const extra of result.extra) collect(extra.content);
						for (const id of addedMsgIds) {
							assert.ok(found.has(id), `trial ${trial}: message ${id} survived in content or extra`);
						}
					},
				});
			}

			// --- tests ---
			{
				const baseTest: any = {
					id: `test_${trial}`,
					title: "Test",
					createdAt: iso(0, 0),
					updatedAt: iso(0, 0),
					planConfirmed: true,
					version: 1,
					sections: [
						{
							id: "s1",
							title: "Section",
							points: [
								{
									id: "p1",
									text: "Point",
									source: "src",
									status: "unchecked",
									history: [],
									items: [
										{ id: "i1", text: "I1", status: "unchecked", history: [] },
										{ id: "i2", text: "I2", status: "unchecked", history: [] },
										{ id: "i3", text: "I3", status: "unchecked", history: [] },
									],
								},
								{
									id: "p2",
									text: "Point 2",
									source: "src",
									status: "unchecked",
									history: [],
									items: [{ id: "i4", text: "I4", status: "unchecked", history: [] }],
								},
							],
						},
					],
				};
				const baseBytes = bytes(baseTest);
				const sides: MergeSide[] = [];
				const addedAttempts: Array<{ chatId: string; at: string }> = [];
				for (let s = 0; s < sideCount; s++) {
					const rec = structuredClone(baseTest);
					rec.updatedAt = iso(s + 1, s * 11);
					if (pick(2) === 0) rec.title = `Test ${s}`;
					const point = rec.sections[0].points[pick(2)];
					const item = point.items[pick(point.items.length)];
					const count = 1 + pick(2);
					for (let k = 0; k < count; k++) {
						const attempt = {
							at: iso(10 + s, 100 + k),
							chatId: `chat_${trial}_${s}_${k}`,
							result: pick(2) === 0 ? "correct" : "wrong",
						};
						item.history.push(attempt);
						item.status = attempt.result === "correct" ? "solid" : "gap";
						addedAttempts.push({ chatId: attempt.chatId, at: attempt.at });
					}
					for (const p of rec.sections[0].points) {
						p.history = p.items
							.flatMap((it: any) => it.history)
							.sort((x: any, y: any) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0));
						p.status = p.items.some((it: any) => it.status === "gap")
							? "gap"
							: p.items.every((it: any) => it.status === "solid")
								? "solid"
								: "unchecked";
					}
					sides.push(jsonSide(`v${s}`, iso(s + 1, 0), rec));
				}
				allPaths.push({
					path: `tests/test_${trial}.json`,
					sides,
					base: baseBytes,
					addedCheck: (result) => {
						const merged = parsed(result.content);
						const seen = new Set<string>();
						const walk = (v: unknown) => {
							if (Array.isArray(v)) {
								for (const el of v) walk(el);
							} else if (v && typeof v === "object") {
								const o = v as any;
								if (typeof o.chatId === "string" && typeof o.at === "string" && typeof o.result === "string") {
									seen.add(`${o.chatId}@${o.at}`);
								}
								for (const val of Object.values(o)) walk(val);
							}
						};
						walk(merged);
						for (const attempt of addedAttempts) {
							assert.ok(seen.has(`${attempt.chatId}@${attempt.at}`), `trial ${trial}: attempt survived`);
						}
					},
				});
			}

			// --- ledgers ---
			{
				const baseLines = [0, 1, 2].map(
					(i) => JSON.stringify({ id: `n${i}`, name: `N${i}`, createdAt: iso(i, 0) }),
				);
				const baseBytes = bytes(baseLines.join("\n") + "\n");
				const sides: MergeSide[] = [];
				const addedLines: string[] = [];
				for (let s = 0; s < sideCount; s++) {
					const kept = baseLines.filter(() => pick(4) !== 0);
					const fresh: string[] = [];
					const freshCount = pick(3);
					for (let k = 0; k < freshCount; k++) {
						const line = JSON.stringify({
							id: `new_${s}_${k}`,
							name: `New ${s} ${k}`,
							createdAt: iso(3 + pick(3), s * 13 + k),
						});
						fresh.push(line);
						addedLines.push(line);
					}
					// Keep base order, then append new lines in the side.
					const file = [...kept, ...fresh].join("\n");
					sides.push(side(`v${s}`, iso(s + 1, 0), bytes(file === "" ? "" : file + "\n")));
				}
				allPaths.push({
					path: "graph/nodes.jsonl",
					sides,
					base: baseBytes,
					addedCheck: (result) => {
						const outLines = new Set(text(result.content).split("\n").filter((l) => l !== ""));
						for (const line of addedLines) {
							assert.ok(outLines.has(line), `trial ${trial}: ledger line survived`);
						}
					},
				});
			}

			for (const { path, sides, base, addedCheck } of allPaths) {
				const results = permutations(sides).map((ordered) => mergeRecord(path, ordered, base));
				for (let i = 1; i < results.length; i++) {
					assertSameResult(results[0]!, results[i]!);
				}
				const result = results[0]!;
				addedCheck(result, sides);

				// Merge the result again with one of its inputs (base = that input).
				if (result.content !== null) {
					const input = sides.find((s) => s.content !== null)!;
					const inputAsResult = side("merged", iso(0, 0), result.content);
					const again = mergeRecord(path, [inputAsResult, input], input.content);
					assert.notEqual(again.content, null);
					assert.deepEqual(
						Buffer.from(again.content as Uint8Array),
						Buffer.from(result.content as Uint8Array),
						`trial ${trial} ${path}: merging the result with an input returns the result`,
					);
				}
			}
		}
	});
});
