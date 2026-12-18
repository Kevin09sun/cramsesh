/**
 * Test-material sweep, stage 3 (Task 5) — merge every extracted candidate
 * into one plan: ONE "Question types" section of points (each with its
 * checklist of items) plus a Left out list.
 *
 * The product owner's rule: one point for every kind of question that can be
 * asked on the test — across the whole material, never per topic — at most
 * 20 to 30 single-part questions, never more than 40 (planSizeProblems). The strong
 * merger model reads all candidates at once; when that input is past
 * mergeMaxChars it is first deduped by fact text, then merged in as few
 * buckets as fit (whole files packed together) and the bucket outputs are
 * reconciled into one plan.
 */

import type { Usage } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import {
	planProblems,
	planSizeProblems,
	type ExistingPointSize,
	type LeftOutItem,
	type PlanDraftSection,
} from "../../../core/test-prep.ts";
import type { PiEngine } from "../../models.ts";
import { runSubmitAgent } from "../submit-agent.ts";
import type { Candidate } from "./extract.ts";
import { SWEEP_MERGER_SYSTEM, SWEEP_RECONCILE_SYSTEM } from "./prompts.ts";

export interface MergeInput {
	candidates: Candidate[];
	/** The full outline/review-sheet transcript (several, each headed by its file name), or "" when none is given. */
	outline: string;
	/** What the learner asked for, in their own words, or "" when unknown. */
	request: string;
	/** The plan's existing points with their checklist items (re-sweep). */
	existingPoints: ExistingPointSize[];
	existingLeftOut: string[];
}

export interface MergeOutput {
	sections: PlanDraftSection[];
	leftOut: Array<Omit<LeftOutItem, "id">>;
}

export interface MergeOptions {
	engine?: PiEngine;
	signal?: AbortSignal;
	onUsage: (usage: Usage) => void;
	/** A large merge runs in parts: called before part `part` of `total`,
	 *  then with "joining" before the parts are reconciled. */
	onProgress?: (step: { part: number; total: number } | "joining") => void;
}

/** Serialized size past which the merger splits its work. Read a page at a
 *  time, a test folder's candidates usually fit in one call: one coherent
 *  plan, and no part-by-part calls plus a join. Candidates run near 2 chars
 *  per token (a 61-page folder's 416k chars plus its outline: a 194k-token
 *  call), so this is for a model with a window of 1M tokens. */
export const MERGE_MAX_CHARS = 480_000;

/** The split point for this merger: MERGE_MAX_CHARS, or one char per token
 *  of the model's context window when that is smaller (about half of it). */
export function mergeMaxChars(engine?: PiEngine): number {
	const window = engine?.model.contextWindow;
	return window ? Math.min(MERGE_MAX_CHARS, window) : MERGE_MAX_CHARS;
}

const planSchema = Type.Object({
	sections: Type.Array(
		Type.Object({
			title: Type.String({ description: "The section heading: always \"Question types\"." }),
			points: Type.Array(
				Type.Object({
					text: Type.String({
						description: "The kind of question this point asks, stated on its own.",
					}),
					source: Type.String({ description: "The representative pages the point came from." }),
					items: Type.Array(
						Type.Object({
							text: Type.String({
								description: "One single-part question's idea (a concept, definition, distinction or problem type). The whole plan holds 20 to 30 items, never more than 40.",
							}),
						}),
						{ minItems: 1, description: "The point's checklist; at least one item." },
					),
				}),
			),
		}),
		{ description: "The plan's one \"Question types\" section. May be empty on a re-sweep that adds nothing." },
	),
	leftOut: Type.Array(
		Type.Object({
			text: Type.String({ description: "The material judged to be noise." }),
			source: Type.String({ description: "Where it appears." }),
			reason: Type.String({ description: "A short reason it is not testable." }),
			suggestedSection: Type.Optional(
				Type.String({ description: "A section this could belong to if it were promoted." }),
			),
		}),
		{ description: "Noise, kept visible and promotable." },
	),
});

type SubmitValue = Static<typeof planSchema>;

