/**
 * THE TEST-PREP TOOLS (test prep, 2026-11-10): the test-prep agent's toolset
 * — `propose_plan` (author the section/point/checklist plan for learner
 * review), `test_progress` (readiness in items + the next queue with its open
 * items), `check_point` (pose one single-part short-answer question on one
 * checklist item; terminates the turn exactly like recall) and
 * `record_result` (apply that item's graded outcome), plus the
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
import { explainInputProblems } from "../../core/question-core.ts";
import {
	nextQueue,
	openItems,
	planProblems,
	planSizeProblems,
	questionPartsProblems,
	readiness,
	readinessPercent,
} from "../../core/test-prep.ts";
import type { ItemResult, PlanDraftSection, RecordedVerdict, TestPoint, TestRecord } from "../../core/test-prep.ts";
import type { SearchProvider } from "../../core/search.ts";
import type { EnabledTools } from "../../core/pending.ts";
import { checkPointInputObject, checkPointQuestions, upcomingQuestionOf, type CheckPointFold } from "../../core/check-point.ts";
import type { LhMessage } from "../../core/native-messages.ts";
import { parseExplainInput } from "../../core/tool-parts.ts";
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
	/** The chat's saved messages: which question is waiting, and whether the
	 *  last answer is recorded, are read from them. */
	record: () => readonly LhMessage[];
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
			"REQUIRED — the checklist: one item per question to ask on this point, each the ONE idea that single-part question checks. Unchanged items keep progress by matching text; pass ids only when you know them.",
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
			"Propose (or revise) the test plan for learner review: ONE \"Question types\" section with one point " +
			"per kind of question the test asks across the whole material, every point carrying the file and page " +
			"or slide it came from. Each checklist item is ONE single-part question the learner will answer, " +
			"checking one idea (a concept, definition, distinction or problem type). The whole plan aims for 20 to " +
			"30 items, goes past 30 only when the material truly needs it, and never past 40. Worked examples and " +
			"practice problems are never items: they are what the problem type is practised on. " +
			"Validates that every section has a title and at least one point, that every point has text, a " +
			"source and at least one checklist item, and the size limit. Saves the plan UNCONFIRMED and ends your move: say nothing " +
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

interface CheckPointQuestion {
	pointId: string;
	itemId: string;
	question: string;
	correctAnswer: string;
	details?: string;
}

/** The waiting question as the learner sees it; its ids ride beside the text. */
function parseWritten(input: unknown): CheckPointQuestion | undefined {
	const question = parseExplainInput(input);
	const { pointId, itemId } = (input ?? {}) as Partial<CheckPointQuestion>;
	if (!question || typeof pointId !== "string" || typeof itemId !== "string") return undefined;
	return { ...question, pointId, itemId };
}

/** Why this question cannot be shown to the learner; empty when it can. */
function questionProblems(ctx: TestPrepToolContext, input: CheckPointQuestion): string[] {
	const problems = pointGateProblems(ctx, input.pointId);
	if (problems.length > 0) return problems;
	const authoring = [...explainInputProblems(input), ...questionPartsProblems(input.question)];
	if (authoring.length > 0) return authoring;
	const test = ctx.tests.get(ctx.testId);
	const located = test ? locatePoint(test, input.pointId) : null;
	// The item must belong to the point and still be open: a solid item is
	// never re-asked, and an item fixed in this sitting is re-checked in a
	// later one.
	const item = located?.point.items.find((entry) => entry.id === input.itemId);
	if (!item) return [`item ${input.itemId} is not in point ${input.pointId} — use ids from test_progress`];
	if (item.status === "solid") return [`item ${input.itemId} is already solid — never re-ask a solid item`];
	if (item.status === "fixed-recheck" && item.fixedIn === ctx.chatId) {
		return [`item ${input.itemId} was fixed this sitting — it is re-checked in a later sitting`];
	}
	return [];
}

/** The learner's last answer must be on record before the sitting moves on:
 *  posing ends the turn, so a result left for later would be lost. */
function unrecordedAnswer(ctx: TestPrepToolContext, answered: CheckPointFold["answered"]): string[] {
	if (!answered || answered.dismissed) return [];
	const { pointId, itemId } = (answered.input ?? {}) as Partial<CheckPointQuestion>;
	const test = ctx.tests.get(ctx.testId);
	const located = test && pointId !== undefined ? locatePoint(test, pointId) : null;
	const item = located?.point.items.find((entry) => entry.id === itemId);
	// Gone from the plan since: nothing left to record it on.
	if (!item) return [];
	const recorded = item.history.some(
		(attempt) => attempt.chatId === ctx.chatId && Date.parse(attempt.at) >= answered.at,
	);
	return recorded
		? []
		: [`the learner's answer on item ${item.id} is not recorded — call record_result for it first, then check_point again`];
}

