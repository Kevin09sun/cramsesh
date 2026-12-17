/**
 * Task 6 — the sweep orchestrator.
 *
 * Ties the stages together: enumerate, cache/transcribe, chunk/extract,
 * merge, save. The model-backed extractor and merger are replaced through
 * `deps.stages` (the documented test seam); vision is the injected
 * `describe` stub. A temp LH_DATA_DIR holds the test records and transcript
 * cache, and each test gets its own materials folder.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";

import type { Candidate } from "../src/agent/subagents/sweep/extract.ts";
import type { MergeInput, MergeOutput } from "../src/agent/subagents/sweep/merge.ts";
import type { HeadlessApi } from "../src/agent/subagents/headless.ts";
import type { SweepDeps } from "../src/agent/subagents/sweep/run-sweep.ts";
import { tinyPdf, type Run } from "./helpers/tiny-pdf.ts";

// ── the seam, BEFORE any config-loading import ──────────────────────────────
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-sweep-run-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { runSweep, prefetchTranscript, timingLogPath, outlineText } = await import("../src/agent/subagents/sweep/run-sweep.ts");
const { testStore } = await import("../src/store/tests.ts");
const { headlessOverride } = await import("../src/agent/subagents/headless.ts");
const { enumerateFolder } = await import("../src/agent/subagents/sweep/transcribe.ts");

type Stages = NonNullable<SweepDeps["stages"]>;
type ExtractFn = NonNullable<Stages["extract"]>;
type MergeFn = NonNullable<Stages["merge"]>;

let folder: string;

beforeEach(() => {
	folder = fs.mkdtempSync(path.join(os.tmpdir(), "lh-sweep-materials-"));
});

afterEach(() => {
	headlessOverride.current = undefined;
	fs.rmSync(folder, { recursive: true, force: true });
});

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

// ── helpers ─────────────────────────────────────────────────────────────────

function write(name: string, text: string): string {
	const abs = path.join(folder, name);
	fs.mkdirSync(path.dirname(abs), { recursive: true });
	fs.writeFileSync(abs, text);
	return abs;
}

/** The marker strings in a chunk, in first-appearance order. */
function markersIn(chunk: string): string[] {
	const markers: string[] = [];
	for (const line of chunk.split("\n")) {
		const match = /^<!-- source: (.+?) -->$/.exec(line.trim());
		if (match && !markers.includes(match[1]!)) markers.push(match[1]!);
	}
	return markers;
}

/** A stand-in extractor: returns the fixtures whose source is in the chunk. */
function extractStub(candidates: Candidate[]): ExtractFn {
	return async (chunk) => {
		const markersSeen = markersIn(chunk);
		const present = new Set(markersSeen);
		return { candidates: candidates.filter((candidate) => present.has(candidate.source)), markersSeen };
	};
}

/** A scripted merger that records every input it receives. */
function mergeStub(outputs: MergeOutput[], captured: MergeInput[] = []): MergeFn {
	let index = 0;
	return async (input) => {
		captured.push(input);
		const output = outputs[Math.min(index, outputs.length - 1)];
		index++;
		return output ?? { sections: [], leftOut: [] };
	};
}

function throwingMerge(message: string, calls: { count: number }): MergeFn {
	return async () => {
		calls.count++;
		throw new Error(message);
	};
}

function deps(stages: Stages, overrides: Partial<SweepDeps> = {}): SweepDeps {
	return {
		store: testStore,
		engines: {},
		describe: async () => "unused",
		stages,
		...overrides,
	};
}

/** Poll until `check` passes (bounded), then assert it did. */
async function waitUntil(check: () => boolean, message: string): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (check()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.ok(check(), message);
}

function fakeHeadless(): HeadlessApi {
	return {
		available: () => true,
		unavailableReason: () => null,
		runDemo: async () => {
			throw new Error("unused in this test");
		},
		renderSvg: async () => Buffer.alloc(0),
		renderPdfPages: async (_pdfPath, pages) => pages.map((page) => ({ page, png: Buffer.from("fake-png") })),
	};
}

const LONG_TEXT =
	"Photosynthesis converts light energy into chemical energy stored in glucose and releases oxygen as a byproduct " +
	"of the light dependent reactions that happen inside the chloroplast thylakoid membranes of every plant cell. " +
	"Chlorophyll absorbs red and blue wavelengths while reflecting green light back to the observer.";

function wrapRuns(text: string): Run[] {
	const lines: string[] = [];
	let line = "";
	for (const word of text.split(" ")) {
		if (line && line.length + word.length + 1 > 85) {
			lines.push(line);
			line = word;
		} else {
			line = line ? `${line} ${word}` : word;
		}
	}
	if (line) lines.push(line);
	return lines.map((run, index) => ({ text: run, x: 40, y: 700 - index * 18 }));
}

const section = (title: string, points: Array<[string, string]>): MergeOutput["sections"][number] => ({
	title,
	points: points.map(([text, source]) => ({ text, source, items: [{ text }] })),
});

// ── tests ───────────────────────────────────────────────────────────────────