function fillPlan(input: any): SubmitValue {
	return {
		sections: (input.sections as any[]).map((section) => ({
			title: String(section.title ?? "").trim(),
			points: (section.points as any[]).map((point) => ({
				text: String(point.text ?? "").trim(),
				source: String(point.source ?? "").trim(),
				items: ((point.items ?? []) as any[])
					.map((item) => ({ text: String(item.text ?? "").trim() }))
					.filter((item) => item.text !== ""),
			})),
		})),
		leftOut: (input.leftOut as any[]).map((item) => {
			const suggested = String(item.suggestedSection ?? "").trim();
			return {
				text: String(item.text ?? "").trim(),
				source: String(item.source ?? "").trim(),
				reason: String(item.reason ?? "").trim(),
				...(suggested === "" ? {} : { suggestedSection: suggested }),
			};
		}),
	};
}

function candidateLines(candidates: Candidate[]): string[] {
	if (candidates.length === 0) return ["(none)"];
	return candidates.map(
		(candidate, index) =>
			`${index + 1}. [${candidate.kind}] ${candidate.category}: ${candidate.text} ` +
			`— source: ${candidate.source} — evidence: ${candidate.evidence}`,
	);
}

function listLines(items: string[], empty: string): string[] {
	return items.length === 0 ? [`(none — ${empty})`] : items.map((item) => `- ${item}`);
}

function mergePrompt(input: MergeInput): string {
	return [
		"=== CANDIDATES ===",
		...candidateLines(input.candidates),
		"",
		"=== WHAT THE LEARNER ASKED FOR ===",
		input.request.trim() === "" ? "(not given)" : input.request.trim(),
		"",
		"=== TEST OUTLINE / REVIEW SHEET (full text) ===",
		input.outline.trim() === ""
			? "(none — derive the question types from the material itself)"
			: input.outline,
		"",
		"=== EXISTING POINTS (never re-propose these) ===",
		...listLines(
			input.existingPoints.map((point) => [point.text, ...point.items.map((item) => `  - ${item}`)].join("\n")),
			"this is the first sweep",
		),
		"",
		"=== EXISTING LEFT OUT (never re-propose these) ===",
		...listLines(input.existingLeftOut, "nothing has been left out yet"),
		"",
		`Mode: ${input.existingPoints.length > 0 ? "re-sweep" : "initial sweep"}.`,
	].join("\n");
}

/** Load-bearing "at least one section" rule is skipped where an
 *  addition-free plan is legitimate: re-sweeps, and each bucket
 *  of an overflow merge (a bucket may be entirely noise). A first sweep must
 *  come back as exactly one "Question types" section: the plan's points are
 *  question archetypes, never topics. Every submission must also keep the
 *  plan, existing points included, within the generated-plan size rule. */
function submissionProblem(
	sections: PlanDraftSection[],
	allowEmpty: boolean,
	existingPoints: ExistingPointSize[],
	part = false,
): string | null {
	if (allowEmpty && sections.length === 0) return null;
	if (existingPoints.length === 0 && sections.length > 1) {
		return "a first sweep must be ONE section titled \"Question types\", not one section per topic";
	}
	const problems = [...planProblems(sections), ...planSizeProblems(sections, { existing: existingPoints, skipTotal: part })];
	return problems.length > 0 ? problems.join("; ") : null;
}

async function mergeOnce(
	input: MergeInput,
	opts: MergeOptions,
	allowEmptySections = input.existingPoints.length > 0,
	part = false,
): Promise<MergeOutput> {
	const value = await runSubmitAgent<SubmitValue>({
		role: "sweepMerger",
		toolName: "submit_plan",
		toolDescription:
			"Submit the merged study plan: ONE \"Question types\" section of points, each a kind of question with " +
			"a checklist of the single-part questions to ask on it, one idea each, and a Left out list. One point per " +
			"question type across the whole material, 20 to 30 checklist items in the whole plan (never more than 40); " +
			"noise and off-outline material go to Left out with a reason.",
		parameters: planSchema,
		fill: fillPlan,
		systemPrompt: SWEEP_MERGER_SYSTEM,
		prompt: mergePrompt(input),
		engine: opts.engine,
		signal: opts.signal,
		onStep: (usage) => opts.onUsage(usage),
		neverSubmitted: "the merger never submitted a plan",
		validate: (submission) =>
			submissionProblem(submission.sections, allowEmptySections, input.existingPoints, part),
	});

	return { sections: value.sections, leftOut: value.leftOut };
}

/** Two candidates are the same fact when their lower-cased trimmed text is
 *  the same; skill points are never mechanically merged. */
function dedupeFacts(candidates: Candidate[]): Candidate[] {
	const seen = new Set<string>();
	const out: Candidate[] = [];
	for (const candidate of candidates) {
		if (candidate.kind === "fact") {
			const key = candidate.text.trim().toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
		}
		out.push(candidate);
	}
	return out;
}

