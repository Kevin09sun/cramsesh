/**
 * Task 5 — the sweep's extractor and merger stages.
 *
 * chunkTranscripts carries the marker in force into every chunk; the
 * extractor rejects a source that is not one of the chunk's markers and
 * accepts the retry; the merger turns candidates into sections + Left out,
 * and its system prompt states the archetype / folded-fact / noise rules. Scripted
 * faux engines stand in for both models — no network, no stores.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxToolCall,
	type FauxResponseStep,
	type ToolCall,
} from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import type { Transcript } from "../src/agent/subagents/sweep/transcribe.ts";
import type { Candidate } from "../src/agent/subagents/sweep/extract.ts";
import { chunkTranscripts, extractCandidates } from "../src/agent/subagents/sweep/extract.ts";
import { bucketCandidates, MERGE_MAX_CHARS, mergeCandidates, mergeMaxChars, unplacedByMerger } from "../src/agent/subagents/sweep/merge.ts";
import { CHUNK_BUDGET } from "../src/agent/subagents/sweep/run-sweep.ts";
import { SWEEP_EXTRACTOR_SYSTEM, SWEEP_MERGER_SYSTEM, SWEEP_RECONCILE_SYSTEM } from "../src/agent/subagents/sweep/prompts.ts";

function fauxEngine(steps: FauxResponseStep[]): PiEngine {
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	faux.setResponses(steps);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

function submit(toolName: string, value: ToolCall["arguments"], id: string): FauxResponseStep {
	return fauxAssistantMessage([fauxToolCall(toolName, value, { id })], { stopReason: "toolUse" });
}

const noUsage = (): void => {};

function transcript(rel: string, markdown: string): Transcript {
	return { rel, markdown, pages: 1, visionPages: 0, unreadable: [] };
}

const CANDIDATES: Candidate[] = [
	{
		kind: "skill",
		category: "process/steps",
		text: "Solve a quadratic equation by factoring",
		source: "unit.pdf p. 2",
		evidence: "Factor, set each factor to zero, solve.",
	},
	{
		kind: "fact",
		category: "formula",
		text: "Quadratic formula",
		source: "unit.pdf p. 3",
		evidence: "x = (-b ± √(b² - 4ac)) / 2a",
	},
];

describe("sweep stages", () => {
	it("the extractor is given about one page at a time", () => {
		// Measured 2026-12-18 on a 61-page folder: at 4096 tokens a chunk the
		// extractor stopped partway in every rerun and skipped 2-5 whole pages;
		// at 1024 it skipped none. Raise it only after re-measuring that.
		assert.ok(CHUNK_BUDGET <= 1024, "a bigger chunk makes the extractor skip whole pages");
	});

	it("a merge fits one call up to MERGE_MAX_CHARS, less for a model with a small context window", () => {
		assert.equal(mergeMaxChars(undefined), MERGE_MAX_CHARS);
		const engine = fauxEngine([]);
		assert.equal(mergeMaxChars({ ...engine, model: { ...engine.model, contextWindow: 1_000_000 } }), MERGE_MAX_CHARS);
		assert.equal(mergeMaxChars({ ...engine, model: { ...engine.model, contextWindow: 128_000 } }), 128_000);
	});

	it("chunkTranscripts carries the active marker into each chunk", () => {
		const markdown = [
			"<!-- source: notes.pdf p. 1 -->",
			"alpha ".repeat(20).trim(),
			"<!-- source: notes.pdf p. 2 -->",
			"beta ".repeat(20).trim(),
		].join("\n");

		const chunks = chunkTranscripts([transcript("notes.pdf", markdown)], 20);

		assert.ok(chunks.length >= 2, "the small budget forces a split");
		const alpha = chunks.find((chunk) => chunk.includes("alpha"));
		assert.ok(alpha, "the first unit survives");
		assert.ok(alpha.startsWith("<!-- source: notes.pdf p. 1 -->"), alpha);
		const beta = chunks.find((chunk) => chunk.includes("beta"));
		assert.ok(beta, "the second unit survives");
		assert.ok(beta.startsWith("<!-- source: notes.pdf p. 2 -->"), beta);
	});

	it("chunkTranscripts keeps the marker exact when chunkNotes dropped a blank line at a break", () => {
		// The blank line after the first unit triggers a break and chunkNotes
		// drops it; a naive running cursor then lags and labels the last chunk
		// with b.pdf p. 1 instead of b.pdf p. 2.
		const markdown = [
			"<!-- source: b.pdf p. 1 -->",
			"a".repeat(40),
			"",
			"middle",
			"<!-- source: b.pdf p. 2 -->",
			"c".repeat(40),
		].join("\n");

		const chunks = chunkTranscripts([transcript("b.pdf", markdown)], 10);
		const last = chunks[chunks.length - 1]!;

		assert.ok(last.includes("c".repeat(40)), "the final unit is its own chunk");
		assert.ok(last.startsWith("<!-- source: b.pdf p. 2 -->"), last);
		assert.equal(last.includes("b.pdf p. 1"), false, "the previous unit's marker never leaks forward");
	});

	it("chunkTranscripts emits no chunk made only of marker lines", () => {
		const markdown = [
			"<!-- source: a.pdf p. 1 -->",
			"",
			"<!-- source: a.pdf p. 2 -->",
			"the only real content here",
		].join("\n");

		const chunks = chunkTranscripts([transcript("a.pdf", markdown)], 5);

		assert.equal(chunks.length, 1, "marker-only chunks are skipped");
		assert.ok(chunks[0]!.includes("the only real content here"));
		assert.ok(chunks[0]!.startsWith("<!-- source: a.pdf p. 2 -->"), chunks[0]);
	});

	it("extractCandidates rejects a candidate with a source not in the chunk then accepts the retry", async () => {
		const chunk =
			"<!-- source: notes.pdf p. 3 -->\nMitochondria produce ATP through cellular respiration.";
		const good = {
			candidates: [
				{
					kind: "fact",
					category: "definition",
					text: "Mitochondria produce ATP",
					source: "notes.pdf p. 3",
					evidence: "Mitochondria produce ATP through cellular respiration.",
				},
			],
		};
		const bad = {
			candidates: [{ ...good.candidates[0]!, source: "notes.pdf p. 9" }],
		};

		const engine = fauxEngine([
			submit("submit_candidates", bad, "bad-source"),
			submit("submit_candidates", good, "good-source"),
		]);

		const result = await extractCandidates(chunk, { engine, onUsage: noUsage });

		assert.deepEqual(result.candidates, good.candidates);
		assert.deepEqual(result.markersSeen, ["notes.pdf p. 3"]);
	});

	it("extractCandidates reports every marker in a multi-marker chunk", async () => {
		const chunk = [
			"<!-- source: a.pdf p. 1 -->",
			"first unit",
			"<!-- source: a.pdf p. 2 -->",
			"second unit",
		].join("\n");
		const good = {
			candidates: [
				{
					kind: "fact",
					category: "definition",
					text: "second unit",
					source: "a.pdf p. 2",
					evidence: "second unit",
				},
			],
		};

		const result = await extractCandidates(chunk, {
			engine: fauxEngine([submit("submit_candidates", good, "multi-marker")]),
			onUsage: noUsage,
		});

		assert.deepEqual(result.markersSeen, ["a.pdf p. 1", "a.pdf p. 2"]);
	});

	it("mergeCandidates returns sections and leftOut", async () => {
		const plan = {
			sections: [
				{
					title: "Quadratic equations",
					points: [{ text: "Solve a quadratic by factoring", source: "unit.pdf p. 2", items: [{ text: "factor" }] }],
				},
			],
			leftOut: [{ text: "Chapter 4 title slide", source: "unit.pdf p. 1", reason: "slide title" }],
		};
		const engine = fauxEngine([submit("submit_plan", plan, "plan-1")]);

		const out = await mergeCandidates(
			{ candidates: CANDIDATES, outline: "", existingPoints: [], existingLeftOut: [], request: "" },
			{ engine, onUsage: noUsage },
		);

		assert.deepEqual(out.sections, plan.sections);
		assert.deepEqual(out.leftOut, plan.leftOut);
	});

	it("rejects a first-sweep plan split by topic, then accepts one Question types section", async () => {
		const pointOf = (text: string) => ({
			text,
			source: "unit.pdf p. 1",
			items: [{ text: `${text} fact` }],
		});
		const split = {
			sections: [
				{ title: "Unit one", points: [pointOf("Define")] },
				{ title: "Unit two", points: [pointOf("Match")] },
			],
			leftOut: [],
		};
		const single = { sections: [{ title: "Question types", points: [pointOf("Define"), pointOf("Match")] }], leftOut: [] };
		const engine = fauxEngine([
			submit("submit_plan", split, "split-1"),
			submit("submit_plan", single, "single-1"),
		]);

		const out = await mergeCandidates(
			{ candidates: CANDIDATES, outline: "", existingPoints: [], existingLeftOut: [], request: "" },
			{ engine, onUsage: noUsage },
		);

		assert.deepEqual(
			out.sections.map((section) => section.title),
			["Question types"],
			"the topic split is rejected and the retry lands in one section",
		);
	});

	it("mergeCandidates prompt contains the one-section, question-type, size, checklist and noise rules", () => {
		assert.match(SWEEP_MERGER_SYSTEM, /one point for every kind of question/);
		assert.match(SWEEP_MERGER_SYSTEM, /ONE section titled "Question types"/);
		assert.match(SWEEP_MERGER_SYSTEM, /study in 20 to 30 questions/);
		assert.match(SWEEP_MERGER_SYSTEM, /Every item is ONE single-part question checking one idea/);
		assert.match(SWEEP_MERGER_SYSTEM, /Worked examples, practice problems, answer keys and sample numbers are never items/);
		assert.match(SWEEP_MERGER_SYSTEM, /topics the outline does not name/);
		assert.match(SWEEP_MERGER_SYSTEM, /new material belongs to an EXISTING POINT/);
		assert.match(SWEEP_MERGER_SYSTEM, /Noise/);
		assert.match(SWEEP_MERGER_SYSTEM, /Left out/);
		assert.match(SWEEP_EXTRACTOR_SYSTEM, /recall over precision/);
		assert.match(SWEEP_RECONCILE_SYSTEM, /ONE section titled "Question types"/);
		assert.match(SWEEP_RECONCILE_SYSTEM, /Merge duplicate archetypes/);
		assert.match(SWEEP_RECONCILE_SYSTEM, /Every item is ONE single-part question checking one idea/);
		assert.match(SWEEP_RECONCILE_SYSTEM, /study in 20 to 30 questions/);
		assert.match(SWEEP_RECONCILE_SYSTEM, /Never drop a point except into Left out/);
	});

	it("the merger prompt carries the full outline text and the schema carries items", async () => {
		const plan = {
			sections: [
				{ title: "Unit", points: [{ text: "Q type", source: "p. 1", items: [{ text: "fact" }] }] },
			],
			leftOut: [],
		};
		const base = fauxEngine([submit("submit_plan", plan, "outline")]);
		let prompt = "";
		const engine: PiEngine = {
			...base,
			streamFn: ((model: unknown, context: unknown, ...rest: unknown[]) => {
				prompt = JSON.stringify(context);
				return (base.streamFn as (...args: unknown[]) => unknown)(model, context, ...rest);
			}) as PiEngine["streamFn"],
		};
		const out = await mergeCandidates(
			{
				candidates: CANDIDATES,
				outline: "UNIT 1 — LIMITS\n- question type: match graphs",
				existingPoints: [{ text: "old point", items: ["old item"] }],
				existingLeftOut: [], request: "",
			},
			{ engine, onUsage: noUsage },
		);
		assert.match(prompt, /TEST OUTLINE \/ REVIEW SHEET \(full text\)/);
		assert.match(prompt, /UNIT 1 — LIMITS/);
		assert.match(prompt, /old point/);
		assert.match(prompt, /old item/);
		assert.deepEqual(out.sections[0]!.points[0]!.items, [{ text: "fact" }]);
	});

	it("mergeCandidates rejects a plan over the size limit and takes the corrected one", async () => {
		const point = (n: number, items: number) => ({
			text: `Question type ${n}`,
			source: "a.pdf p. 1",
			items: Array.from({ length: items }, (_, i) => ({ text: `idea ${n}.${i}` })),
		});
		const tooMany = { sections: [{ title: "Question types", points: Array.from({ length: 41 }, (_, n) => point(n, 1)) }], leftOut: [] };
		const tooDeep = { sections: [{ title: "Question types", points: [point(0, 30), point(1, 12)] }], leftOut: [] };
		const fine = { sections: [{ title: "Question types", points: [point(0, 20), point(1, 8)] }], leftOut: [] };
		let context = "";
		const base = fauxEngine([
			submit("submit_plan", tooMany, "too-many"),
			submit("submit_plan", tooDeep, "too-deep"),
			submit("submit_plan", fine, "fine"),
		]);
		const engine: PiEngine = {
			...base,
			streamFn: ((model: unknown, ctx: unknown, ...rest: unknown[]) => {
				context = JSON.stringify(ctx);
				return (base.streamFn as (...args: unknown[]) => unknown)(model, ctx, ...rest);
			}) as PiEngine["streamFn"],
		};
		const out = await mergeCandidates(
			{ candidates: CANDIDATES, outline: "", existingPoints: [], existingLeftOut: [], request: "" },
			{ engine, onUsage: noUsage },
		);
		assert.equal(out.sections[0]!.points.length, 2);
		assert.match(context, /would ask 41 questions \(one per checklist item\); the limit is 40/);
		assert.match(context, /would ask 42 questions/, "two question types of 30 + 12 are counted together");
	});

	it("a re-sweep counts existing questions toward the limit", async () => {
		const existingPoints = Array.from({ length: 20 }, (_, n) => ({ text: `Existing ${n}`, items: ["idea a", "idea b"] }));
		const oneNew = {
			sections: [{ title: "Question types", points: [{ text: "Brand new type", source: "b.pdf p. 1", items: [{ text: "x" }] }] }],
			leftOut: [],
		};
		const intoExisting = {
			sections: [{ title: "Question types", points: [{ text: "Existing 3", source: "b.pdf p. 1", items: [{ text: "idea a" }] }] }],
			leftOut: [],
		};
		const engine = fauxEngine([submit("submit_plan", oneNew, "new"), submit("submit_plan", intoExisting, "existing")]);
		const out = await mergeCandidates(
			{ candidates: CANDIDATES, outline: "", existingPoints, existingLeftOut: [], request: "" },
			{ engine, onUsage: noUsage },
		);
		assert.equal(out.sections[0]!.points[0]!.text, "Existing 3", "the 41st question was refused; a known idea adds nothing");
	});

	it("mergeCandidates allows an empty plan in re-sweep mode", async () => {
		const plan = { sections: [], leftOut: [] };
		const engine = fauxEngine([submit("submit_plan", plan, "re-sweep-empty")]);

		const out = await mergeCandidates(
			{
				candidates: CANDIDATES,
				outline: "",
				existingPoints: [{ text: "Solve a quadratic by factoring", items: ["factor x² + 5x + 6"] }],
				existingLeftOut: [], request: "",
			},
			{ engine, onUsage: noUsage },
		);

		assert.deepEqual(out.sections, []);
		assert.deepEqual(out.leftOut, []);
	});

	it("mergeCandidates overflow merges files that cannot share a bucket separately and keeps an all-noise bucket's Left out", async () => {
		// Two source files, each under the faux merger's limit on its own but too big to
		// share a bucket, so the merger runs once per file.
		const candidates: Candidate[] = [];
		for (let index = 0; index < 300; index++) {
			candidates.push({
				kind: "fact",
				category: "definition",
				text: `alpha fact ${index} ${"x".repeat(300)}`,
				source: "a.pdf p. 1",
				evidence: "e",
			});
			candidates.push({
				kind: "fact",
				category: "definition",
				text: `beta fact ${index} ${"x".repeat(300)}`,
				source: "b.pdf p. 1",
				evidence: "e",
			});
		}
		assert.ok(JSON.stringify(candidates).length > mergeMaxChars(fauxEngine([])), "the fixture forces the overflow path");

		// The first bucket (a.pdf) is all noise and legitimately submits no
		// sections; the second bucket carries the plan. A third call reconciles
		// the two partial plans (I6).
		const engine = fauxEngine([
			submit(
				"submit_plan",
				{
					sections: [],
					leftOut: [{ text: "all of alpha", source: "a.pdf p. 1", reason: "filler examples" }],
				},
				"bucket-a",
			),
			submit(
				"submit_plan",
				{
					sections: [
						{ title: "Beta material", points: [{ text: "A beta point", source: "b.pdf p. 1", items: [{ text: "beta fact" }] }] },
					],
					leftOut: [{ text: "a beta citation", source: "b.pdf p. 1", reason: "citation" }],
				},
				"bucket-b",
			),
			submit(
				"submit_plan",
				{
					sections: [
						{ title: "Beta material", points: [{ text: "A beta point", source: "b.pdf p. 1", items: [{ text: "beta fact" }] }] },
					],
					leftOut: [
						{ text: "all of alpha", source: "a.pdf p. 1", reason: "filler examples" },
						{ text: "a beta citation", source: "b.pdf p. 1", reason: "citation" },
					],
				},
				"reconcile",
			),
		]);

		const out = await mergeCandidates(
			{ candidates, outline: "", existingPoints: [], existingLeftOut: [], request: "" },
			{ engine, onUsage: noUsage },
		);

		assert.deepEqual(out.sections, [
			{ title: "Beta material", points: [{ text: "A beta point", source: "b.pdf p. 1", items: [{ text: "beta fact" }] }] },
		]);
		assert.deepEqual(
			out.leftOut.map((item) => item.text).sort(),
			["a beta citation", "all of alpha"],
			"both buckets' Left out lists survive the reconcile",
		);
	});

	it("packs many small files into few buckets, never splitting a file that fits", () => {
		// 34 files of ~12k chars each (~400k in all): one bucket per file would
		// be 34 strong-model calls; packed whole, it is four.
		const candidates: Candidate[] = [];
		for (let file = 0; file < 34; file++) {
			for (let index = 0; index < 30; index++) {
				candidates.push({
					kind: "fact",
					category: "definition",
					text: `file ${file} fact ${index} ${"x".repeat(330)}`,
					source: `file-${file}.pdf p. ${index + 1}`,
					evidence: "e",
				});
			}
		}
		const buckets = bucketCandidates(candidates, 150_000);
		assert.equal(buckets.length, 4);
		assert.deepEqual(buckets.flat(), candidates, "every candidate, in order, exactly once");
		for (const bucket of buckets) {
			assert.ok(JSON.stringify(bucket).length <= 150_000, "each bucket fits one call");
		}
		const bucketOf = new Map<string, Set<number>>();
		buckets.forEach((bucket, index) => {
			for (const candidate of bucket) {
				const file = candidate.source.replace(/ p\. \d+$/, "");
				bucketOf.set(file, (bucketOf.get(file) ?? new Set()).add(index));
			}
		});
		for (const [file, indexes] of bucketOf) assert.equal(indexes.size, 1, `${file} stays in one bucket`);
	});

	it("reports each part and the join while merging in parts", async () => {
		const candidates: Candidate[] = [];
		for (let index = 0; index < 300; index++) {
			for (const file of ["a", "b"]) {
				candidates.push({
					kind: "fact",
					category: "definition",
					text: `${file} fact ${index} ${"x".repeat(300)}`,
					source: `${file}.pdf p. 1`,
					evidence: "e",
				});
			}
		}
		const plan = {
			sections: [{ title: "Question types", points: [{ text: "P", source: "a.pdf p. 1", items: [{ text: "f" }] }] }],
			leftOut: [],
		};
		const engine = fauxEngine([
			submit("submit_plan", plan, "part-1"),
			submit("submit_plan", plan, "part-2"),
			submit("submit_plan", plan, "join"),
		]);
		const steps: unknown[] = [];
		await mergeCandidates(
			{ candidates, outline: "", existingPoints: [], existingLeftOut: [], request: "" },
			{ engine, onUsage: noUsage, onProgress: (step) => steps.push(step) },
		);
		assert.deepEqual(steps, [{ part: 1, total: 2 }, { part: 2, total: 2 }, "joining"]);
	});

	it("splits one oversized file into page-range buckets and reconciles duplicates once (I6)", async () => {
		const candidates: Candidate[] = [];
		for (let index = 0; index < 500; index++) {
			candidates.push({
				kind: "fact",
				category: "definition",
				text: `fact ${index} ${"x".repeat(330)}`,
				source: `big.pdf p. ${(index % 40) + 1}`,
				evidence: "e",
			});
		}
		assert.ok(JSON.stringify(candidates).length > mergeMaxChars(fauxEngine([])), "one file is over the limit on its own");

		const engine = fauxEngine([
			submit(
				"submit_plan",
				{
					sections: [
						{ title: "Topic", points: [{ text: "Shared archetype", source: "big.pdf p. 1", items: [{ text: "shared fact" }] }] },
					],
					leftOut: [],
				},
				"bucket-one",
			),
			submit(
				"submit_plan",
				{
					sections: [
						{ title: "Topic", points: [{ text: "Shared archetype", source: "big.pdf p. 2", items: [{ text: "shared fact" }] }] },
					],
					leftOut: [],
				},
				"bucket-two",
			),
			// The reconcile call merges the duplicate across the two buckets.
			submit(
				"submit_plan",
				{
					sections: [
						{ title: "Topic", points: [{ text: "Shared archetype", source: "big.pdf p. 1", items: [{ text: "shared fact" }] }] },
					],
					leftOut: [],
				},
				"reconcile",
			),
		]);

		const out = await mergeCandidates(
			{ candidates, outline: "", existingPoints: [], existingLeftOut: [], request: "" },
			{ engine, onUsage: noUsage },
		);

		assert.deepEqual(out.sections, [
			{ title: "Topic", points: [{ text: "Shared archetype", source: "big.pdf p. 1", items: [{ text: "shared fact" }] }] },
		], "the duplicate archetype is one point after the single reconcile pass");
	});

	it("routes an empty bucket's unmentioned candidates to Left out (I8)", () => {
		const bucket: Candidate[] = [
			{
				kind: "fact",
				category: "definition",
				text: "Dropped fact",
				source: "a.pdf p. 1",
				evidence: "e",
			},
		];

		assert.deepEqual(unplacedByMerger(bucket, { sections: [], leftOut: [] }), [
			{ text: "Dropped fact", source: "a.pdf p. 1", reason: "not placed by the merger" },
		]);
		assert.deepEqual(
			unplacedByMerger(bucket, {
				sections: [],
				leftOut: [{ text: "some noise", source: "a.pdf p. 1", reason: "citation" }],
			}),
			[],
			"a Left out entry from the same source counts as mention",
		);
		assert.deepEqual(
			unplacedByMerger(bucket, {
				sections: [],
				leftOut: [{ text: "Dropped fact", source: "other.pdf", reason: "citation" }],
			}),
			[],
			"a left-out item naming the fact counts as mention",
		);
		assert.deepEqual(
			unplacedByMerger(bucket, {
				sections: [{ title: "T", points: [{ text: "placed", source: "a.pdf p. 1", items: [{ text: "placed fact" }] }] }],
				leftOut: [],
			}),
			[],
			"a bucket that produced sections is never reprocessed",
		);
	});

	it("ignores an empty-text Left out entry when deciding mentions (I8)", () => {
		const bucket: Candidate[] = [
			{
				kind: "fact",
				category: "definition",
				text: "Dropped fact",
				source: "a.pdf p. 1",
				evidence: "e",
			},
		];
		// `"Dropped fact".includes("")` is true — an empty Left out item must
		// not be read as naming every candidate and swallow the bucket.
		assert.deepEqual(
			unplacedByMerger(bucket, {
				sections: [],
				leftOut: [{ text: "   ", source: "other.pdf", reason: "citation" }],
			}),
			[{ text: "Dropped fact", source: "a.pdf p. 1", reason: "not placed by the merger" }],
			"a blank Left out item mentions nothing",
		);
	});

	it("mergeCandidates throws after maxTurns of invalid submissions", async () => {
		const emptyPlan = { sections: [], leftOut: [] };
		const steps = Array.from({ length: 4 }, (_, index) =>
			submit("submit_plan", emptyPlan, `invalid-${index}`),
		);

		await assert.rejects(
			mergeCandidates(
				{ candidates: CANDIDATES, outline: "", existingPoints: [], existingLeftOut: [], request: "" },
				{ engine: fauxEngine(steps), onUsage: noUsage },
			),
			/never submitted/,
		);
	});
});