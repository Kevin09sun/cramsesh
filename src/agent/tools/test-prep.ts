/**
 * THE TEST-PREP TOOLS (test prep, 2026-11-10): the test-prep agent's toolset
 * — `propose_plan` (author the section/point/checklist plan for learner
 * review), `test_progress` (readiness in items + the next queue with its open
 * items), `check_point` (pose one short-answer question covering one or more
 * checklist items; terminates the turn exactly like recall) and
 * `record_result` (apply one graded outcome per covered item), plus the
 * read-only learner-filesystem set (whose `read` returns a swept PDF's
 * already-extracted text).
 *
 * The gating law (Review Focus 1/5): nothing touches a test's plan or
 * progress until the learner has confirmed the plan and the point id exists
 * in it — refusals are retryable tool errors and never call a mutating store
 * method. `check_point` is defined HERE, not beside recall: it needs the
 * test context for the point/plan gate, and the teacher must never carry it.
 *
 * Mechanics-only descriptions (the doctrine ruling, 2026-10-04): what to
 * pass and what happens; the test-prep doctrine lives in the system prompt
 * (prompts/testprep/10-doctrine.md).
 */

import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Type } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { PATHS } from "../../../config.ts";
import { explainInputBase, explainInputProblems } from "../../core/question-core.ts";
import { nextQueue, openItems, planProblems, planSizeProblems, readiness, readinessPercent } from "../../core/test-prep.ts";
import type { ItemResult, PlanDraftSection, TestItem, TestPoint, TestRecord } from "../../core/test-prep.ts";
import type { SearchProvider } from "../../core/search.ts";
import type { EnabledTools } from "../../core/pending.ts";
import { invalidInputResult, questionResult } from "../tool-execute.ts";
import { healEncodedArguments, healToolRecord } from "./heal.ts";
import { resolveSourcePath } from "./fs-shared.ts";
import { readTool } from "./read.ts";
import { lsTool } from "./ls.ts";
import { findTool } from "./find.ts";
import { grepTool } from "./grep.ts";
import { dispatchJob, jobTools, type JobToolContext } from "./jobs.ts";
import { resolveSweepFolder } from "./sweep-folder.ts";
import { tutorWebTools } from "./web.ts";

/** The storage port this toolset closes over — the three test-record
 *  operations it needs, structurally satisfied by store/tests.ts. The agent
 *  layer never imports store adapters (the ports/factories rule), so the
 *  shape is declared here and the composition root injects the real store. */
export interface TestPrepStore {
	get(id: string): TestRecord | null;
	savePlan(id: string, draft: PlanDraftSection[], confirm: boolean): TestRecord;
	recordResult(id: string, pointId: string, results: ItemResult[], chatId: string): TestRecord;
	/** Record the materials folder a sweep reads (test material sweep). */
	setFolder(id: string, folder: string): TestRecord;
}

/** The record-reading context the gates need (the practice-tools idiom). */
export interface TestPrepToolContext {
	chatId: string;
	testId: string;
	tests: TestPrepStore;
	/** THE RARELY-NEEDED SET (the practice-tools idiom, 2026-11-10): the
	 *  research + pdf + sweep jobs, injected by the composition root. The
	 *  sweep job reads the materials folder and proposes the plan; pdf
	 *  remains for ad-hoc reads. Absent (tests, wiring bugs) = absent from
	 *  the registry. */
	jobs?: JobToolContext;
	/** Direct web tools (2026-11-12): the live search provider seam. Present
	 *  = web_search/web_fetch are registered (behind the settings `web`
	 *  switch); absent = not wired (tests / wiring bug), no web tools. With no
	 *  search key the composition root still passes it and the provider
	 *  resolves null per call, so both tools register — web_fetch works,
	 *  web_search reports search not set up. */
	search?: () => SearchProvider | null;
}

/** Plain-text result (these tools answer the model in prose, not JSON). */
function textResult(text: string): AgentToolResult<string> {
	return { content: [{ type: "text", text }], details: text };
}

/** Readiness from integer counts: the shared count-based rule (100% only
 *  when every point is solid, exact integer percentages never undercount). */
