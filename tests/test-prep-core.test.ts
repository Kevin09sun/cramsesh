/**
 * Unit tests — test-prep core (pure logic, no fs, no server).
 *
 * The item status machine, point roll-up, readiness math, question order, the
 * checklist migration and plan merging all live in src/core/test-prep.ts;
 * later tasks (store, tools, UI) import these.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	applyItemResults,
	applyPointResult,
	applyResult,
	forgetChatInPoint,
	mergePlan,
	migratePoint,
	nextQueue,
	openItems,
	planProblems,
	readiness,
	readinessPercent,
	removePoint,
	rollUpPoint,
	sittingProgress,
	type LegacyTestPoint,
	type PlanDraftSection,
	type TestItem,
	type TestPoint,
	type TestSection,
} from "../src/core/test-prep.ts";

const item = (overrides: Partial<TestItem> = {}): TestItem => ({
	id: "i",
	text: "an item",
	status: "unchecked",
	history: [],
	...overrides,
});

const point = (overrides: Partial<TestPoint> = {}): TestPoint => ({
	id: "p",
	text: "a point",
	source: "outline line",
	items: [item({ id: "p-1" })],
	status: "unchecked",
	history: [],
	...overrides,
});

const section = (id: string, title: string, points: TestPoint[]): TestSection => ({ id, title, points });

function idGen(prefix = "gen"): () => string {
	let next = 0;
	return () => `${prefix}-${++next}`;
}

describe("applyResult — the item status machine", () => {
	const at = "2026-11-10T10:00:00.000Z";

	it("unchecked + correct → solid", () => {
		assert.equal(applyResult(item(), "correct", "c1", at).status, "solid");
	});

	it("unchecked + wrong → gap", () => {
		assert.equal(applyResult(item(), "wrong", "c1", at).status, "gap");
	});

	it("unchecked + dontKnow → gap", () => {
		assert.equal(applyResult(item(), "dontKnow", "c1", at).status, "gap");
	});

	it("gap + correct → fixed-recheck, fixed in the answering chat", () => {
		const next = applyResult(item({ status: "gap" }), "correct", "c1", at);
		assert.equal(next.status, "fixed-recheck");
		assert.equal(next.fixedIn, "c1");
	});

	it("fixed-recheck + correct in the same chat stays fixed-recheck", () => {
		const next = applyResult(item({ status: "fixed-recheck", fixedIn: "c1" }), "correct", "c1", at);
		assert.equal(next.status, "fixed-recheck");
		assert.equal(next.fixedIn, "c1");
	});

	it("fixed-recheck + correct in a later chat becomes solid and clears fixedIn", () => {
		const next = applyResult(item({ status: "fixed-recheck", fixedIn: "c1" }), "correct", "c2", at);
		assert.equal(next.status, "solid");
		assert.equal(next.fixedIn, undefined);
	});

	it("fixed-recheck + wrong → gap", () => {
		assert.equal(
			applyResult(item({ status: "fixed-recheck", fixedIn: "c1" }), "wrong", "c2", at).status,
			"gap",
		);
	});

	it("solid + wrong → gap", () => {
		assert.equal(applyResult(item({ status: "solid" }), "wrong", "c2", at).status, "gap");
	});

	it("appends exactly one history entry per call", () => {
		const before = item({
			history: [{ at: "2026-11-09T00:00:00.000Z", chatId: "c0", result: "wrong" }],
		});
		const next = applyResult(before, "correct", "c1", at);
		assert.equal(next.history.length, 2);
		assert.deepEqual(next.history[1], { at, chatId: "c1", result: "correct" });
	});

	it("does not mutate its input", () => {
		const before = item({ status: "gap", history: [] });
		const next = applyResult(before, "correct", "c1", at);
		assert.equal(before.status, "gap");
		assert.equal(before.fixedIn, undefined);
		assert.equal(before.history.length, 0);
		assert.notEqual(next, before);
	});
});

describe("rollUpPoint — derived point status and history", () => {
	it("any gap wins", () => {
		const next = rollUpPoint(
			point({
				items: [
					item({ id: "a", status: "solid" }),
					item({ id: "b", status: "gap" }),
					item({ id: "c", status: "unchecked" }),
				],
			}),
		);
		assert.equal(next.status, "gap");
	});

	it("without a gap, any unchecked wins over fixed-recheck and solid", () => {
		assert.equal(
			rollUpPoint(
				point({
					items: [
						item({ id: "a", status: "solid" }),
						item({ id: "b", status: "fixed-recheck", fixedIn: "c1" }),
						item({ id: "c", status: "unchecked" }),
					],
				}),
			).status,
			"unchecked",
		);
	});

	it("without gap or unchecked, fixed-recheck wins over solid", () => {
		assert.equal(
			rollUpPoint(
				point({
					items: [
						item({ id: "a", status: "solid" }),
						item({ id: "b", status: "fixed-recheck", fixedIn: "c1" }),
					],
				}),
			).status,
			"fixed-recheck",
		);
	});

	it("every item solid → solid", () => {
		assert.equal(
			rollUpPoint(point({ items: [item({ id: "a", status: "solid" }), item({ id: "b", status: "solid" })] }))
				.status,
			"solid",
		);
	});

	it("flattens every item attempt and sorts by at, stable", () => {
		const next = rollUpPoint(
			point({
				items: [
					item({
						id: "a",
						history: [
							{ at: "2026-11-10T12:00:00.000Z", chatId: "c2", result: "correct" },
							{ at: "2026-11-10T10:00:00.000Z", chatId: "c1", result: "wrong" },
						],
					}),
					item({
						id: "b",
						history: [{ at: "2026-11-10T11:00:00.000Z", chatId: "c1", result: "correct" }],
					}),
				],
			}),
		);
		assert.deepEqual(
			next.history.map((attempt) => attempt.chatId),
			["c1", "c1", "c2"],
		);
		assert.deepEqual(
			next.history.map((attempt) => attempt.result),
			["wrong", "correct", "correct"],
			"same-time attempts keep item and answer order",
		);
	});
});

describe("applyItemResults — one question, several items", () => {
	const at = "2026-11-10T10:00:00.000Z";

	it("gives partial credit per item and rolls the point up", () => {
		const before = point({
			items: [
				item({ id: "a" }),
				item({ id: "b" }),
				item({ id: "c" }),
			],
		});
		const next = applyItemResults(
			before,
			[
				{ itemId: "a", result: "correct" },
				{ itemId: "b", result: "correct" },
				{ itemId: "c", result: "wrong" },
			],
			"c1",
			at,
		);
		assert.deepEqual(
			next.items.map((entry) => entry.status),
			["solid", "solid", "gap"],
		);
		assert.equal(next.status, "gap");
		assert.equal(readiness({ sections: [section("s1", "One", [next])] }).overall, 2 / 3);
	});

	it("applies every result with the same `at`", () => {
		const next = applyItemResults(
			point({ items: [item({ id: "a" }), item({ id: "b" })] }),
			[
				{ itemId: "a", result: "correct" },
				{ itemId: "b", result: "dontKnow" },
			],
			"c1",
			at,
		);
		assert.deepEqual(next.items.map((entry) => entry.history[0]!.at), [at, at]);
	});

	it("throws for an item id not in the point", () => {
		assert.throws(
			() =>
				applyItemResults(point(), [{ itemId: "ghost", result: "correct" }], "c1", at),
			/unknown item ghost/,
		);
	});

	it("throws for a duplicated item id", () => {
		assert.throws(
			() =>
				applyItemResults(
					point(),
					[
						{ itemId: "p-1", result: "correct" },
						{ itemId: "p-1", result: "correct" },
					],
					"c1",
					at,
				),
			/duplicate item p-1/,
		);
	});

	it("fixed-recheck still needs a later chat, per item", () => {
		const gap = point({ items: [item({ id: "a", status: "gap" })] });
		const sameChat = applyItemResults(gap, [{ itemId: "a", result: "correct" }], "c1", at);
		assert.equal(sameChat.items[0]!.status, "fixed-recheck");
		assert.equal(sameChat.items[0]!.fixedIn, "c1");

		const again = applyItemResults(sameChat, [{ itemId: "a", result: "correct" }], "c1", at);
		assert.equal(again.items[0]!.status, "fixed-recheck", "same chat never confirms a fix");

		const later = applyItemResults(again, [{ itemId: "a", result: "correct" }], "c2", at);
		assert.equal(later.items[0]!.status, "solid");
		assert.equal(later.items[0]!.fixedIn, undefined);
	});
});

describe("applyPointResult — one result for every item (AP)", () => {
	it("applies the result to each item and rolls up", () => {
		const next = applyPointResult(
			point({ items: [item({ id: "a" }), item({ id: "b" })] }),
			"correct",
			"c1",
			"2026-11-10T10:00:00.000Z",
		);
		assert.deepEqual(
			next.items.map((entry) => entry.status),
			["solid", "solid"],
		);
		assert.equal(next.status, "solid");
	});
});

describe("forgetChatInPoint — replay without a deleted chat", () => {
	const at = "2026-11-10T10:00:00.000Z";

	it("resets an item whose only attempts were from the chat", () => {
		const before = point({
			items: [item({ id: "a", status: "gap", history: [{ at, chatId: "A", result: "wrong" }] })],
		});

		const next = forgetChatInPoint(before, "A");
		assert.equal(next.items[0]!.status, "unchecked");
		assert.equal(next.items[0]!.fixedIn, undefined);
		assert.equal(next.items[0]!.history.length, 0);
		assert.equal(next.status, "unchecked");
	});

	it("replays remaining item attempts and re-derives the point", () => {
		let before = point({ items: [item({ id: "a" })] });
		before = applyItemResults(before, [{ itemId: "a", result: "wrong" }], "B", at);
		before = applyItemResults(before, [{ itemId: "a", result: "correct" }], "A", at);
		before = applyItemResults(before, [{ itemId: "a", result: "correct" }], "C", at);
		assert.equal(before.status, "solid");

		const next = forgetChatInPoint(before, "A");
		assert.equal(next.items[0]!.status, "fixed-recheck");
		assert.equal(next.items[0]!.fixedIn, "C");
		assert.deepEqual(
			next.items[0]!.history.map((entry) => entry.chatId),
			["B", "C"],
		);
	});

	it("leaves an item untouched when the chat never answered it", () => {
		const untouched = item({ id: "b", status: "solid", history: [{ at, chatId: "B", result: "correct" }] });
		const before = point({
			items: [item({ id: "a", status: "gap", history: [{ at, chatId: "A", result: "wrong" }] }), untouched],
		});
		const next = forgetChatInPoint(before, "A");
		assert.strictEqual(next.items[1], untouched);
		assert.equal(next.status, "unchecked");
	});

	it("returns the same object when the chat is absent from every item", () => {
		const before = point({
			items: [item({ id: "a", status: "gap", history: [{ at, chatId: "A", result: "wrong" }] })],
		});
		assert.strictEqual(forgetChatInPoint(before, "Z"), before);
	});
});

describe("readiness — counts items", () => {
	it("is solid items ÷ all items, overall and per section (empty section ratio 0)", () => {
		const result = readiness({
			sections: [
				section("s1", "Section one", [
					point({
						id: "a",
						items: [item({ id: "a-1", status: "solid" }), item({ id: "a-2", status: "solid" })],
					}),
					point({
						id: "b",
						items: [item({ id: "b-1", status: "gap" }), item({ id: "b-2", status: "fixed-recheck", fixedIn: "c1" })],
					}),
				]),
				section("s2", "Section two", []),
			],
		});

		assert.equal(result.overall, 0.5);
		assert.deepEqual(result.sections, [
			{ id: "s1", title: "Section one", solid: 2, total: 4, ratio: 0.5 },
			{ id: "s2", title: "Section two", solid: 0, total: 0, ratio: 0 },
		]);
	});

	it("AP-style one-item points give the same numbers as the old point count", () => {
		const result = readiness({
			sections: [
				section("u1", "Unit one", [
					point({ id: "t1", items: [item({ id: "t1-1", status: "solid" })] }),
					point({ id: "t2", items: [item({ id: "t2-1", status: "gap" })] }),
					point({ id: "t3", items: [item({ id: "t3-1", status: "solid" })] }),
					point({ id: "t4", items: [item({ id: "t4-1", status: "fixed-recheck", fixedIn: "c1" })] }),
				]),
			],
		});
		assert.deepEqual(result.sections, [{ id: "u1", title: "Unit one", solid: 2, total: 4, ratio: 0.5 }]);
	});

	it("is 0 for an all-empty test", () => {
		assert.equal(readiness({ sections: [section("s1", "Empty", [])] }).overall, 0);
		assert.equal(readiness({ sections: [] }).overall, 0);
	});
});

describe("readinessPercent — the one count-based percent rule", () => {
	it("is 0 when there is nothing planned", () => {
		assert.equal(readinessPercent(0, 0), 0);
	});

	it("floors a partial score and never undercounts an exact integer", () => {
		assert.equal(readinessPercent(57, 100), 57);
		assert.equal(readinessPercent(199, 200), 99);
	});

	it("is 100 only when every item is solid", () => {
		assert.equal(readinessPercent(4, 4), 100);
	});
});

describe("nextQueue and openItems — decided from a point's items", () => {
	it("orders the queue for the current chat", () => {
		const queue = nextQueue(
			{
				sections: [
					section("s1", "Section one", [
						point({ id: "a1", items: [item({ id: "a1-1" })] }),
						point({
							id: "a2",
							items: [item({ id: "a2-1", status: "fixed-recheck", fixedIn: "c1" })],
						}),
						point({ id: "a3", items: [item({ id: "a3-1", status: "solid" })] }),
						point({ id: "a4", items: [item({ id: "a4-1", status: "gap" })] }),
						point({ id: "a5", items: [item({ id: "a5-1" })] }),
					]),
					section("s2", "Section two", [
						point({ id: "b1", items: [item({ id: "b1-1" })] }),
						point({
							id: "b2",
							items: [item({ id: "b2-1", status: "fixed-recheck", fixedIn: "c2" })],
						}),
						point({ id: "b3", items: [item({ id: "b3-1", status: "gap" })] }),
						point({ id: "b4", items: [item({ id: "b4-1" })] }),
					]),
				],
			},
			"c2",
		);

		assert.deepEqual(queue, [
			// an item fixed in an earlier chat makes the point a recheck
			{ pointId: "a2", reason: "recheck" },
			// unchecked points interleave: point 1 of each section, then point 2
			{ pointId: "a1", reason: "unchecked" },
			{ pointId: "b1", reason: "unchecked" },
			{ pointId: "a5", reason: "unchecked" },
			{ pointId: "b4", reason: "unchecked" },
			// gaps last
			{ pointId: "a4", reason: "gap" },
			{ pointId: "b3", reason: "gap" },
		]);
	});

	it("a point's reason follows its items: recheck beats unchecked beats gap", () => {
		const queue = nextQueue(
			{
				sections: [
					section("s1", "One", [
						point({
							id: "mixed-recheck",
							items: [
								item({ id: "r1", status: "unchecked" }),
								item({ id: "r2", status: "fixed-recheck", fixedIn: "old" }),
							],
						}),
						point({
							id: "mixed-unchecked",
							items: [item({ id: "u1", status: "gap" }), item({ id: "u2", status: "unchecked" })],
						}),
					]),
				],
			},
			"c9",
		);
		assert.deepEqual(queue, [
			{ pointId: "mixed-recheck", reason: "recheck" },
			{ pointId: "mixed-unchecked", reason: "unchecked" },
		]);
	});

	it("never includes a wholly solid point, or one fixed only in this chat", () => {
		const queue = nextQueue(
			{
				sections: [
					section("s1", "Section one", [
						point({ id: "solid", items: [item({ id: "solid-1", status: "solid" })] }),
						point({
							id: "here",
							items: [item({ id: "here-1", status: "fixed-recheck", fixedIn: "c2" })],
						}),
					]),
				],
			},
			"c2",
		);
		assert.deepEqual(queue, []);
	});

	it("openItems are the not-solid items not fixed in this chat", () => {
		const p = point({
			items: [
				item({ id: "solid", status: "solid" }),
				item({ id: "here", status: "fixed-recheck", fixedIn: "c2" }),
				item({ id: "there", status: "fixed-recheck", fixedIn: "c1" }),
				item({ id: "unchecked" }),
				item({ id: "gap", status: "gap" }),
			],
		});
		assert.deepEqual(
			openItems(p, "c2").map((entry) => entry.id),
			["there", "unchecked", "gap"],
		);
	});
});

describe("migratePoint — the pre-checklist shape", () => {
	const legacy: LegacyTestPoint = {
		id: "p1",
		text: "Old point",
		source: "notes.md",
		status: "fixed-recheck",
		fixedIn: "c1",
		history: [{ at: "2026-11-09T00:00:00.000Z", chatId: "c1", result: "correct" }],
	};

	it("becomes one item carrying status, fixedIn and history, without a point fixedIn", () => {
		const migrated = migratePoint(legacy);
		assert.deepEqual(migrated.items, [
			{
				id: "p1-1",
				text: "Old point",
				status: "fixed-recheck",
				fixedIn: "c1",
				history: legacy.history,
			},
		]);
		assert.equal(migrated.status, "fixed-recheck");
		assert.deepEqual(migrated.history, legacy.history);
		assert.equal("fixedIn" in migrated, false);
	});

	it("is idempotent and only rolls up a point that already has items", () => {
		const once = migratePoint(legacy);
		assert.deepEqual(migratePoint(once), once);

		const modern = rollUpPoint(
			point({ items: [item({ id: "a", status: "solid" }), item({ id: "b", status: "gap" })] }),
		);
		const migrated = migratePoint(modern);
		assert.equal(migrated.status, "gap");
		assert.deepEqual(migrated.items, modern.items);
	});
});

describe("mergePlan — editing keeps progress", () => {
	it("keeps status/history/fixedIn per item for existing ids, mints ids for new items, drops removed items", () => {
		const history = [{ at: "2026-11-09T00:00:00.000Z", chatId: "c1", result: "correct" as const }];
		const existing: TestSection[] = [
			section("s1", "Old title", [
				point({
					id: "p1",
					text: "old one",
					source: "old src",
					items: [
						item({ id: "i1", text: "kept item", status: "solid", history }),
						item({ id: "i2", text: "dropped item", status: "gap" }),
					],
				}),
				point({ id: "p2", text: "old two", source: "old src 2", items: [item({ id: "i3", status: "gap" })] }),
			]),
		];

		const draft: PlanDraftSection[] = [
			{
				id: "s1",
				title: "New title",
				points: [
					{
						id: "p1",
						text: "new one",
						source: "new src",
						items: [
							{ id: "i1", text: "kept item, revised" },
							{ text: "brand new item" },
						],
					},
					{ text: "brand new", source: "new src 2", items: [{ text: "new point item" }] },
				],
			},
		];

		const merged = mergePlan(existing, draft, idGen());

		assert.equal(merged.length, 1);
		const mergedSection = merged[0]!;
		assert.equal(mergedSection.id, "s1");
		assert.equal(mergedSection.title, "New title");
		assert.equal(mergedSection.points.length, 2);
		// p1 keeps its identity and takes the draft's text/source
		const first = mergedSection.points[0]!;
		assert.equal(first.id, "p1");
		assert.equal(first.text, "new one");
		assert.equal(first.source, "new src");
		// its matched item keeps identity/progress and takes the draft text
		assert.equal(first.items[0]!.id, "i1");
		assert.equal(first.items[0]!.text, "kept item, revised");
		assert.equal(first.items[0]!.status, "solid");
		assert.deepEqual(first.items[0]!.history, history);
		// the unmatched draft item is new; the prior unmatched item is dropped
		assert.equal(first.items[1]!.text, "brand new item");
		assert.equal(first.items[1]!.status, "unchecked");
		assert.deepEqual(first.items[1]!.history, []);
		assert.equal(first.items.length, 2);
		assert.equal(first.status, "unchecked", "a new unchecked item makes the point unchecked");
		// the new point and its item are new and unchecked
		const created = mergedSection.points[1]!;
		assert.equal(created.text, "brand new");
		assert.equal(created.status, "unchecked");
		assert.equal(created.items.length, 1);
		assert.equal(created.items[0]!.text, "new point item");
		assert.equal(created.items[0]!.status, "unchecked");
		assert.deepEqual(created.items[0]!.history, []);
	});

	it("matches items by trimmed text when the draft has no ids", () => {
		const history = [{ at: "2026-11-09T00:00:00.000Z", chatId: "c1", result: "correct" as const }];
		const existing = [
			section("s1", "Section A", [
				point({
					id: "p1",
					text: "Alpha",
					items: [
						item({ id: "i1", text: "Term", status: "solid", history }),
						item({ id: "i2", text: "Other term", status: "gap" }),
					],
				}),
			]),
		];
		const draft: PlanDraftSection[] = [
			{
				title: "  Section A  ",
				points: [{ text: " Alpha ", source: "new", items: [{ text: " Term " }, { text: "Third term" }] }],
			},
		];

		const merged = mergePlan(existing, draft, idGen());
		assert.equal(merged[0]!.id, "s1", "the section is matched by trimmed title");
		const mergedPoint = merged[0]!.points[0]!;
		assert.equal(mergedPoint.id, "p1");
		assert.equal(mergedPoint.source, "new", "the draft's source wins");
		assert.equal(mergedPoint.items[0]!.id, "i1");
		assert.equal(mergedPoint.items[0]!.status, "solid");
		assert.deepEqual(mergedPoint.items[0]!.history, history);
		assert.equal(mergedPoint.items[1]!.text, "Third term", "an unmatched item is new");
		assert.equal(mergedPoint.items[1]!.status, "unchecked");
		// i2 was absent from the draft and is dropped
		assert.equal(merged[0]!.points[0]!.items.length, 2);
	});

	it("keeps a point's progress even when its section is replaced", () => {
		const existing = [
			section("s1", "Old", [
				point({
					id: "p1",
					items: [item({ id: "i1", status: "fixed-recheck", fixedIn: "c1" })],
				}),
			]),
		];
		const draft: PlanDraftSection[] = [
			{ title: "Fresh section", points: [{ id: "p1", text: "kept", source: "src", items: [{ id: "i1", text: "an item" }] }] },
		];

		const merged = mergePlan(existing, draft, idGen());
		assert.equal(merged[0]!.id, "gen-1");
		assert.equal(merged[0]!.points[0]!.status, "fixed-recheck");
		assert.equal(merged[0]!.points[0]!.items[0]!.fixedIn, "c1");
	});

	it("a renamed point starts unchecked with all-new items", () => {
		const existing = [
			section("s1", "Section A", [
				point({ id: "p1", text: "Alpha", items: [item({ id: "i1", text: "one", status: "solid" })] }),
			]),
		];
		const draft: PlanDraftSection[] = [
			{ title: "Section A", points: [{ text: "Alpha, revised", source: "src", items: [{ text: "one" }] }] },
		];

		const merged = mergePlan(existing, draft, idGen());
		const created = merged[0]!.points[0]!;
		assert.equal(created.id, "gen-2");
		assert.equal(created.status, "unchecked");
		assert.deepEqual(created.history, []);
		assert.equal(created.items[0]!.id, "gen-1");
		assert.equal(created.items[0]!.status, "unchecked");
	});

	it("never claims one existing point for two draft points", () => {
		const existing = [
			section("s1", "Section A", [
				point({ id: "p1", text: "Same", items: [item({ id: "i1", status: "solid" })] }),
			]),
		];
		const draft: PlanDraftSection[] = [
			{
				title: "Section A",
				points: [
					{ text: "Same", source: "src", items: [{ text: "an item" }] },
					{ text: "Same", source: "src", items: [{ text: "an item" }] },
				],
			},
		];

		const merged = mergePlan(existing, draft, idGen());
		assert.equal(merged[0]!.points[0]!.id, "p1");
		assert.equal(merged[0]!.points[0]!.status, "solid");
		assert.equal(merged[0]!.points[0]!.items[0]!.id, "i1");
		assert.equal(merged[0]!.points[1]!.id, "gen-2");
		assert.equal(merged[0]!.points[1]!.status, "unchecked");
		assert.equal(merged[0]!.points[1]!.items[0]!.id, "gen-1");
	});

	it("an explicit id takes precedence over text matching", () => {
		const existing = [
			section("s1", "Section A", [
				point({ id: "p1", text: "Alpha", items: [item({ id: "i1", status: "solid" })] }),
				point({ id: "p2", text: "Beta", items: [item({ id: "i2", status: "gap" })] }),
			]),
		];
		const draft: PlanDraftSection[] = [
			{
				id: "s1",
				title: "Section A",
				points: [{ id: "p2", text: "Alpha", source: "src", items: [{ id: "i2", text: "an item" }] }],
			},
		];

		const merged = mergePlan(existing, draft, idGen());
		assert.equal(merged[0]!.points[0]!.id, "p2");
		assert.equal(merged[0]!.points[0]!.status, "gap");
		assert.equal(merged[0]!.points[0]!.items[0]!.id, "i2");
	});
});

describe("removePoint — the sitting's Skip", () => {
	it("removes the point and keeps the rest of its section", () => {
		const sections = [
			section("s1", "A", [point({ id: "p1" }), point({ id: "p2" })]),
			section("s2", "B", [point({ id: "p3" })]),
		];
		const next = removePoint(sections, "p1");
		assert.ok(next);
		assert.deepEqual(next.map((entry) => entry.points.map((p) => p.id)), [["p2"], ["p3"]]);
		// pure: the input is untouched
		assert.deepEqual(sections[0]!.points.map((p) => p.id), ["p1", "p2"]);
	});

	it("drops a section that has no points left", () => {
		const next = removePoint(
			[section("s1", "A", [point({ id: "p1" })]), section("s2", "B", [point({ id: "p2" })])],
			"p1",
		);
		assert.deepEqual(next?.map((entry) => entry.id), ["s2"]);
	});

	it("returns null for a point that is not in the plan", () => {
		assert.equal(removePoint([section("s1", "A", [point({ id: "p1" })])], "nope"), null);
	});

	it("returns empty sections when the last point leaves (the caller refuses)", () => {
		assert.deepEqual(removePoint([section("s1", "A", [point({ id: "p1" })])], "p1"), []);
	});
});

describe("planProblems — the plan must be answerable", () => {
	const valid: PlanDraftSection[] = [
		{ title: "Section", points: [{ text: "A point", source: "outline", items: [{ text: "An item" }] }] },
	];

	it("returns [] for a valid draft", () => {
		assert.deepEqual(planProblems(valid), []);
	});

	it("rejects zero sections", () => {
		assert.notDeepEqual(planProblems([]), []);
	});

	it("rejects a section with zero points", () => {
		assert.notDeepEqual(planProblems([{ title: "Empty section", points: [] }]), []);
	});

	it("rejects a blank section title", () => {
		assert.notDeepEqual(
			planProblems([{ title: "   ", points: [{ text: "A point", source: "outline", items: [{ text: "An item" }] }] }]),
			[],
		);
	});

	it("rejects a blank point text", () => {
		assert.notDeepEqual(
			planProblems([{ title: "Section", points: [{ text: "  ", source: "outline", items: [{ text: "An item" }] }] }]),
			[],
		);
	});

	it("rejects a blank point source", () => {
		assert.notDeepEqual(
			planProblems([{ title: "Section", points: [{ text: "A point", source: "  ", items: [{ text: "An item" }] }] }]),
			[],
		);
	});

	it("rejects a point without checklist items", () => {
		const problems = planProblems([
			{ title: "X", points: [{ text: "A point", source: "outline", items: [] }] },
		]);
		assert.deepEqual(problems, ['Section "X", point 1 needs at least one checklist item.']);
	});

	it("rejects a blank checklist item", () => {
		const problems = planProblems([
			{
				title: "X",
				points: [
					{ text: "A point", source: "outline", items: [{ text: "ok" }, { text: "   " }] },
				],
			},
		]);
		assert.deepEqual(problems, ['Section "X", point 1, item 2 needs text.']);
	});
});

describe("sittingProgress — this chat's run", () => {
	const at = "2026-11-25T10:00:00.000Z";
	const hit = (chatId: string, result: "correct" | "wrong" = "correct") => [{ at, chatId, result }];
	const withHistory = (id: string, status: TestItem["status"], chatId: string, result: "correct" | "wrong" = "correct") =>
		point({
			id,
			items: [
				item({
					id: `${id}-1`,
					status,
					...(status === "fixed-recheck" ? { fixedIn: chatId } : {}),
					history: hit(chatId, result),
				}),
			],
		});

	it("counts a question (item) done once it is no longer open after an answer in this chat", () => {
		const progress = sittingProgress(
			{
				sections: [
					section("s1", "One", [
						withHistory("right", "solid", "c1"),
						withHistory("fixed", "fixed-recheck", "c1"),
						withHistory("missed", "gap", "c1", "wrong"),
						point({ id: "todo" }),
						withHistory("old", "solid", "c0"),
					]),
				],
			},
			"c1",
		);
		// done: right + fixed; left: missed + todo; the earlier sitting's solid point is not in this run
		assert.deepEqual(progress, { done: 2, total: 4 });
	});

	it("counts each item of a point as its own question", () => {
		const partially = point({
			id: "partial",
			items: [item({ id: "a", status: "solid", history: hit("c1") }), item({ id: "b" }), item({ id: "c" })],
		});
		assert.deepEqual(sittingProgress({ sections: [section("s1", "One", [partially])] }, "c1"), {
			done: 1,
			total: 3,
		});
	});

	it("a fresh chat starts at 0 of its whole queue", () => {
		assert.deepEqual(
			sittingProgress(
				{
					sections: [
						section("s1", "One", [
							point({ id: "a" }),
							point({ id: "b", items: [item({ id: "b-1", status: "gap" })] }),
						]),
					],
				},
				"c9",
			),
			{ done: 0, total: 2 },
		);
	});
});