/** "notes.pdf p. 3" / "deck.pptx slide 4" → the source file. */
function sourceFileOf(source: string): string {
	const match = /^(.*?)(?:\s+(?:p\.|slide)\s+\d+)$/.exec(source.trim());
	return match ? match[1]! : source.trim();
}

/** Concatenate per-group plans: sections with the same title are joined,
 *  first-seen title order wins, and Left out lists are concatenated. */
function combineOutputs(outputs: MergeOutput[]): MergeOutput {
	const byTitle = new Map<string, PlanDraftSection>();
	const order: string[] = [];
	const leftOut: Array<Omit<LeftOutItem, "id">> = [];
	for (const output of outputs) {
		for (const section of output.sections) {
			const key = section.title.trim();
			const existing = byTitle.get(key);
			if (existing) existing.points.push(...section.points);
			else {
				byTitle.set(key, { title: section.title, points: [...section.points] });
				order.push(key);
			}
		}
		leftOut.push(...output.leftOut);
	}
	return { sections: order.map((key) => byTitle.get(key)!), leftOut };
}

/** One bucket's serialized size, bounded by mergeMaxChars (I6). */
function serializedLength(value: unknown): number {
	return JSON.stringify(value).length;
}

/**
 * Split candidates into as few merge buckets as fit under `limit`:
 * a file's candidates are never split across buckets unless the file alone
 * is over the limit (then it is cut into consecutive buckets), and whole
 * files are packed together in first-appearance order. Every bucket is one
 * strong-model call, so a folder of many small files must not become one
 * call per file.
 */
export function bucketCandidates(candidates: Candidate[], limit = MERGE_MAX_CHARS): Candidate[][] {
	const groups = new Map<string, Candidate[]>();
	for (const candidate of candidates) {
		const file = sourceFileOf(candidate.source);
		const group = groups.get(file);
		if (group) group.push(candidate);
		else groups.set(file, [candidate]);
	}

	const buckets: Candidate[][] = [];
	let current: Candidate[] = [];
	let size = 2; // the surrounding brackets
	const close = () => {
		if (current.length > 0) buckets.push(current);
		current = [];
		size = 2;
	};
	for (const group of groups.values()) {
		const pieces = group.map((candidate) => serializedLength(candidate) + 1); // + comma
		const groupSize = pieces.reduce((sum, piece) => sum + piece, 0);
		// A file that fits in a bucket of its own is never split: start a
		// fresh bucket for it when the current one has no room.
		if (size + groupSize > limit && groupSize + 2 <= limit) close();
		group.forEach((candidate, index) => {
			const piece = pieces[index]!;
			if (current.length > 0 && size + piece > limit) close();
			current.push(candidate);
			size += piece;
		});
	}
	close();
	return buckets;
}

/** The candidates of a bucket the merger returned empty sections for and
 *  never mentioned in Left out — silently dropped otherwise (I8). "Mentions"
 *  means the same source (file and page) or the fact text appears in
 *  the item. Exported for its focused test. */
export function unplacedByMerger(bucket: Candidate[], output: MergeOutput): Array<Omit<LeftOutItem, "id">> {
	if (output.sections.length > 0) return [];
	const mentioned = (candidate: Candidate): boolean => {
		const text = candidate.text.trim().toLowerCase();
		return output.leftOut.some((item) => {
			const itemText = item.text.trim().toLowerCase();
			// An empty Left out entry mentions nothing: `text.includes("")` is
			// always true, so counting it would swallow every candidate and
			// silently drop the whole bucket (I8).
			if (!itemText) return false;
			if (item.source.trim() === candidate.source.trim()) return true;
			return itemText === text || itemText.includes(text) || text.includes(itemText);
		});
	};
	return bucket
		.filter((candidate) => !mentioned(candidate))
		.map((candidate) => ({
			text: candidate.text,
			source: candidate.source,
			reason: "not placed by the merger",
		}));
}

/** Route every candidate a bucket silently dropped into Left out. */
function withUnplaced(bucket: Candidate[], output: MergeOutput): MergeOutput {
	const dropped = unplacedByMerger(bucket, output);
	return dropped.length === 0 ? output : { sections: output.sections, leftOut: [...output.leftOut, ...dropped] };
}