function pct(solid: number, total: number): string {
	return `${readinessPercent(solid, total)}%`;
}

function locatePoint(test: TestRecord, pointId: string) {
	for (const section of test.sections) {
		const point = section.points.find((candidate) => candidate.id === pointId);
		if (point) return { section, point };
	}
	return null;
}

/** The shared pre-write gate (Review Focus 1): the plan must be confirmed
 *  and the point must exist. Empty result = the call may proceed. */
function pointGateProblems(ctx: TestPrepToolContext, pointId: string): string[] {
	const test = ctx.tests.get(ctx.testId);
	if (!test) return [`test "${ctx.testId}" was not found`];
	if (!test.planConfirmed) {
		return [
			"the plan is not confirmed — propose it with propose_plan, then wait for the learner to confirm it before checking or recording points",
		];
	}
	if (!locatePoint(test, pointId)) {
		return [`pointId "${pointId}" is not in the confirmed plan — use an id from the plan the learner confirmed`];
	}
	return [];
}

// ─── propose_plan ───────────────────────────────────────────────────────────

const planPointItemInputObject = Type.Object({
	id: Type.Optional(
		Type.String({
			description:
				"Optional. Unchanged items keep their progress automatically by matching text (trimmed) — pass ids only when you know them.",
		}),
	),
	text: Type.String({
		description:
			"REQUIRED — one idea this point's question must check (a concept, definition, distinction, term or problem type), stated specifically. Never a single worked example or practice problem.",
	}),
});

const planPointInputObject = Type.Object({
	id: Type.Optional(
		Type.String({
			description:
				"Optional. Unchanged points keep their progress automatically by matching text (trimmed) — pass ids only when you know them.",
		}),
	),
	text: Type.String({
		description:
			"REQUIRED — the kind of question this point asks (e.g. 'Match camp episodes to what they show', 'Define two terms in the teacher's format'). The facts go in items.",
	}),
	source: Type.String({
		description: "REQUIRED — the file and page or slide this point came from, so the learner can audit coverage.",
	}),
	items: Type.Array(planPointItemInputObject, {
		minItems: 1,
		description:
			"REQUIRED — the checklist: the 1 to 4 ideas one question on this point must check, one per item. Unchanged items keep progress by matching text; pass ids only when you know them.",
	}),
});

const planSectionInputObject = Type.Object({
	id: Type.Optional(
		Type.String({
			description:
				"Optional. An unchanged section is matched by title (trimmed) without an id; pass ids only when you know them.",
		}),
	),
	title: Type.String({ description: "REQUIRED — the section heading: always \"Question types\"." }),
	points: Type.Array(planPointInputObject, {
		description: "REQUIRED — the points of this section (at least one).",
	}),
});

export const proposePlanInputObject = Type.Object({
	sections: Type.Array(planSectionInputObject, {
		description: "REQUIRED — the plan's single \"Question types\" section.",
	}),
});

export type ProposePlanInput = { sections: PlanDraftSection[] };