describe("runSweep", () => {
	it("initial sweep saves an unconfirmed plan, leftOut and coverage", async () => {
		write("a.md", "# Algebra\nSolve for x by factoring.");
		write("b.txt", "Geometry: the area of a circle is pi r squared.");
		const record = testStore.create("Initial sweep", folder);

		const candidates: Candidate[] = [
			{ kind: "fact", category: "process/steps", text: "Solve for x", source: "a.md", evidence: "Solve for x" },
			{ kind: "fact", category: "formula", text: "Area of a circle", source: "b.txt", evidence: "pi r squared" },
		];
		const stages: Stages = {
			extract: extractStub(candidates),
			merge: mergeStub([
				{
					sections: [section("Math", [["Solve for x", "a.md"], ["Area of a circle", "b.txt"]])],
					leftOut: [{ text: "Chapter heading", source: "a.md", reason: "heading" }],
				},
			]),
		};

		const outcome = await runSweep(record.id, "initial", deps(stages));

		assert.equal(outcome.ok, true);
		assert.equal(outcome.mode, "initial");
		assert.equal(outcome.points, 2);
		assert.equal(outcome.leftOut, 1);

		const saved = testStore.get(record.id)!;
		assert.equal(saved.planConfirmed, false, "the plan is a proposal, not an approved scope");
		assert.equal(saved.sections.length, 1);
		assert.deepEqual(
			saved.sections[0]!.points.map((point) => [point.text, point.status]),
			[
				["Solve for x", "unchecked"],
				["Area of a circle", "unchecked"],
			],
		);
		assert.equal(saved.leftOut!.length, 1);
		assert.match(saved.leftOut![0]!.id, /^test_[0-9a-z]+_[0-9a-f]{8}$/, "the store mints the id");

		assert.equal(saved.sweep!.status, "done");
		assert.ok(saved.sweep!.finishedAt);
		const coverage = saved.sweep!.coverage!;
		assert.equal(coverage.files, 2);
		assert.equal(coverage.pages, 2);
		assert.equal(coverage.visionPages, 0);
		assert.deepEqual(coverage.unsupported, []);
		assert.deepEqual(coverage.unreadable, []);
		assert.deepEqual(coverage.empty, []);
		assert.deepEqual(coverage.removed, []);
		assert.deepEqual(Object.keys(saved.sweep!.fileHashes).sort(), ["a.md", "b.txt"]);
	});

	it("writes the timing log: each file's read and the start of every stage", async () => {
		write("a.md", "# Algebra\nSolve for x by factoring.");
		const record = testStore.create("Timing", folder);
		const stages: Stages = {
			extract: extractStub([{ kind: "fact", category: "process/steps", text: "Solve for x", source: "a.md", evidence: "Solve" }]),
			merge: mergeStub([{ sections: [section("Math", [["Solve for x", "a.md"]])], leftOut: [] }]),
		};
		await runSweep(record.id, "initial", deps(stages));

		// The log is appended without waiting: give the writes a moment.
		const file = timingLogPath(record.id);
		let entries: Array<{ event: string; stage?: string; file?: string; during?: string }> = [];
		for (let tries = 0; tries < 50 && entries.length < 5; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			entries = fs.existsSync(file)
				? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
				: [];
		}
		assert.deepEqual(
			entries.filter((entry) => entry.event === "sweep").map((entry) => entry.stage).sort(),
			["building", "done", "finding", "reading"],
		);
		assert.deepEqual(
			entries.filter((entry) => entry.event === "read").map((entry) => [entry.file, entry.during]),
			[["a.md", "sweep"]],
		);
	});

	it("merge failing twice ends in error and saves nothing", async () => {
		write("a.md", "alpha");
		write("b.txt", "beta");
		const record = testStore.create("Merge failure", folder);
		const calls = { count: 0 };

		const stages: Stages = {
			extract: extractStub([
				{ kind: "fact", category: "definition", text: "Alpha", source: "a.md", evidence: "alpha" },
			]),
			merge: throwingMerge("merger exploded", calls),
		};

		const outcome = await runSweep(record.id, "initial", deps(stages));

		assert.equal(outcome.ok, false);
		assert.equal(calls.count, 2, "the merge is retried exactly once");
		assert.match(outcome.error!, /merger exploded/);
		assert.match(outcome.error!, /Read 2 files · 2 pages\./);

		const saved = testStore.get(record.id)!;
		assert.deepEqual(saved.sections, [], "nothing is saved");
		assert.equal(saved.leftOut, undefined);
		assert.equal(saved.sweep!.status, "error");
		assert.match(saved.sweep!.error!, /merger exploded\. Read 2 files · 2 pages\./);
		assert.equal(
			saved.sweep!.coverage!.files,
			0,
			"a failed initial run keeps the (empty) previous totals — it does not fold this run's counts",
		);
	});

	it("resweep with no changes makes no merger call and records lastResweep.files 0", async () => {
		write("a.md", "alpha");
		write("b.txt", "beta");
		const record = testStore.create("No changes", folder);

		const first = await runSweep(
			record.id,
			"initial",
			deps({
				extract: extractStub([
					{ kind: "fact", category: "definition", text: "Alpha", source: "a.md", evidence: "alpha" },
				]),
				merge: mergeStub([{ sections: [section("A", [["Alpha", "a.md"]])], leftOut: [] }]),
			}),
		);
		assert.equal(first.ok, true);
		const before = testStore.get(record.id)!;

		let extractCalls = 0;
		let mergeCalls = 0;
		const stages: Stages = {
			extract: async () => {
				extractCalls++;
				return { candidates: [], markersSeen: [] };
			},
			merge: async () => {
				mergeCalls++;
				return { sections: [], leftOut: [] };
			},
		};

		const outcome = await runSweep(record.id, "resweep", deps(stages));

		assert.equal(outcome.ok, true);
		assert.equal(outcome.points, 0);
		assert.equal(outcome.leftOut, 0);
		assert.equal(extractCalls, 0, "no extraction is needed");
		assert.equal(mergeCalls, 0, "no merger call is made");

		const after = testStore.get(record.id)!;
		assert.deepEqual(after.sections, before.sections, "sections untouched");
		assert.equal(after.pendingAdditions, undefined, "nothing is proposed");
		assert.equal(after.sweep!.status, "done");
		assert.equal(after.sweep!.coverage!.lastResweep!.files, 0);
	});

	it("resweep sends only changed files and existing point texts to the merger, writes pendingAdditions, leaves sections untouched", async () => {
		write("a.md", "alpha v1");
		write("b.txt", "beta v1");
		const record = testStore.create("Changed file", folder);

		const first = await runSweep(
			record.id,
			"initial",
			deps({
				extract: extractStub([
					{ kind: "fact", category: "definition", text: "Alpha", source: "a.md", evidence: "alpha" },
					{ kind: "fact", category: "definition", text: "Beta", source: "b.txt", evidence: "beta" },
				]),
				merge: mergeStub([
					{
						sections: [section("Basics", [["Alpha", "a.md"], ["Beta", "b.txt"]])],
						leftOut: [{ text: "Old noise", source: "a.md", reason: "noise" }],
					},
				]),
			}),
		);
		assert.equal(first.ok, true);
		const before = testStore.get(record.id)!;

		write("b.txt", "beta v2 with new material");
		const captured: MergeInput[] = [];
		const chunks: string[] = [];
		const stages: Stages = {
			extract: async (chunk) => {
				chunks.push(chunk);
				return {
					candidates: [
						{ kind: "fact", category: "definition", text: "Beta two", source: "b.txt", evidence: "v2" },
					],
					markersSeen: markersIn(chunk),
				};
			},
			merge: mergeStub(
				[
					{
						sections: [section("New material", [["Beta two", "b.txt"]])],
						leftOut: [{ text: "New noise", source: "b.txt", reason: "noise" }],
					},
				],
				captured,
			),
		};

		const outcome = await runSweep(record.id, "resweep", deps(stages));

		assert.equal(outcome.ok, true);
		assert.equal(outcome.points, 1);
		assert.ok(chunks.length > 0);
		assert.ok(chunks.every((chunk) => !chunk.includes("a.md")), "unchanged files are not re-read");
		assert.ok(chunks.some((chunk) => chunk.includes("b.txt")));
		assert.equal(captured.length, 1);
		assert.deepEqual(
			captured[0]!.existingPoints,
			before.sections.flatMap((s) =>
				s.points.map((point) => ({ text: point.text, items: point.items.map((item) => item.text) })),
			),
			"the merger receives each existing point with its items",
		);
		assert.deepEqual(
			captured[0]!.existingLeftOut,
			before.leftOut!.map((item) => item.text),
		);
		assert.ok(captured[0]!.candidates.every((candidate) => candidate.source === "b.txt"));

		const after = testStore.get(record.id)!;
		assert.deepEqual(after.sections, before.sections, "existing sections and points are untouched");
		assert.deepEqual(after.pendingAdditions!.sections, [section("New material", [["Beta two", "b.txt"]])]);
		assert.equal(after.pendingAdditions!.leftOut.length, 1);
		assert.match(after.pendingAdditions!.leftOut[0]!.id, /^test_/, "the store mints the pending id");
		assert.equal(after.sweep!.coverage!.lastResweep!.files, 1);
		assert.equal(
			after.sweep!.coverage!.files,
			before.sweep!.coverage!.files,
			"a changed file is re-counted in place, never counted twice (I3)",
		);
		assert.equal(after.sweep!.coverage!.pages, before.sweep!.coverage!.pages);
		assert.deepEqual(after.sweep!.fileStats, { "a.md": { pages: 1, visionPages: 0 }, "b.txt": { pages: 1, visionPages: 0 } });
	});

	it("an addition-free re-sweep writes no empty pending review", async () => {
		write("a.md", "alpha");
		const record = testStore.create("Nothing new", folder);

		await runSweep(
			record.id,
			"initial",
			deps({
				extract: extractStub([
					{ kind: "fact", category: "definition", text: "Alpha", source: "a.md", evidence: "alpha" },
				]),
				merge: mergeStub([{ sections: [section("A", [["Alpha", "a.md"]])], leftOut: [] }]),
			}),
		);

		// The file changed, extraction found a candidate, but the merger judged
		// it adds nothing.
		write("a.md", "alpha revised");
		const stages: Stages = {
			extract: extractStub([
				{ kind: "fact", category: "definition", text: "Alpha", source: "a.md", evidence: "alpha" },
			]),
			merge: mergeStub([{ sections: [], leftOut: [] }]),
		};
		const outcome = await runSweep(record.id, "resweep", deps(stages));

		assert.equal(outcome.ok, true);
		const saved = testStore.get(record.id)!;
		assert.equal(saved.pendingAdditions, undefined, "no empty review is ever stored");
		assert.equal(saved.sweep!.status, "done");
	});

	it("removed file listed in coverage.removed, no points removed", async () => {
		write("a.md", "alpha");
		write("b.txt", "beta");
		const record = testStore.create("Removed file", folder);

		const first = await runSweep(
			record.id,
			"initial",
			deps({
				extract: extractStub([
					{ kind: "fact", category: "definition", text: "Alpha", source: "a.md", evidence: "alpha" },
					{ kind: "fact", category: "definition", text: "Beta", source: "b.txt", evidence: "beta" },
				]),
				merge: mergeStub([
					{ sections: [section("Both", [["Alpha", "a.md"], ["Beta", "b.txt"]])], leftOut: [] },
				]),
			}),
		);
		assert.equal(first.ok, true);
		const before = testStore.get(record.id)!;

		fs.rmSync(path.join(folder, "a.md"));
		let mergeCalls = 0;
		const stages: Stages = {
			extract: extractStub([]),
			merge: async () => {
				mergeCalls++;
				return { sections: [], leftOut: [] };
			},
		};

		const outcome = await runSweep(record.id, "resweep", deps(stages));

		assert.equal(outcome.ok, true);
		assert.deepEqual(outcome.coverage.removed, ["a.md"]);
		assert.equal(mergeCalls, 0);

		const after = testStore.get(record.id)!;
		assert.deepEqual(after.sections, before.sections, "no points are removed");
		assert.deepEqual(after.sweep!.coverage!.removed, ["a.md"]);
		assert.equal(after.sweep!.coverage!.files, 1, "a removed file's stats leave with it");
		assert.equal(after.sweep!.coverage!.pages, 1);
		assert.deepEqual(after.sweep!.fileStats, { "b.txt": { pages: 1, visionPages: 0 } });
		assert.deepEqual(Object.keys(after.sweep!.fileHashes).sort(), ["b.txt"]);
	});

	it("unreadable file never appears in empty", async () => {
		// Page 1 carries an image (vision target) and enough text to keep its
		// marker in a content chunk; the describe stub fails for it.
		const pdf = tinyPdf([
			{ image: true, runs: wrapRuns("Diagram of a cell") },
			{ runs: wrapRuns(LONG_TEXT) },
		]);
		fs.writeFileSync(path.join(folder, "book.pdf"), pdf);
		headlessOverride.current = fakeHeadless();

		const record = testStore.create("Unreadable page", folder);
		let describeCalls = 0;
		const stages: Stages = {
			extract: extractStub([
				{ kind: "fact", category: "definition", text: "Photosynthesis", source: "book.pdf p. 2", evidence: "ATP" },
			]),
			merge: mergeStub([
				{ sections: [section("Biology", [["Photosynthesis", "book.pdf p. 2"]])], leftOut: [] },
			]),
		};

		const outcome = await runSweep(
			record.id,
			"initial",
			deps(stages, {
				describe: async () => {
					describeCalls++;
					throw new Error("vision down");
				},
			}),
		);

		assert.equal(outcome.ok, true);
		assert.ok(describeCalls >= 1, "the image page went to vision");
		const coverage = testStore.get(record.id)!.sweep!.coverage!;
		assert.equal(coverage.files, 1);
		assert.equal(coverage.pages, 2);
		assert.equal(coverage.visionPages, 0);
		assert.ok(coverage.unreadable.includes("book.pdf p. 1 (vision failed)"));
		assert.deepEqual(coverage.empty, [], "the vision-failed page is not reported as nothing found");
	});

	it("a failed vision read is not cached and is re-read on the next sweep (I4)", async () => {
		const pdf = tinyPdf([
			{ image: true, runs: wrapRuns("Diagram of a cell") },
			{ runs: wrapRuns(LONG_TEXT) },
		]);
		fs.writeFileSync(path.join(folder, "book.pdf"), pdf);
		headlessOverride.current = fakeHeadless();
		const record = testStore.create("Vision retry", folder);

		const stages: Stages = {
			extract: extractStub([
				{ kind: "fact", category: "definition", text: "Photosynthesis", source: "book.pdf p. 2", evidence: "ATP" },
			]),
			merge: mergeStub([
				{ sections: [section("Biology", [["Photosynthesis", "book.pdf p. 2"]])], leftOut: [] },
			]),
		};

		const first = await runSweep(
			record.id,
			"initial",
			deps(stages, {
				describe: async () => {
					throw new Error("vision down");
				},
			}),
		);
		assert.equal(first.ok, true);
		const afterFirst = testStore.get(record.id)!.sweep!;
		assert.ok(afterFirst.coverage!.unreadable.includes("book.pdf p. 1 (vision failed)"));
		assert.equal(afterFirst.coverage!.visionPages, 0);
		const cacheDir = path.join(TMP_DATA, "tests", record.id, "sweep");
		assert.equal(
			fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).length : 0,
			0,
			"a transcript with an unreadable unit is never cached",
		);

		// The unchanged file is still re-read because it carries an unreadable
		// entry; this time vision succeeds and the failure is cleared.
		let described = 0;
		const second = await runSweep(
			record.id,
			"resweep",
			deps(stages, {
				describe: async () => {
					described++;
					return "A labelled cell diagram.";
				},
			}),
		);
		assert.equal(second.ok, true);
		assert.ok(described >= 1, "the vision page was retried");
		const afterSecond = testStore.get(record.id)!.sweep!;
		assert.deepEqual(afterSecond.coverage!.unreadable, []);
		assert.equal(afterSecond.coverage!.visionPages, 1);
		const cached = fs.readdirSync(cacheDir);
		assert.equal(cached.length, 1, "the successful transcript is cached");
		assert.match(fs.readFileSync(path.join(cacheDir, cached[0]!), "utf8"), /A labelled cell diagram\./);
	});

	it("retries a failed extraction chunk once, then marks it unreadable and continues (I7)", async () => {
		write("a.md", "alpha material that cannot be extracted");
		write("b.txt", "beta material that extracts fine");
		const record = testStore.create("Chunk failure", folder);
		const calls = { a: 0, b: 0 };

		const stages: Stages = {
			extract: async (chunk) => {
				if (chunk.includes("a.md")) {
					calls.a++;
					throw new Error("extractor exploded");
				}
				calls.b++;
				return {
					candidates: [
						{ kind: "fact", category: "definition", text: "Beta", source: "b.txt", evidence: "beta" },
					],
					markersSeen: markersIn(chunk),
				};
			},
			merge: mergeStub([{ sections: [section("B", [["Beta", "b.txt"]])], leftOut: [] }]),
		};

		const outcome = await runSweep(record.id, "initial", deps(stages));

		assert.equal(outcome.ok, true, "one bad chunk does not kill the sweep");
		assert.equal(calls.a, 2, "the failed chunk is retried exactly once");
		assert.equal(outcome.points, 1, "the other chunk still contributes its points");
		const coverage = testStore.get(record.id)!.sweep!.coverage!;
		assert.ok(coverage.unreadable.includes("a.md (extraction failed)"));
		assert.ok(!coverage.empty.includes("a.md"), "an extraction failure is not 'nothing found'");
	});

	it("an enumeration-unreadable file lands in coverage, not fatal (I10)", async () => {
		write("a.md", "alpha");
		const record = testStore.create("Unreadable file", folder);
		const listing = await enumerateFolder(folder);
		const stages: Stages = {
			enumerate: async () => ({
				...listing,
				unreadable: ["ghost.md (could not read file)"],
			}),
			extract: extractStub([
				{ kind: "fact", category: "definition", text: "Alpha", source: "a.md", evidence: "alpha" },
			]),
			merge: mergeStub([{ sections: [section("A", [["Alpha", "a.md"]])], leftOut: [] }]),
		};

		const outcome = await runSweep(record.id, "initial", deps(stages));

		assert.equal(outcome.ok, true);
		assert.ok(outcome.coverage.unreadable.includes("ghost.md (could not read file)"));
		const coverage = testStore.get(record.id)!.sweep!.coverage!;
		assert.deepEqual(coverage.files, 1, "the unreadable file is not counted as read");
		assert.ok(coverage.unreadable.includes("ghost.md (could not read file)"));
	});

	it("retries enumeration once, then ends in error", async () => {
		write("a.md", "alpha");
		const record = testStore.create("Enumeration failure", folder);
		let calls = 0;
		const stages: Stages = {
			enumerate: async () => {
				calls++;
				throw new Error("file vanished");
			},
			extract: extractStub([]),
			merge: mergeStub([{ sections: [section("A", [["Alpha", "a.md"]])], leftOut: [] }]),
		};

		const outcome = await runSweep(record.id, "initial", deps(stages));

		assert.equal(calls, 2, "enumeration is retried exactly once");
		assert.equal(outcome.ok, false);
		assert.match(outcome.error!, /file vanished/);
		const saved = testStore.get(record.id)!;
		assert.equal(saved.sweep!.status, "error");
		assert.deepEqual(saved.sections, []);
	});

	it("missing models end in error before any model call", async () => {
		write("a.md", "alpha");
		const record = testStore.create("No models", folder);

		const cheap = await runSweep(record.id, "initial", {
			store: testStore,
			engines: {},
			describe: async () => "unused",
		});
		assert.equal(cheap.ok, false);
		assert.equal(cheap.error, "models not configured: cheap");
		assert.equal(testStore.get(record.id)!.sweep!.status, "error");
		assert.equal(testStore.get(record.id)!.sweep!.error, "models not configured: cheap");
		assert.deepEqual(testStore.get(record.id)!.sections, []);

		const strong = await runSweep(record.id, "initial", {
			store: testStore,
			engines: {},
			describe: async () => "unused",
			stages: { extract: extractStub([]) },
		});
		assert.equal(strong.ok, false);
		assert.equal(strong.error, "models not configured: strong");
		assert.equal(testStore.get(record.id)!.sweep!.error, "models not configured: strong");
	});

	it("every outline file reaches the plan writer, each named, with the learner's request; a review sheet stands in only when no file is named an outline", async () => {
		write("Chapter 3 Test Outline.md", "Cellular respiration test: glycolysis, Krebs cycle");
		write("Photosynthesis Test Outline.md", "Photosynthesis test: light reactions, Calvin cycle");
		write("Photosynthesis Review Package.md", "Review questions on photosynthesis");
		const record = testStore.create("Two outlines", folder);
		const captured: MergeInput[] = [];
		const outcome = await runSweep(record.id, "initial", deps({
			extract: extractStub([{ kind: "fact", category: "definition", text: "Calvin cycle", source: "Photosynthesis Test Outline.md", evidence: "Calvin" }]),
			merge: mergeStub([{ sections: [section("Question types", [["Calvin cycle", "Photosynthesis Test Outline.md"]])], leftOut: [] }], captured),
		}, { request: "get the stuff for the photosynthesis test" }));
		assert.equal(outcome.ok, true);
		const outline = captured[0]!.outline;
		assert.match(outline, /--- Outline file: Chapter 3 Test Outline\.md ---\n[^]*glycolysis/);
		assert.match(outline, /--- Outline file: Photosynthesis Test Outline\.md ---\n[^]*Calvin cycle/);
		assert.doesNotMatch(outline, /Review questions/, "files named an outline win over a review sheet");
		assert.equal(captured[0]!.request, "get the stuff for the photosynthesis test");

		const transcript = (rel: string, markdown: string) => ({ rel, markdown }) as Parameters<typeof outlineText>[0][number];
		assert.equal(outlineText([transcript("notes.md", "n"), transcript("Unit Review.md", "review text")]), "review text", "one guide: its text, as before");
		assert.equal(outlineText([transcript("notes.md", "n")]), "");
	});

	it("resweep passes the existing section titles as outline headings", async () => {
		write("a.md", "alpha");
		write("b.txt", "beta");
		const record = testStore.create("Heading reuse", folder);

		const first = await runSweep(
			record.id,
			"initial",
			deps({
				extract: extractStub([
					{ kind: "fact", category: "definition", text: "Alpha", source: "a.md", evidence: "alpha" },
					{ kind: "fact", category: "definition", text: "Beta", source: "b.txt", evidence: "beta" },
				]),
				merge: mergeStub([
					{
						sections: [section("Algebra", [["Alpha", "a.md"]]), section("Geometry", [["Beta", "b.txt"]])],
						leftOut: [],
					},
				]),
			}),
		);
		assert.equal(first.ok, true);

		write("b.txt", "beta v2");
		const captured: MergeInput[] = [];
		const stages: Stages = {
			extract: extractStub([
				{ kind: "fact", category: "definition", text: "Beta two", source: "b.txt", evidence: "v2" },
			]),
			merge: mergeStub(
				[{ sections: [section("Geometry", [["Beta two", "b.txt"]])], leftOut: [] }],
				captured,
			),
		};

		const outcome = await runSweep(record.id, "resweep", deps(stages));

		assert.equal(outcome.ok, true);
		assert.equal(
			captured[0]!.outline,
			"Algebra\nGeometry",
			"additions land under the sections the learner already has",
		);
	});

	it("a timed-out listing marks no file removed and keeps prior hashes", async () => {
		write("a.md", "alpha");
		write("b.txt", "beta");
		const record = testStore.create("Timed out", folder);

		const first = await runSweep(
			record.id,
			"initial",
			deps({
				extract: extractStub([
					{ kind: "fact", category: "definition", text: "Alpha", source: "a.md", evidence: "alpha" },
					{ kind: "fact", category: "definition", text: "Beta", source: "b.txt", evidence: "beta" },
				]),
				merge: mergeStub([
					{ sections: [section("Both", [["Alpha", "a.md"], ["Beta", "b.txt"]])], leftOut: [] },
				]),
			}),
		);
		assert.equal(first.ok, true);
		const hashesBefore = testStore.get(record.id)!.sweep!.fileHashes;

		// The partial walk reaches only b.txt; a.md must not be read as deleted.
		fs.rmSync(path.join(folder, "a.md"));
		const listing = await enumerateFolder(folder);
		const stages: Stages = {
			enumerate: async () => ({ ...listing, timedOut: true }),
			extract: extractStub([]),
			merge: async () => ({ sections: [], leftOut: [] }),
		};

		const outcome = await runSweep(record.id, "resweep", deps(stages));

		assert.equal(outcome.ok, true);
		assert.deepEqual(outcome.coverage.removed, [], "unseen is not removed");
		const after = testStore.get(record.id)!;
		assert.deepEqual(after.sweep!.coverage!.removed, []);
		assert.equal(after.sweep!.fileHashes["a.md"], hashesBefore["a.md"], "the unseen file keeps its prior hash");
		assert.deepEqual(Object.keys(after.sweep!.fileHashes).sort(), ["a.md", "b.txt"]);
		assert.ok(after.sweep!.coverage!.unreadable.includes("(folder listing timed out — some files may be missing)"));
	});

	it("starting a run clears a prior error and finishedAt", async () => {
		write("a.md", "alpha");
		const record = testStore.create("Status hygiene", folder);

		// Seed the terminal state a finished prior sweep leaves behind.
		testStore.updateSweep(record.id, {
			status: "done",
			startedAt: "2020-01-01T00:00:00.000Z",
			finishedAt: "2020-01-01T00:05:00.000Z",
			fileHashes: {},
		});

		// A run that errors must not keep the old finish time.
		const failed = await runSweep(record.id, "initial", {
			store: testStore,
			engines: {},
			describe: async () => "unused",
		});
		assert.equal(failed.error, "models not configured: cheap");
		const errored = testStore.get(record.id)!;
		assert.equal(errored.sweep!.error, "models not configured: cheap");
		assert.equal(errored.sweep!.finishedAt, undefined, "the prior finishedAt is cleared at start");

		// A later successful run must not carry the old error.
		const outcome = await runSweep(
			record.id,
			"initial",
			deps({
				extract: extractStub([
					{ kind: "fact", category: "definition", text: "Alpha", source: "a.md", evidence: "alpha" },
				]),
				merge: mergeStub([{ sections: [section("A", [["Alpha", "a.md"]])], leftOut: [] }]),
			}),
		);
		assert.equal(outcome.ok, true);
		const done = testStore.get(record.id)!;
		assert.equal(done.sweep!.status, "done");
		assert.equal(done.sweep!.error, undefined, "the prior error is cleared at start");
		assert.ok(done.sweep!.finishedAt);
	});

	it("merge failure on a resweep stores cumulative coverage", async () => {
		write("a.md", "alpha");
		write("b.txt", "beta");
		const record = testStore.create("Resweep merge failure", folder);

		const first = await runSweep(
			record.id,
			"initial",
			deps({
				extract: extractStub([
					{ kind: "fact", category: "definition", text: "Alpha", source: "a.md", evidence: "alpha" },
					{ kind: "fact", category: "definition", text: "Beta", source: "b.txt", evidence: "beta" },
				]),
				merge: mergeStub([
					{ sections: [section("Basics", [["Alpha", "a.md"], ["Beta", "b.txt"]])], leftOut: [] },
				]),
			}),
		);
		assert.equal(first.ok, true);
		const initialCoverage = testStore.get(record.id)!.sweep!.coverage!;
		assert.equal(initialCoverage.files, 2);

		write("b.txt", "beta v2");
		const calls = { count: 0 };
		const outcome = await runSweep(
			record.id,
			"resweep",
			deps({
				extract: extractStub([
					{ kind: "fact", category: "definition", text: "Beta two", source: "b.txt", evidence: "v2" },
				]),
				merge: throwingMerge("merger exploded", calls),
			}),
		);

		assert.equal(outcome.ok, false);
		assert.equal(calls.count, 2);
		assert.equal(outcome.coverage.files, 2, "the audit baseline covers the whole folder, without adding re-read files");
		const saved = testStore.get(record.id)!;
		const coverage = saved.sweep!.coverage!;
		assert.equal(saved.sweep!.status, "error");
		assert.match(saved.sweep!.error!, /Read 1 file · 1 page\./);
		assert.equal(coverage.files, initialCoverage.files, "a failed re-sweep adds no files (I3)");
		assert.equal(coverage.pages, initialCoverage.pages, "a failed re-sweep adds no pages");
	});

	it("initial mode recovers from saved sections alone, even with no file hashes (I11)", async () => {
		const record = testStore.create("Plan-only recovery", folder);
		write("a.md", "# Algebra\nSolve for x.");
		testStore.saveSweepPlan(record.id, [section("Math", [["Solve for x", "a.md"]])], []);
		testStore.updateSweep(record.id, { status: "running", startedAt: "2026-11-20T00:00:00.000Z" });

		const calls = { enumerate: 0, extract: 0, merge: 0 };
		const outcome = await runSweep(
			record.id,
			"initial",
			deps({
				enumerate: async () => {
					calls.enumerate++;
					return { files: [], unsupported: [], unreadable: [], timedOut: false };
				},
				extract: (async () => {
					calls.extract++;
					return { candidates: [], markersSeen: [] };
				}) as ExtractFn,
				merge: (async () => {
					calls.merge++;
					return { sections: [], leftOut: [] };
				}) as MergeFn,
			}),
		);

		assert.equal(outcome.ok, true);
		assert.equal(outcome.points, 1);
		assert.deepEqual(calls, { enumerate: 0, extract: 0, merge: 0 }, "nothing re-ran");
		const saved = testStore.get(record.id)!;
		assert.equal(saved.sweep!.status, "done", "the interrupted sweep is closed");
		assert.equal(saved.sections.some((section) => section.points.some((point) => point.text === "Solve for x")), true);
	});

	it("initial mode finishes from the record when the plan save landed before a crash", async () => {
		const record = testStore.create("Crash recovery", folder);
		write("a.md", "# Algebra\nSolve for x.");
		testStore.saveSweepPlan(
			record.id,
			[section("Math", [["Solve for x", "a.md"]])],
			[{ text: "Chapter heading", source: "a.md", reason: "heading" }],
		);
		const coverage = { files: 1, pages: 2, visionPages: 0, unsupported: [], unreadable: [], empty: [], removed: [] };
		testStore.updateSweep(record.id, {
			status: "running",
			startedAt: "2026-11-20T00:00:00.000Z",
			fileHashes: { "a.md": "hash" },
			coverage,
		});

		const calls = { enumerate: 0, extract: 0, merge: 0 };
		const outcome = await runSweep(
			record.id,
			"initial",
			deps({
				enumerate: async () => {
					calls.enumerate++;
					return { files: [], unsupported: [], unreadable: [], timedOut: false };
				},
				extract: (async () => {
					calls.extract++;
					return { candidates: [], markersSeen: [] };
				}) as ExtractFn,
				merge: (async () => {
					calls.merge++;
					return { sections: [], leftOut: [] };
				}) as MergeFn,
			}),
		);

		assert.equal(outcome.ok, true);
		assert.equal(outcome.points, 1);
		assert.equal(outcome.leftOut, 1);
		assert.deepEqual(outcome.coverage, coverage, "the stored coverage is reported, not recomputed");
		assert.deepEqual(calls, { enumerate: 0, extract: 0, merge: 0 }, "nothing re-ran");
		const saved = testStore.get(record.id)!;
		assert.equal(saved.sweep!.status, "done", "the interrupted sweep is closed");
		assert.equal(saved.sections.length, 1, "the already-saved plan is untouched");
	});

	it("a prefetched file reuses the cached read and is not described again during the sweep", async () => {
		const abs = write("notes.png", "fake image bytes");
		const record = testStore.create("Prefetched", folder);

		const visionStages = (): Stages => ({
			extract: extractStub([
				{ kind: "fact", category: "labeled diagram", text: "Cell", source: "notes.png", evidence: "label" },
			]),
			merge: mergeStub([{ sections: [section("Biology", [["Cell", "notes.png"]])], leftOut: [] }]),
		});

		// Baseline: the same folder with no prefetch.
		const baseline = testStore.create("Prefetch baseline", folder);
		const baselineOutcome = await runSweep(baseline.id, "initial", deps(visionStages(), { describe: async () => "A labelled cell." }));

		let describeCalls = 0;
		await prefetchTranscript(record.id, folder, abs, {
			engines: {},
			describe: async () => {
				describeCalls++;
				return "A labelled cell.";
			},
		});
		assert.equal(describeCalls, 1, "prefetch described the image once");

		describeCalls = 0;
		const outcome = await runSweep(
			record.id,
			"initial",
			deps(visionStages(), {
				describe: async () => {
					describeCalls++;
					return "A labelled cell.";
				},
			}),
		);

		assert.equal(describeCalls, 0, "the sweep reused the prefetched transcript");
		assert.equal(outcome.ok, true);
		assert.equal(outcome.points, baselineOutcome.points);
		assert.equal(outcome.leftOut, baselineOutcome.leftOut);
		assert.deepEqual(outcome.coverage, baselineOutcome.coverage, "prefetch does not change the outcome");
	});

	it("a file read ahead from the test folder is reused when the sweep runs on its download subfolder", async () => {
		const abs = write("pulled/2026-12-14/leaf.png", "fake leaf image bytes");
		const sub = path.join(folder, "pulled", "2026-12-14");
		const record = testStore.create("Subfolder sweep", sub);

		let describeCalls = 0;
		const describe = async (): Promise<string> => {
			describeCalls++;
			return "A labelled leaf.";
		};
		// The browse prefetch names the file from the test's own folder.
		await prefetchTranscript(record.id, folder, abs, { engines: {}, describe });
		assert.equal(describeCalls, 1);

		describeCalls = 0;
		let markers: string[] = [];
		const outcome = await runSweep(
			record.id,
			"initial",
			deps(
				{
					extract: async (chunk) => {
						markers = markersIn(chunk);
						return { candidates: [{ kind: "fact", category: "labeled diagram", text: "Leaf", source: "leaf.png", evidence: "label" }], markersSeen: markers };
					},
					merge: mergeStub([{ sections: [section("Biology", [["Leaf", "leaf.png"]])], leftOut: [] }]),
				},
				{ describe },
			),
		);
		assert.equal(outcome.ok, true);
		assert.equal(describeCalls, 0, "the sweep reused the read from browsing");
		assert.deepEqual(markers, ["leaf.png"], "the reused transcript carries the sweep's own name for the file");
	});

	it("a sweep racing a prefetch of the same file shares one read", async () => {
		const abs = write("book.png", "fake image bytes for the race");
		const record = testStore.create("Shared read", folder);
		const listing = await enumerateFolder(folder);

		let describeCalls = 0;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const describe = async (): Promise<string> => {
			describeCalls++;
			await gate;
			return "A labelled cell diagram.";
		};

		let enumerated!: () => void;
		const enumeratedOnce = new Promise<void>((resolve) => {
			enumerated = resolve;
		});
		const stages: Stages = {
			enumerate: async () => {
				enumerated();
				return listing;
			},
			extract: extractStub([
				{ kind: "fact", category: "labeled diagram", text: "Cell", source: "book.png", evidence: "label" },
			]),
			merge: mergeStub([{ sections: [section("Biology", [["Cell", "book.png"]])], leftOut: [] }]),
		};

		const prefetch = prefetchTranscript(record.id, folder, abs, { engines: {}, describe });
		await waitUntil(() => describeCalls === 1, "the prefetch reached the vision call first");

		const sweep = runSweep(record.id, "initial", deps(stages, { describe }));
		await enumeratedOnce;
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(describeCalls, 1, "the sweep joined the in-flight read instead of starting a second");
		release();

		const [outcome] = await Promise.all([sweep, prefetch]);
		assert.equal(outcome.ok, true);
		assert.equal(describeCalls, 1, "describe ran once in total for the file");
	});

	it("a read that never ends is listed unreadable, the plan builds from the rest, and the next sweep reads it afresh", async () => {
		write("stuck.png", "fake image bytes that never finish reading");
		write("notes.md", "alpha material");
		const record = testStore.create("Stuck read", folder);

		let describeCalls = 0;
		let release!: () => void;
		const never = new Promise<void>((resolve) => {
			release = resolve;
		});
		let stuck = true;
		const describe = async (): Promise<string> => {
			describeCalls++;
			if (stuck) await never;
			return "A labelled cell diagram.";
		};
		const captured: MergeInput[] = [];
		const stages: Stages = {
			readLimitMs: 50,
			extract: extractStub([
				{ kind: "fact", category: "c", text: "Alpha", source: "notes.md", evidence: "e" },
				{ kind: "fact", category: "c", text: "Cell", source: "stuck.png", evidence: "e" },
			]),
			merge: mergeStub([{ sections: [section("Notes", [["Alpha", "notes.md"]])], leftOut: [] }], captured),
		};

		try {
			const first = await runSweep(record.id, "initial", deps(stages, { describe }));
			assert.equal(first.ok, true);
			assert.ok(first.coverage.unreadable.includes("stuck.png (took too long to read)"), "the stuck file is named as unreadable");
			assert.deepEqual(captured[0]!.candidates.map((candidate) => candidate.source), ["notes.md"], "the plan is built from the other file");

			stuck = false;
			const second = await runSweep(record.id, "resweep", deps(stages, { describe }));
			assert.equal(second.ok, true);
			assert.equal(describeCalls, 2, "the re-sweep started a fresh read instead of joining the stuck one");
			assert.ok(!second.coverage.unreadable.some((entry) => entry.startsWith("stuck.png")), "the fresh read finished");
		} finally {
			release();
		}
	});

	it("each file is searched as soon as it is read, and its items reach the plan in folder (alphabetical rel) order", async () => {
		write("b.txt", "beta material");
		write("a.md", "alpha material");
		write("c.md", "gamma material");
		const record = testStore.create("Read order", folder);
		let merged: string[] = [];

		const stages: Stages = {
			extract: async (chunk) => {
				const markersSeen = markersIn(chunk);
				// The first file's search finishes last: arrival order must not leak into the plan.
				if (markersSeen[0] === "a.md") await new Promise((resolve) => setTimeout(resolve, 50));
				return {
					candidates: markersSeen.map((source) => ({ kind: "fact" as const, category: "c", text: source, source, evidence: "e" })),
					markersSeen,
				};
			},
			merge: async (input) => {
				merged = input.candidates.map((candidate) => candidate.source);
				return { sections: [], leftOut: [] };
			},
		};

		const outcome = await runSweep(record.id, "initial", deps(stages));

		assert.equal(outcome.ok, true);
		assert.deepEqual(merged, ["a.md", "b.txt", "c.md"]);
	});

	it("a file searched while browsing is not searched again by the sweep, and keeps the sweep's name for it", async () => {
		const pulled = path.join(folder, "pulled");
		const abs = write("pulled/a.md", "alpha material");
		const record = testStore.create("Shared search", pulled);
		let searches = 0;
		let merged: string[] = [];
		const extract: ExtractFn = async (chunk) => {
			searches++;
			const markersSeen = markersIn(chunk);
			return {
				candidates: markersSeen.map((source) => ({ kind: "fact" as const, category: "c", text: source, source, evidence: "e" })),
				markersSeen,
			};
		};

		// The browse prefetch names the file from the test folder above it.
		await prefetchTranscript(record.id, folder, abs, { engines: {}, describe: async () => "unused", stages: { extract } });
		const outcome = await runSweep(record.id, "initial", deps({
			extract,
			merge: async (input) => {
				merged = input.candidates.map((candidate) => candidate.source);
				return { sections: [], leftOut: [] };
			},
		}));

		assert.equal(outcome.ok, true);
		assert.equal(searches, 1);
		assert.deepEqual(merged, ["a.md"]);
	});

	it("prefetch ignores a file outside the materials folder without throwing", async () => {
		const record = testStore.create("Outside file", folder);
		const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-sweep-outside-"));
		const outside = path.join(outsideDir, "outside.png");
		fs.writeFileSync(outside, "outside bytes");
		let describeCalls = 0;

		try {
			await prefetchTranscript(record.id, folder, outside, {
				engines: {},
				describe: async () => {
					describeCalls++;
					return "unused";
				},
			});
		} finally {
			fs.rmSync(outsideDir, { recursive: true, force: true });
		}

		assert.equal(describeCalls, 0, "an outside file is never read");
	});
});