function reconcilePrompt(outputs: MergeOutput[], request: string): string {
	const lines = ["=== WHAT THE LEARNER ASKED FOR ===", request.trim() === "" ? "(not given)" : request.trim(), "", "=== PARTIAL PLANS (reconcile into ONE plan) ==="];
	outputs.forEach((output, index) => {
		lines.push(`Plan ${index + 1}:`);
		if (output.sections.length === 0) lines.push("  (no sections)");
		for (const section of output.sections) {
			lines.push(`  ${section.title}`);
			for (const point of section.points) {
				lines.push(`    - ${point.text} — source: ${point.source}`);
				for (const item of point.items) lines.push(`        · ${item.text}`);
			}
		}
	});
	lines.push("", "=== LEFT OUT FROM THE PARTIAL PLANS ===");
	const leftOut = outputs.flatMap((output) => output.leftOut);
	if (leftOut.length === 0) lines.push("(none)");
	else {
		for (const item of leftOut) {
			lines.push(`- ${item.text} — source: ${item.source} — reason: ${item.reason}`);
		}
	}
	return lines.join("\n");
}

/** The one reconcile merge over every bucket output. When the union is
 *  itself past the limit it cannot be one model call: concatenate by title
 *  (the previous behaviour) instead. */
async function reconcileOutputs(
	outputs: MergeOutput[],
	input: MergeInput,
	opts: MergeOptions,
): Promise<MergeOutput> {
	const serialized = serializedLength({
		sections: outputs.flatMap((output) => output.sections),
		leftOut: outputs.flatMap((output) => output.leftOut),
	});
	if (serialized > mergeMaxChars(opts.engine)) return combineOutputs(outputs);

	const value = await runSubmitAgent<SubmitValue>({
		role: "sweepMerger",
		toolName: "submit_plan",
		toolDescription:
			"Submit the reconciled plan: merge duplicate question types and their checklist items across the " +
			"partial plans into one point (best source citation) inside ONE \"Question types\" section, and never " +
			"drop a point except into Left out with a reason. One point per question type across the whole " +
			"material, 20 to 30 checklist items in the whole plan (never more than 40), each one single-part question; noise " +
			"goes to Left out with a reason.",
		parameters: planSchema,
		fill: fillPlan,
		systemPrompt: SWEEP_RECONCILE_SYSTEM,
		prompt: reconcilePrompt(outputs, input.request),
		engine: opts.engine,
		signal: opts.signal,
		onStep: (usage) => opts.onUsage(usage),
		neverSubmitted: "the merger never submitted a reconciled plan",
		validate: (submission) =>
			submissionProblem(
				submission.sections,
				input.existingPoints.length > 0,
				input.existingPoints,
			),
	});
	return { sections: value.sections, leftOut: value.leftOut };
}

/**
 * Merge all candidates into one plan. Throws when the merger never submits a
 * clean plan within its turn budget.
 */
export async function mergeCandidates(input: MergeInput, opts: MergeOptions): Promise<MergeOutput> {
	const limit = mergeMaxChars(opts.engine);
	let candidates = input.candidates;
	if (serializedLength(candidates) > limit) candidates = dedupeFacts(candidates);

	if (serializedLength(candidates) <= limit) {
		// A single merge is one coherent judgment: an empty plan on a re-sweep
		// means "nothing new", not a bucket that dropped its material.
		return mergeOnce({ ...input, candidates }, opts);
	}

	const buckets = bucketCandidates(candidates, limit);
	const outputs: MergeOutput[] = [];
	for (const [index, bucket] of buckets.entries()) {
		opts.onProgress?.({ part: index + 1, total: buckets.length });
		// A bucket may be entirely noise, so empty sections are allowed there;
		// the combined plan is validated below.
		// One part sees only its own material: the 30-question total is
		// checked once the parts are joined.
		const output = await mergeOnce({ ...input, candidates: bucket }, opts, true, buckets.length > 1);
		outputs.push(withUnplaced(bucket, output));
	}

	if (outputs.length <= 1) {
		const combined = outputs[0] ?? { sections: [], leftOut: [] };
		const problem = submissionProblem(
			combined.sections,
			input.existingPoints.length > 0,
			input.existingPoints,
		);
		if (problem) throw new Error(`the merged plan is not usable: ${problem}`);
		return combined;
	}

	opts.onProgress?.("joining");
	const reconciled = await reconcileOutputs(outputs, input, opts);
	const problem = submissionProblem(
		reconciled.sections,
		input.existingPoints.length > 0,
		input.existingPoints,
	);
	if (problem) throw new Error(`the merged plan is not usable: ${problem}`);
	return reconciled;
}