function proposePlanTool(ctx: TestPrepToolContext): AgentTool<typeof proposePlanInputObject> {
	return {
		name: "propose_plan",
		label: "propose_plan",
		description:
			"Propose (or revise) the test plan for learner review: ONE \"Question types\" section of at most " +
			"30 points, one per kind of question the test asks across the whole material, each with a checklist " +
			"of at most 4 ideas one question must check (a concept, definition, distinction or problem type), " +
			"every point carrying the file and page or slide it came from. Worked examples and practice problems " +
			"are never items: they are what the problem type is practised on. " +
			"Validates that every section has a title and at least one point, that every point has text, a " +
			"source and at least one checklist item, and the size limits. Saves the plan UNCONFIRMED and ends your move: say nothing " +
			"further that assumes scope, wait for the learner to review and confirm. Call it again whenever the " +
			"learner asks for changes — including after confirmation; a revision is unconfirmed again, so " +
			"check_point and record_result refuse until the learner confirms it.",
		parameters: proposePlanInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, proposePlanInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const problems = planProblems(input.sections);
			if (problems.length > 0) return invalidInputResult("propose_plan", problems);
			// A missing test is an input problem, not a crash: the store's
			// loadOrThrow would throw out of the tool.
			const record = ctx.tests.get(ctx.testId);
			if (!record) return invalidInputResult("propose_plan", ["test not found"]);
			// A plan starts as ONE section of question-type points. Revisions
			// of a plan stored before that shape may still carry its sections.
			if (record.sections.length === 0 && input.sections.length > 1) {
				return invalidInputResult("propose_plan", [
					"a new test plan is ONE section titled \"Question types\", not one section per topic",
				]);
			}
			// The generated-plan size rule; a plan built before the rule may keep
			// its size on revision but never grow.
			const sizeProblems = planSizeProblems(input.sections, {
				baseline: record.sections.flatMap((section) =>
					section.points.map((point) => ({ text: point.text, items: point.items.map((item) => item.text) })),
				),
			});
			if (sizeProblems.length > 0) return invalidInputResult("propose_plan", sizeProblems);
			const saved = ctx.tests.savePlan(ctx.testId, input.sections, false);
			const points = saved.sections.reduce((total, section) => total + section.points.length, 0);
			const items = saved.sections.reduce(
				(total, section) =>
					total + section.points.reduce((count, point) => count + point.items.length, 0),
				0,
			);
			return textResult(
				`Plan proposed with ${saved.sections.length} section(s), ${points} point(s) and ${items} item(s). ` +
					"The plan is UNCONFIRMED: end your turn now and wait for the learner to review it — check_point and " +
					"record_result refuse until the learner confirms. If the learner asks for changes, call propose_plan " +
					"again with the revised sections; the revision is unconfirmed again.",
			);
		},
	};
}

// ─── test_progress ──────────────────────────────────────────────────────────

const testProgressInputObject = Type.Object({
	full: Type.Optional(
		Type.Boolean({
			description:
				"Optional. Pass true when the learner asks to change the plan: besides readiness and the queue, list every " +
				"section and point with its id, text and source. A propose_plan revision replaces the whole plan, so read " +
				"the current one first and keep every item you are not changing.",
		}),
	),
});

function testProgressTool(ctx: TestPrepToolContext): AgentTool<typeof testProgressInputObject> {
	return {
		name: "test_progress",
		label: "test_progress",
		description:
			"Report where this test stands: overall readiness in checklist items and one line per section, then the " +
			"question queue in work order (`pointId · reason · section › point text`, capped at 30 points, each " +
			"followed by its open items with their ids). Read-only. Call it at the start of every sitting, then work " +
			"the queue in order. Pass `full: true` before revising the plan: it also lists every section, point and " +
			"item with its id, text and source, so a revision can keep what the learner is not changing.",
		parameters: testProgressInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, testProgressInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const test = ctx.tests.get(ctx.testId);
			if (!test) return invalidInputResult("test_progress", [`test "${ctx.testId}" was not found`]);

			const ready = readiness(test);
			const totals = ready.sections.reduce(
				(acc, section) => ({ solid: acc.solid + section.solid, total: acc.total + section.total }),
				{ solid: 0, total: 0 },
			);
			const lines = [
				`Ready: ${pct(totals.solid, totals.total)} (${totals.solid}/${totals.total} items solid)`,
				...ready.sections.map(
					(section) => `${section.title}: ${pct(section.solid, section.total)} (${section.solid}/${section.total})`,
				),
			];

			if (input.full) {
				lines.push("", "Plan:");
				for (const section of test.sections) {
					lines.push(`${section.id} · ${section.title}`);
					for (const point of section.points) {
						lines.push(`  ${point.id} · ${point.text} · ${point.source}`);
						for (const item of point.items) {
							lines.push(`    ${item.id} · ${item.status} · ${item.text}`);
						}
					}
				}
			}

			const byPoint = new Map<string, { sectionTitle: string; text: string; point: TestPoint }>();
			for (const section of test.sections) {
				for (const point of section.points) {
					byPoint.set(point.id, { sectionTitle: section.title, text: point.text, point });
				}
			}
			const queueLines: string[] = [];
			for (const entry of nextQueue(test, ctx.chatId).slice(0, 30)) {
				const info = byPoint.get(entry.pointId);
				queueLines.push(
					`${entry.pointId} · ${entry.reason} · ${info?.sectionTitle ?? "?"} › ${info?.text ?? ""}`,
				);
				if (!info) continue;
				for (const item of openItems(info.point, ctx.chatId)) {
					queueLines.push(`    ${item.id} · ${item.status} · ${item.text}`);
				}
			}
			lines.push("", ...(queueLines.length > 0 ? ["Queue:", ...queueLines] : ["Queue: nothing left"]));
			return textResult(lines.join("\n"));
		},
	};
}

