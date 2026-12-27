/** Two computers change the same test, course or folder list: what comes out
 *  is a record the app itself accepts, with everybody's answers in it. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseSourceOrganization, type SourceOrganization } from "../src/core/source-organization.ts";
import { applyItemResults, forgetChatInPoint, type AnswerResult, type TestPoint } from "../src/core/test-prep.ts";
import { mergeRecord } from "../src/sync/merge.ts";

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
/** Merged both ways round, which must give the same. */
function merged(path: string, a: unknown, b: unknown, base: unknown) {
	const sides = [a, b].map((value, i) => ({ id: `v${i}`, createdTime: `2026-12-27T00:00:0${i}Z`, content: bytes(value) }));
	const origin = base === null ? null : bytes(base);
	const one = mergeRecord(path, sides, origin), other = mergeRecord(path, [...sides].reverse(), origin);
	assert.deepEqual(one, other);
	return JSON.parse(new TextDecoder().decode(one.content!));
}

const at = (minute: number) => `2026-12-27T10:${String(minute).padStart(2, "0")}:00.000Z`;
const blank: TestPoint = { id: "p", text: "P", source: "s", status: "unchecked", history: [], items: [{ id: "i", text: "I", status: "unchecked", history: [] }, { id: "j", text: "J", status: "unchecked", history: [] }] };
const answer = (point: TestPoint, chatId: string, minute: number, result: AnswerResult = "correct", itemId = "i") => applyItemResults(point, [{ itemId, result }], chatId, at(minute));
const test = (point: TestPoint, minute: number, extra: object = {}) => ({ id: "t", version: 1, updatedAt: at(minute), sections: [{ id: "s", title: "S", points: [point] }], ...extra });
const pointOf = (record: ReturnType<typeof test>) => record.sections[0]!.points[0]!;
const chatsOf = (point: TestPoint) => point.items[0]!.history.map((entry) => entry.chatId);

describe("answers from two computers", () => {
	const base = answer(blank, "old", 1);
	for (const [name, deletedAt, answeredAt] of [["deletion later", 9, 5], ["answer later", 5, 9]] as const) {
		it(`a deleted session's answers go, the other computer's new answer stays (${name})`, () => {
			const point = pointOf(merged("tests/t.json", test(forgetChatInPoint(base, "old"), deletedAt), test(answer(base, "new", answeredAt, "wrong"), answeredAt), test(base, 1)));
			assert.deepEqual(chatsOf(point), ["new"]);
			assert.equal(point.items[0]!.status, "gap");
			assert.equal(point.status, "gap");
			assert.deepEqual(point.history, point.items[0]!.history);
		});
	}

	it("both answered: all answers in order, with the status they lead to", () => {
		const gap = answer(blank, "old", 1, "wrong");
		const a = answer(gap, "A", 5), b = answer(gap, "B", 7);
		const point = pointOf(merged("tests/t.json", test(a, 5), test(b, 7), test(gap, 1)));
		const inOrder = answer(a, "B", 7);
		assert.deepEqual(point.items, JSON.parse(JSON.stringify(inOrder.items)));
		assert.equal(point.items[0]!.status, "solid", "fixed on one, confirmed on the other");
	});

	it("answers to different items both count, also without a shared origin", () => {
		for (const base of [test(blank, 1), null]) {
			const point = pointOf(merged("ap/t.json", test(answer(blank, "A", 5), 5), test(answer(blank, "B", 7, "correct", "j"), 7), base));
			assert.deepEqual(point.items.map((item) => item.status), base ? ["solid", "solid"] : point.items.map((item) => (item.history.length ? "solid" : "unchecked")));
			assert.equal(point.items.flatMap((item) => item.history).length, 2);
			assert.equal(point.status, "solid");
		}
	});

	it("free-response attempts: one computer forgets a session, the other adds", () => {
		const old = { chatId: "old", at: at(1), questionId: "q", earned: 1 }, fresh = { chatId: "new", at: at(6), questionId: "q", earned: 3 };
		const record = merged("ap/t.json", test(blank, 9, { realAttempts: [] }), test(blank, 6, { realAttempts: [old, fresh] }), test(blank, 1, { realAttempts: [old] }));
		assert.deepEqual(record.realAttempts, [fresh]);
	});
});

it("the same free-response question answered on both computers keeps both attempts", () => {
	const attempt = (chatId: string, minute: number, questionId = "q3") => ({ chatId, at: at(minute), questionId, earned: 1 });
	for (const before of [[], [attempt("old", 1, "q1")]]) for (const origin of [true, false]) {
		const with_ = (...added: object[]) => test(blank, 5, { realAttempts: [...before, ...added] });
		const record = merged("ap/t.json", with_(attempt("A", 5)), with_(attempt("B", 6)), origin ? with_() : null);
		assert.deepEqual(record.realAttempts, [...before, attempt("A", 5), attempt("B", 6)]);
	}
});

describe("source folders from two computers", () => {
	const path = "graph/source-organization.json";
	const folder = (id: string, parentId: string | null = null, name = id) => ({ id, name, parentId, createdAt: at(0) });
	const state = (folders: SourceOrganization["folders"], placements: SourceOrganization["placements"] = {}): SourceOrganization => ({ version: 1, folders, placements });

	it("a folder removed on one and used on the other comes back, with its parents", () => {
		const base = state([folder("F", "P"), folder("P")]);
		const result = merged(path, state([]), state(base.folders, { S: { folderId: "F" } }), base);
		assert.equal(parseSourceOrganization(result).placements.S!.folderId, "F");
		assert.deepEqual(result.folders.map((entry: { id: string }) => entry.id).sort(), ["F", "P"]);
		const nested = merged(path, state([]), state([folder("F"), folder("N", "F")]), state([folder("F")]));
		assert.equal(parseSourceOrganization(nested).folders.length, 2);
	});

	it("folders moved into each other do not make a circle", () => {
		const base = state([folder("A"), folder("B"), folder("C", "B")]);
		const result = merged(path, state([folder("A", "B"), folder("B"), folder("C", "B")]), state([folder("A"), folder("B", "A"), folder("C", "B")]), base);
		const parents = Object.fromEntries(parseSourceOrganization(result).folders.map((entry) => [entry.id, entry.parentId]));
		assert.deepEqual(parents, { A: null, B: "A", C: "B" });
	});

	it("a damaged list on one computer gives way to the readable one", () => {
		const good = state([folder("A")]);
		assert.deepEqual(merged(path, good, { version: 1, folders: [{ id: "x" }], placements: {} }, null), good);
	});

	it("random edits always give a list the app accepts", () => {
		let seed = 7;
		const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
		const edit = (from: SourceOrganization) => {
			let next = structuredClone(from);
			for (let step = 0; step < 6; step++) {
				const before = structuredClone(next);
				const pick = next.folders[random(Math.max(1, next.folders.length))];
				const into = next.folders[random(Math.max(1, next.folders.length))]?.id ?? null;
				const what = random(4);
				if (what === 0) next.folders.push(folder(`f${random(100000)}`, into));
				else if (what === 1 && pick) pick.parentId = into;
				else if (what === 2 && pick) next.folders = next.folders.filter((entry) => entry !== pick);
				else next.placements[`s${random(5)}`] = { folderId: into };
				try { parseSourceOrganization(next); } catch { next = before; }
			}
			return next;
		};
		for (let round = 0; round < 400; round++) {
			const base = edit(state([folder("A"), folder("B", "A")]));
			parseSourceOrganization(merged(path, edit(base), edit(base), round % 4 ? base : null));
		}
	});
});