function checkPointTool(ctx: TestPrepToolContext): AgentTool<typeof checkPointInputObject> {
	return {
		name: "check_point",
		label: "check_point",
		description:
			"Show the learner one question from the test plan and write the question after it. He types a free-text " +
			"answer in his own words; there are no options to click. `ask` is the question shown now and `next` is the " +
			"one after it, which he sees the moment he answers. Once a question is waiting, leave `ask` out: the call " +
			"shows the waiting question and you only write the new `next`. Each question names the ONE open checklist " +
			"item it checks (`itemId`, never an item that is already solid or was fixed this sitting) and asks one " +
			"thing in one part; (a)/(b) parts, Part 1/Part 2 or a numbered list of cases are rejected. " +
			"THE COMMITMENT RULE: correctAnswer is the FULL correct answer in your own " +
			"words, reasoning included, COMMITTED before he ever sees the question. When his answer returns, grade it " +
			"strictly against the commitment — never revise it after seeing his words. THE COMMITTED ANSWER IS NEVER " +
			"SHOWN TO THE LEARNER: he sees only a ✓ verdict when right, or your explanation when wrong. " +
			"ONE call per turn, after his last answer is recorded: call check_point, then end your turn.",
		parameters: checkPointInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, checkPointInputObject) as never,
		executionMode: "sequential",
		execute: async (toolCallId, input) => {
			if ("question" in input) {
				return invalidInputResult("check_point", ["put the question inside `ask` or `next`, not at the top level"]);
			}
			const record = ctx.record();
			const { waiting, answered } = checkPointQuestions(record, toolCallId);
			const unrecorded = unrecordedAnswer(ctx, answered);
			if (unrecorded.length > 0) return invalidInputResult("check_point", unrecorded);

			const written = waiting ? (parseWritten(waiting.input)) : undefined;
			const shown = input.ask ?? written;
			if (!shown) {
				return invalidInputResult("check_point", ["no question is waiting — put the question to show now in `ask`"]);
			}
			// He may already be typing an answer to it.
			if (input.ask && written && upcomingQuestionOf(record, toolCallId) && questionProblems(ctx, written).length === 0) {
				return invalidInputResult("check_point", ["the learner already sees the waiting question — leave `ask` out and write only `next`"]);
			}
			const problems = questionProblems(ctx, shown);
			if (problems.length > 0) {
				return invalidInputResult(
					"check_point",
					input.ask ? problems : [`the waiting question can no longer be asked (${problems.join("; ")}) — put a fresh one in \`ask\``],
				);
			}
			if (input.next) {
				const nextProblems = input.next.itemId === shown.itemId
					? [`item ${shown.itemId} is the one being asked now — pick another open item, or leave \`next\` out when none is left`]
					: questionProblems(ctx, input.next);
				if (nextProblems.length > 0) {
					return invalidInputResult("check_point", nextProblems.map((problem) => `next: ${problem}`));
				}
			}
			return questionResult();
		},
	};
}

// ─── record_result ──────────────────────────────────────────────────────────

export const recordResultInputObject = Type.Object({
	pointId: Type.String({
		description: "REQUIRED — the plan point this outcome belongs to; validated against the confirmed plan.",
	}),
	itemId: Type.String({
		description: "REQUIRED — the checklist item the question checked, the itemId of its check_point.",
	}),
	result: Type.Union([Type.Literal("correct"), Type.Literal("wrong"), Type.Literal("dontKnow")], {
		description:
			"REQUIRED — the graded outcome as a bare word: correct, wrong, or dontKnow. A hint-assisted or " +
			"self-assessed answer is never correct.",
	}),
	explanation: Type.Optional(
		Type.String({
			description:
				"REQUIRED when the result is wrong or dontKnow: what was missed, including the right answer, in one or two " +
				"sentences written to the learner. This is what they read. Leave it out when the result is correct: they see a ✓.",
		}),
	),
});

function recordResultTool(ctx: TestPrepToolContext): AgentTool<typeof recordResultInputObject> {
	return {
		name: "record_result",
		label: "record_result",
		description:
			"Record the learner's graded outcome for the checklist item one question checked: correct only if the " +
			"answer got it fully right. Returns the item's new status, the point's status and overall readiness. " +
			"Refused before the plan is confirmed, for a point id not in the plan, and for an item id that is not in " +
			"that point. Call it once per answer, right after grading and before check_point. The " +
			"learner reads the verdict from this call: a ✓, or your `explanation`.",
		parameters: recordResultInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, recordResultInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const problems = pointGateProblems(ctx, input.pointId);
			if (problems.length > 0) return invalidInputResult("record_result", problems);
			// Validate the id before writing: a foreign item id must never
			// reach the store's state machine.
			const test = ctx.tests.get(ctx.testId);
			const located = test ? locatePoint(test, input.pointId) : null;
			if (!(located?.point.items ?? []).some((item) => item.id === input.itemId)) {
				return invalidInputResult("record_result", [
					`item ${input.itemId} is not in point ${input.pointId} — use ids from test_progress`,
				]);
			}
			const explanation = input.explanation?.trim() ?? "";
			if (input.result !== "correct" && explanation === "") {
				return invalidInputResult("record_result", [
					"after a miss, `explanation` is required: what was missed, including the right answer — the learner reads it",
				]);
			}
			const results: ItemResult[] = [{ itemId: input.itemId, result: input.result }];
			const updated = ctx.tests.recordResult(ctx.testId, input.pointId, results, ctx.chatId);
			const after = locatePoint(updated, input.pointId);
			const ready = readiness(updated);
			const totals = ready.sections.reduce(
				(acc, section) => ({ solid: acc.solid + section.solid, total: acc.total + section.total }),
				{ solid: 0, total: 0 },
			);
			const item = after?.point.items.find((candidate) => candidate.id === input.itemId);
			const text = [
					`Item ${input.itemId} is now ${item?.status ?? "unknown"}.`,
					`Point ${input.pointId} is now ${after?.point.status ?? "unknown"}.`,
					`Overall readiness: ${pct(totals.solid, totals.total)} (${totals.solid}/${totals.total} items solid).`,
				].join("\n");
			const verdict: RecordedVerdict = {
				text,
				result: input.result,
				...(input.result === "correct" ? {} : { explanation }),
			};
			return { content: [{ type: "text", text }], details: verdict };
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