// ─── check_point ────────────────────────────────────────────────────────────

export const checkPointInputObject = Type.Object({
	pointId: Type.String({
		description:
			"REQUIRED — the plan point this question checks, exactly as it appears in test_progress. " +
			"Validated against the confirmed plan; an unknown id is rejected.",
	}),
	itemIds: Type.Array(Type.String(), {
		minItems: 1,
		description:
			"REQUIRED — the checklist items this question covers, ids from test_progress. Cover as many of the point's open items as one question can fairly ask (a matching set or a short list), never items that are already solid.",
	}),
	...explainInputBase.properties,
	// OVERRIDE the inherited explain description: its "shown to him on
	// submit" sentence is false for test prep — the learner sees only the
	// ✓ verdict or the agent's explanation.
	correctAnswer: Type.String({
		description:
			"REQUIRED. The full correct answer in your own words, reasoning included — COMMITTED before the learner " +
			"ever sees the question. The commitment is immutable: when his answer returns, grade it strictly against this " +
			"text — never revise the commitment after seeing his words, and never mark a wrong answer right to be kind. " +
			"The committed answer is NEVER shown to the learner: he sees only a ✓ verdict when right, or your " +
			"explanation when wrong.",
	}),
	// OVERRIDE the inherited explain description: `details` is the VISIBLE
	// channel — after a miss this sitting it carries the explanation.
	details: Type.Optional(
		Type.String({
			description:
				"Optional extra context shown under the question. REQUIRED after a miss this sitting (any asked item's last " +
				"answer in this chat was wrong or dontKnow): the short explanation, including the right answer — one or " +
				"two sentences. The learner sees it with the fresh question; it is rejected when blank.",
		}),
	),
});

