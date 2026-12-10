/**
 * Unit tests — test-material sweep core (pure logic, no fs, no server).
 *
 * Coverage accumulation/reporting and Left-out promotion/application live in
 * src/core/test-prep.ts; the sweep pipeline and UI in later tasks import these.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	applyAdditions,
	coverageLine,
	mergeCoverage,
	promoteIntoDraft,
	type LeftOutItem,
	type PlanDraftSection,
	type SweepCoverage,
	type TestPoint,
	type TestSection,
} from "../src/core/test-prep.ts";
import { ROLE_SLOT } from "../src/core/settings.ts";

const coverage = (overrides: Partial<SweepCoverage> = {}): SweepCoverage => ({
	files: 0,
	pages: 0,
	visionPages: 0,
	unsupported: [],
	unreadable: [],
	empty: [],
	removed: [],
	...overrides,
});

const point = (overrides: Partial<TestPoint> = {}): TestPoint => ({
	id: "p",
	text: "a point",
	source: "outline line",
	items: [{ id: "p-1", text: "an item", status: "unchecked", history: [] }],
	status: "unchecked",
	history: [],
	...overrides,
});

const section = (id: string, title: string, points: TestPoint[]): TestSection => ({ id, title, points });

describe("mergeCoverage — whole-folder cumulative coverage", () => {
	it("adds counts and unions lists", () => {
		const prev = coverage({ files: 2, pages: 10, visionPages: 1, empty: ["a.pdf p. 3"] });
		const run = coverage({ files: 1, pages: 4, visionPages: 2, empty: ["b.pdf p. 1"] });

		const merged = mergeCoverage(prev, run);

		assert.equal(merged.files, 3);
		assert.equal(merged.pages, 14);
		assert.equal(merged.visionPages, 3);
		assert.deepEqual(merged.empty, ["a.pdf p. 3", "b.pdf p. 1"]);
	});

	it("drops stale entries for re-read files", () => {
		const prev = coverage({
			files: 1,
			pages: 3,
			empty: ["a.pdf p. 3"],
			unreadable: ["a.pdf (encrypted)"],
		});
		const run: SweepCoverage & { readFiles?: string[] } = {
			...coverage({ files: 1, pages: 3 }),
			readFiles: ["a.pdf"],
		};

		const merged = mergeCoverage(prev, run);

		assert.deepEqual(merged.empty, []);
		assert.deepEqual(merged.unreadable, []);
	});

	it("with resweepAt sets lastResweep {at, files: run.files}", () => {
		const merged = mergeCoverage(coverage(), coverage({ files: 4 }), "2026-11-20T12:00:00.000Z");

		assert.deepEqual(merged.lastResweep, { at: "2026-11-20T12:00:00.000Z", files: 4 });
	});
});

describe("coverageLine", () => {
	it("collapses consecutive pages and omits empty sections", () => {
		const line = coverageLine(
			coverage({
				files: 14,
				pages: 312,
				visionPages: 41,
				empty: ["ch4.pdf p. 88", "ch4.pdf p. 89", "ch4.pdf p. 90"],
			}),
		);

		assert.ok(line.includes("Read 14 files · 312 pages (41 looked at by vision)"), line);
		assert.ok(line.includes("nothing found: ch4.pdf p. 88–90"), line);
		assert.ok(!line.includes("couldn't read"), line);
		assert.ok(!line.includes("not read"), line);
	});

	it("collapses consecutive unreadable pages and keeps an identical reason suffix", () => {
		const line = coverageLine(
			coverage({
				files: 2,
				pages: 20,
				unreadable: [
					"book.pdf p. 1 (vision failed)",
					"book.pdf p. 2 (vision failed)",
					"book.pdf p. 4 (vision failed)",
					"old.pdf (encrypted)",
				],
			}),
		);

		assert.ok(
			line.includes(
				"couldn't read: book.pdf p. 1–2 (vision failed), book.pdf p. 4 (vision failed), old.pdf (encrypted)",
			),
			line,
		);
	});

	it("does not merge unreadable pages whose reasons differ", () => {
		const line = coverageLine(
			coverage({
				unreadable: ["book.pdf p. 1 (vision failed)", "book.pdf p. 2 (extraction failed)"],
			}),
		);

		assert.ok(
			line.includes("book.pdf p. 1 (vision failed), book.pdf p. 2 (extraction failed)"),
			line,
		);
	});
});

describe("promoteIntoDraft — one-click promote of a left-out item", () => {
	const item: LeftOutItem = {
		id: "l1",
		text: "New fact",
		source: "ch1 p. 2",
		reason: "filler",
	};

	it("uses suggestedSection (trimmed) and appends a point with one item and no id", () => {
		const draft: PlanDraftSection[] = [
			{ title: "Alpha", points: [{ id: "p1", text: "existing", source: "src", items: [{ id: "p1-1", text: "an item" }] }] },
			{ title: "Beta", points: [] },
		];

		const next = promoteIntoDraft(draft, { ...item, suggestedSection: "  Beta  " });

		assert.equal(next.length, 2);
		assert.equal(next[1]!.points.length, 1);
		assert.deepEqual(next[1]!.points[0], {
			text: "New fact",
			source: "ch1 p. 2",
			items: [{ text: "New fact" }],
		});
		assert.equal(next[0]!.points.length, 1);
	});

	it("falls back to the first section", () => {
		const draft: PlanDraftSection[] = [
			{ title: "Alpha", points: [] },
			{ title: "Beta", points: [] },
		];

		const next = promoteIntoDraft(draft, { ...item, suggestedSection: "Missing" });

		assert.equal(next[0]!.points.length, 1);
		assert.equal(next[0]!.points[0]!.text, "New fact");
		assert.equal(next[1]!.points.length, 0);
	});
});

describe("applyAdditions — accepted re-sweep points", () => {
	it("appends new facts to an existing question-type point instead of duplicating it", () => {
		const history = [{ at: "2026-11-09T00:00:00.000Z", chatId: "c1", result: "correct" as const }];
		const sections: TestSection[] = [
			section("s1", "Question types", [
				point({
					id: "p1",
					text: "Define the terms",
					source: "a.pdf p. 1",
					status: "solid",
					history,
					items: [{ id: "p1-1", text: "Osmosis", status: "solid", history }],
				}),
			]),
		];

		const accepted: PlanDraftSection[] = [
			{
				title: "Question types",
				points: [
					{
						text: " Define the terms ",
						source: "b.pdf p. 2",
						items: [{ text: "Osmosis" }, { text: "Diffusion" }],
					},
				],
			},
		];
		let n = 0;
		const newId = () => `gen-${++n}`;

		const next = applyAdditions(sections, accepted, newId);

		assert.equal(next[0]!.points.length, 1, "the question type stays one point");
		const merged = next[0]!.points[0]!;
		assert.equal(merged.id, "p1");
		assert.deepEqual(
			merged.items.map((item) => item.text),
			["Osmosis", "Diffusion"],
			"the already-covered fact is not repeated",
		);
		assert.equal(merged.items[0]!.status, "solid", "existing progress is kept");
		assert.equal(merged.items[1]!.status, "unchecked");
		assert.equal(merged.status, "unchecked", "an unchecked new fact reopens the point");
		assert.equal(merged.source, "a.pdf p. 1 · b.pdf p. 2", "the new page joins the point's source");
		assert.deepEqual(merged.history, history, "existing history survives");
	});

	it("keeps existing points byte-identical and appends unchecked points", () => {
		const history = [{ at: "2026-11-09T00:00:00.000Z", chatId: "c1", result: "correct" as const }];
		const sections: TestSection[] = [
			section("s1", "Section A", [
				point({ id: "p1", text: "Old", source: "old src", status: "solid", history }),
			]),
		];
		const pristine = JSON.parse(JSON.stringify(sections)) as TestSection[];

		const accepted: PlanDraftSection[] = [
			{ title: " Section A ", points: [{ text: "New one", source: "src 1", items: [{ text: "New fact one" }] }] },
			{ title: "New Section", points: [{ text: "Another", source: "src 2", items: [{ text: "New fact two" }] }] },
		];
		let n = 0;
		const newId = () => `gen-${++n}`;

		const next = applyAdditions(sections, accepted, newId);

		assert.deepEqual(next[0]!.points[0], pristine[0]!.points[0]);
		assert.equal(next[0]!.points.length, 2);
		const added = next[0]!.points[1]!;
		assert.equal(added.text, "New one");
		assert.equal(added.source, "src 1");
		assert.equal(added.status, "unchecked");
		assert.deepEqual(added.history, []);
		assert.equal(added.id, "gen-1");

		assert.equal(next.length, 2);
		assert.equal(next[1]!.title, "New Section");
		assert.equal(next[1]!.points[0]!.text, "Another");
		assert.equal(next[1]!.points[0]!.status, "unchecked");
		assert.deepEqual(next[1]!.points[0]!.history, []);
	});
});

describe("ROLE_SLOT — test material sweep roles", () => {
	it("maps sweepReader→vision, sweepExtractor→cheap, sweepMerger→strong", () => {
		assert.equal(ROLE_SLOT.sweepReader, "vision");
		assert.equal(ROLE_SLOT.sweepExtractor, "cheap");
		assert.equal(ROLE_SLOT.sweepMerger, "strong");
	});
});