function checkPointTool(ctx: TestPrepToolContext): AgentTool<typeof checkPointInputObject> {
	return {
		name: "check_point",
		label: "check_point",
		description:
			"Ask the learner to EXPLAIN one point from the test plan in his own words — a graded check with NO options: " +
			"he types a free-text answer. `itemIds` names the point's open checklist items this one question covers: " +
			"every id must belong to the point, be listed once, and still be open (never an item that is already solid " +
			"or was fixed this sitting). Cover as many of the point's open items as the question can fairly ask. " +
			"THE COMMITMENT RULE: correctAnswer is the FULL correct answer in your own " +
			"words, reasoning included, COMMITTED before he ever sees the question. When his answer returns, grade it " +
			"strictly against the commitment — never revise it after seeing his words. THE COMMITTED ANSWER IS NEVER " +
			"SHOWN TO THE LEARNER: he sees only a ✓ verdict when right, or your explanation when wrong. AFTER A MISS " +
			"(any asked item's last answer in this sitting was wrong or \"I don't know\") the fresh check_point MUST carry " +
			"the short explanation, including the right answer, in `details` — the learner sees it with the question; " +
			"the call is rejected without it. pointId must name a point in the confirmed plan (validated at call " +
			"time). ONE question per turn: call a single check_point, then end your turn — his answer determines the " +
			"next.",
		parameters: checkPointInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, checkPointInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const problems = pointGateProblems(ctx, input.pointId);
			if (problems.length > 0) return invalidInputResult("check_point", problems);
			const authoring = explainInputProblems(input);
			if (authoring.length > 0) return invalidInputResult("check_point", authoring);
			// THE POST-MISS EXPLANATION (live-testing fix, 2026-11-11): the
			// learner never sees reasoning, so after a miss in THIS sitting the
			// fresh question must carry the explanation on its visible `details`
			// field. Earlier-sitting misses do not gate (a new sitting starts
			// with a clean explanation).
			const test = ctx.tests.get(ctx.testId);
			const located = test ? locatePoint(test, input.pointId) : null;
			// item ids must belong to the point, be unique, and still be open:
			// a solid item is never re-asked, and an item fixed in this sitting
			// is re-checked in a later one.
			const itemsById = new Map<string, TestItem>(
				(located?.point.items ?? []).map((entry) => [entry.id, entry]),
			);
			const requested = new Set<string>();
			for (const itemId of input.itemIds) {
				if (requested.has(itemId)) {
					return invalidInputResult("check_point", [`item ${itemId} is listed twice`]);
				}
				requested.add(itemId);
				const item = itemsById.get(itemId);
				if (!item) {
					return invalidInputResult("check_point", [
						`item ${itemId} is not in point ${input.pointId} — use ids from test_progress`,
					]);
				}
				if (item.status === "solid") {
					return invalidInputResult("check_point", [
						`item ${itemId} is already solid — never re-ask a solid item`,
					]);
				}
				if (item.status === "fixed-recheck" && item.fixedIn === ctx.chatId) {
					return invalidInputResult("check_point", [
						`item ${itemId} was fixed this sitting — it is re-checked in a later sitting`,
					]);
				}
			}
			// THE POST-MISS EXPLANATION (live-testing fix, 2026-11-11): the
			// learner never sees reasoning, so after a miss in THIS sitting the
			// fresh question must carry the explanation on its visible `details`
			// field. Earlier-sitting misses do not gate (a new sitting starts
			// with a clean explanation).
			const missedThisSitting = input.itemIds.some((itemId) => {
				const last = itemsById.get(itemId)?.history.at(-1);
				return (
					last !== undefined &&
					last.chatId === ctx.chatId &&
					(last.result === "wrong" || last.result === "dontKnow")
				);
			});
			if (missedThisSitting && (input.details ?? "").trim().length === 0) {
				return invalidInputResult("check_point", [
					"after a miss, put the short explanation (including the right answer) in `details` — the learner sees it with the fresh question",
				]);
			}
			return questionResult();
		},
	};
}

// ─── record_result ──────────────────────────────────────────────────────────

const itemResultInputObject = Type.Object({
	itemId: Type.String({ description: "REQUIRED — one checklist item the question covered, an id from test_progress." }),
	result: Type.Union([Type.Literal("correct"), Type.Literal("wrong"), Type.Literal("dontKnow")], {
		description:
			"REQUIRED — that item's graded outcome as a bare word: correct, wrong, or dontKnow. A hint-assisted or " +
			"self-assessed answer is never correct.",
	}),
});

export const recordResultInputObject = Type.Object({
	pointId: Type.String({
		description: "REQUIRED — the plan point this outcome belongs to; validated against the confirmed plan.",
	}),
	results: Type.Array(itemResultInputObject, {
		minItems: 1,
		description:
			"REQUIRED — one graded outcome per item the question covered. Grade each item on its own: an item is correct only if the answer got that item fully right.",
	}),
});

function recordResultTool(ctx: TestPrepToolContext): AgentTool<typeof recordResultInputObject> {
	return {
		name: "record_result",
		label: "record_result",
		description:
			"Record the learner's graded outcomes for the checklist items one question covered. Pass one result per " +
			"item: grade each item on its own, since an item is correct only if the answer got that item fully right. " +
			"Returns each item's new status, the point's status and overall readiness in items. Refused before the " +
			"plan is confirmed, for a point id not in the plan, and for an item id that is not in that point. Call it " +
			"once per check, immediately after grading the learner's answer.",
		parameters: recordResultInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, recordResultInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const problems = pointGateProblems(ctx, input.pointId);
			if (problems.length > 0) return invalidInputResult("record_result", problems);
			// Validate ids before writing: a foreign or duplicated item id must
			// never reach the store's state machine.
			const test = ctx.tests.get(ctx.testId);
			const located = test ? locatePoint(test, input.pointId) : null;
			const known = new Set((located?.point.items ?? []).map((item) => item.id));
			const seen = new Set<string>();
			for (const entry of input.results) {
				if (seen.has(entry.itemId)) {
					return invalidInputResult("record_result", [`item ${entry.itemId} is listed twice`]);
				}
				seen.add(entry.itemId);
				if (!known.has(entry.itemId)) {
					return invalidInputResult("record_result", [
						`item ${entry.itemId} is not in point ${input.pointId} — use ids from test_progress`,
					]);
				}
			}
			const updated = ctx.tests.recordResult(ctx.testId, input.pointId, input.results, ctx.chatId);
			const after = locatePoint(updated, input.pointId);
			const ready = readiness(updated);
			const totals = ready.sections.reduce(
				(acc, section) => ({ solid: acc.solid + section.solid, total: acc.total + section.total }),
				{ solid: 0, total: 0 },
			);
			const itemLines = input.results.map((entry) => {
				const item = after?.point.items.find((candidate) => candidate.id === entry.itemId);
				return `Item ${entry.itemId} is now ${item?.status ?? "unknown"}.`;
			});
			return textResult(
				[...itemLines, `Point ${input.pointId} is now ${after?.point.status ?? "unknown"}.`,
					`Overall readiness: ${pct(totals.solid, totals.total)} (${totals.solid}/${totals.total} items solid).`,
				].join("\n"),
			);
		},
	};
}

// ─── sweep_materials (test material sweep) ──────────────────────────────────

export const sweepMaterialsInputObject = Type.Object({
	folder: Type.String({
		// minLength is load-bearing: resolveSourcePath("") means the HOME
		// directory, so an empty string must never reach the resolver.
		minLength: 1,
		description:
			"REQUIRED — the materials folder the learner attached, exactly as they gave it (absolute or home-relative).",
	}),
});

const SWEEP_MATERIALS_TEXT =
	"Reading every file in the folder now. End your turn; the plan arrives when the sweep finishes.";

function sweepMaterialsTool(
	ctx: TestPrepToolContext,
	jobs: JobToolContext,
): AgentTool<typeof sweepMaterialsInputObject> {
	return {
		name: "sweep_materials",
		label: "sweep_materials",
		description:
			"Read every file in a materials folder the learner attached and build this test's plan from it. The sweep " +
			"runs in the background; the plan arrives as a new message and is saved UNCONFIRMED for the learner to " +
			"review. Pass the folder exactly as the learner gave it. Refused when this test already has a plan — " +
			"materials added later are read with the Re-sweep folder button on the test page.",
		parameters: sweepMaterialsInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, sweepMaterialsInputObject) as never,
		executionMode: "sequential",
		execute: async (toolCallId, input) => {
			const test = ctx.tests.get(ctx.testId);
			if (!test) return invalidInputResult("sweep_materials", [`test "${ctx.testId}" was not found`]);
			// Review Focus 1: a test with a plan (or a sweep already reading)
			// never starts a second first-sweep over it. The two refusals are
			// distinct so the model tells the learner the right next step.
			if (test.sections.length > 0) {
				return invalidInputResult("sweep_materials", [
					"this test already has a plan — materials added later are read with the Re-sweep folder button on the test page",
				]);
			}
			if (test.sweep?.status === "running") {
				return invalidInputResult("sweep_materials", [
					"a sweep is already running for this test — wait for it to finish",
				]);
			}

			// The shared validation: empty (would resolve to home), home/root,
			// and not-a-readable-directory all refuse with the same messages
			// the picker route (sweep-folder.ts) uses.
			const resolved = await resolveSweepFolder(input.folder);
			if (!resolved.ok) return invalidInputResult("sweep_materials", [resolved.error]);
			const folder = resolved.folder;

			ctx.tests.setFolder(ctx.testId, folder);
			dispatchJob(jobs, "sweep", toolCallId, SWEEP_MATERIALS_TEXT, { testId: ctx.testId, folder });
			return textResult(SWEEP_MATERIALS_TEXT);
		},
	};
}

// ─── read (with the sweep's extracted text) ─────────────────────────────────

/** Files the read tool already returns as plain text: a cached sweep
 *  transcript adds nothing for these. */
const PLAIN_TEXT_EXTENSIONS = new Set([".md", ".txt", ".csv", ".json", ".html", ".htm"]);

/** Drop the cache's leading `<!-- sweep-cache: … -->` metadata line. */
function stripSweepCacheHeader(text: string): string {
	if (!text.startsWith("<!-- sweep-cache:")) return text;
	const newline = text.indexOf("\n");
	return newline === -1 ? "" : text.slice(newline + 1);
}

/**
 * The read tool for a test-prep session: a file from this test's materials
 * folder that the sweep already transcribed (a PDF, slide deck or document)
 * returns the cached transcript's text instead of raw bytes. Everything else
 * — including a text file, a file outside the folder, or an absent cache
 * entry — delegates to the shared read tool unchanged.
 */
function testPrepReadTool(ctx: TestPrepToolContext): AgentTool<any> {
	return {
		...readTool,
		description: `${readTool.description} Files from this test's materials folder (PDF, slides, documents) return the text the sweep already extracted.`,
		execute: async (toolCallId, input, signal, onUpdate) => {
			const raw = (input as { path?: unknown } | null)?.path;
			if (typeof raw === "string") {
				const test = ctx.tests.get(ctx.testId);
				if (test?.folder && test.sweep) {
					try {
						const absolute = resolveSourcePath(raw);
						const root = path.resolve(test.folder);
						const rel = path.relative(root, absolute).split(path.sep).join("/");
						const ext = path.extname(absolute).toLowerCase();
						if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) && !PLAIN_TEXT_EXTENSIONS.has(ext)) {
							const hash = test.sweep.fileHashes[rel];
							if (hash !== undefined) {
								const cached = path.join(PATHS.tests, ctx.testId, "sweep", `${hash}.md`);
								try {
									const text = stripSweepCacheHeader(await fsp.readFile(cached, "utf8"));
									return { content: [{ type: "text", text }], details: text };
								} catch {
									// No usable cache entry: read the real file.
								}
							}
						}
					} catch {
						// Resolution denies/fails: the shared read tool reports it.
					}
				}
			}
			return readTool.execute(toolCallId, input as never, signal, onUpdate);
		},
	};
}

// ─── the registry ───────────────────────────────────────────────────────────

/** The test-prep toolset (the test-prep agent's whole registry). */
export function testPrepTools(ctx: TestPrepToolContext, enabled?: EnabledTools): Record<string, AgentTool<any>> {
	// THE RARELY-NEEDED SET (the practice-tools idiom): the research + pdf
	// jobs (demo/visual stay teach-only), absent when no jobs context was
	// injected. The sweep job (below) reads the materials folder to build the
	// initial plan; pdf remains for ad-hoc reads.
	const jobs = ctx.jobs ? jobTools(ctx.jobs) : null;
	// healToolRecord — the standard argument heal over the WHOLE registry
	// (the practice/teacher/prober convention). The per-tool prepareArguments
	// above is the composed inner pass; the double heal is idempotent.
	return healToolRecord({
		propose_plan: proposePlanTool(ctx),
		test_progress: testProgressTool(ctx),
		check_point: checkPointTool(ctx),
		record_result: recordResultTool(ctx),
		read: testPrepReadTool(ctx),
		ls: lsTool,
		find: findTool,
		grep: grepTool,
		...(jobs?.research ? { research: jobs.research } : {}),
		// The browsing agent (browser agent stage 3): every tutor.
		...(jobs?.browse ? { browse: jobs.browse } : {}),
		...(jobs ? { pdf: jobs.pdf! } : {}),
		// The material sweep (test prep, 2026-11-20) runs as a background job:
		// present only when the jobs context is wired, like pdf.
		...(ctx.jobs ? { sweep_materials: sweepMaterialsTool(ctx, ctx.jobs) } : {}),
		// Direct web tools (2026-11-12): the settings `web` switch is the
		// only toggle this registry reads. Absent seam (not wired) = no web
		// tools; with no search key both still register — the provider
		// resolves null per call (web_fetch works, web_search says unset).
		...tutorWebTools(ctx.search, enabled),
	});
}