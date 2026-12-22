/**
 * TEST-PREP TOOLS (test prep, 2026-11-10): the test-prep agent's registry —
 * propose_plan, test_progress, check_point and record_result plus the
 * read-only learner-filesystem set.
 *
 * The gates are the Review Focus 1/5 contract: nothing mutates a test record
 * until the plan is confirmed and the point id is known, and the refusals are
 * retryable tool errors (invalidInputResult) that leave the fake untouched.
 * check_point poses a pending question exactly like recall (questionResult:
 * terminate) and never reveals its committed answer to the learner.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";

import { resolveSourcePath } from "../src/agent/tools/fs-shared.ts";
import { resolvePolicy } from "../src/agent/tools/file-access.ts";
import { PATHS } from "../config.ts";
import { rollUpPoint } from "../src/core/test-prep.ts";
import type { AnswerResult, ItemResult, PlanDraftSection, PointStatus, TestRecord } from "../src/core/test-prep.ts";
import { QUESTION_TOOLS, toolQuestionKind } from "../src/core/pending.ts";
import { createTestPrepAgent } from "../src/agent/teacher-agent.ts";
import {
	proposePlanInputObject,
	testPrepTools,
	type TestPrepToolContext,
} from "../src/agent/tools/test-prep.ts";
import { checkPointQuestionObject } from "../src/core/question-ahead.ts";
import { newAnswerResult, type LhMessage } from "../src/core/native-messages.ts";

// ── fixtures ─────────────────────────────────────────────────────────────────

const RECORD: TestRecord = {
	id: "test_1",
	title: "Bio midterm",
	createdAt: "2026-11-10T00:00:00.000Z",
	updatedAt: "2026-11-10T00:00:00.000Z",
	planConfirmed: true,
	sections: [
		{
			id: "sec_cells",
			title: "Cells",
			points: [
				{
					id: "p_recheck",
					text: "Membrane transport",
					source: "slides 4",
					items: [
						{
							id: "r-1",
							text: "Diffusion",
							status: "fixed-recheck",
							fixedIn: "chat_old",
							history: [],
						},
					],
					status: "fixed-recheck",
					history: [],
				},
				{
					id: "p_unchecked",
					text: "Mitosis stages",
					source: "outline 2",
					items: [{ id: "u-1", text: "Prophase to telophase", status: "unchecked", history: [] }],
					status: "unchecked",
					history: [],
				},
				{
					id: "p_solid",
					text: "ATP",
					source: "outline 1",
					items: [{ id: "s-1", text: "ATP", status: "solid", history: [] }],
					status: "solid",
					history: [],
				},
			],
		},
		{
			id: "sec_genetics",
			title: "Genetics",
			points: [
				{
					id: "p_gap",
					text: "Punnett squares",
					source: "slides 9",
					items: [{ id: "g-1", text: "Punnett squares", status: "gap", history: [] }],
					status: "gap",
					history: [],
				},
			],
		},
	],
	version: 1,
};

function recordOf(overrides: Partial<TestRecord> = {}): TestRecord {
	return { ...RECORD, ...overrides };
}

interface FakeCalls {
	get: string[];
	savePlan: Array<{ id: string; draft: PlanDraftSection[]; confirm: boolean }>;
	recordResult: Array<{ id: string; pointId: string; results: ItemResult[]; chatId: string }>;
	setFolder: Array<{ id: string; folder: string }>;
}

/** An in-memory fake of the three store methods the tools consume. Every
 *  mutation is recorded so a refusal can assert the record never moved. */
function fakeTests(initial: TestRecord): {
	tests: TestPrepToolContext["tests"];
	calls: FakeCalls;
	current: () => TestRecord;
} {
	let current = initial;
	const calls: FakeCalls = { get: [], savePlan: [], recordResult: [], setFolder: [] };
	const tests: TestPrepToolContext["tests"] = {
		get: (id) => {
			calls.get.push(id);
			return current;
		},
		setFolder: (id, folder) => {
			calls.setFolder.push({ id, folder });
			current = { ...current, folder };
			return current;
		},
		savePlan: (id, draft, confirm) => {
			calls.savePlan.push({ id, draft, confirm });
			return current;
		},
		recordResult: (id, pointId, results, chatId) => {
			calls.recordResult.push({ id, pointId, results, chatId });
			current = {
				...current,
				sections: current.sections.map((section) => ({
					...section,
					points: section.points.map((point) => {
						if (point.id !== pointId) return point;
						const byId = new Map(results.map((entry) => [entry.itemId, entry.result]));
						return rollUpPoint({
							...point,
							items: point.items.map((item) => {
								const result = byId.get(item.id);
								if (result === undefined) return item;
								return item.status === "unchecked"
									? {
											...item,
											status: result === "correct" ? "solid" : "gap",
											history: [...item.history, { at: "2026-11-10T01:00:00.000Z", chatId, result }],
										}
									: { ...item, status: result === "correct" ? "solid" : "gap" };
							}),
						});
					}),
				})),
			};
			return current;
		},
	};
	return { tests, calls, current: () => current };
}

function ctxOf(tests: TestPrepToolContext["tests"], record: LhMessage[] = []): TestPrepToolContext {
	return { chatId: "chat_now", testId: "test_1", tests, record: () => record };
}

/** A scripted pi engine — the agent factories need one injected (BYOK). */
function fauxEngine() {
	const faux = createFauxCore({});
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

/** The job context fixture: both jobs available keylessly. */
const JOBS = { chatId: "chat_now", jobStore: null as never, spawn: (() => {}) as never, searchAvailable: () => false };

const CHECK_INPUT = {
	pointId: "p_unchecked",
	itemId: "u-1",
	question: "What are the stages of mitosis, in order?",
	correctAnswer: "Prophase, metaphase, anaphase, telophase.",
};

const RECHECK_INPUT = { ...CHECK_INPUT, pointId: "p_recheck", itemId: "r-1" };

/** A saved check_point call, and the learner's answer to it. */
function posed(id: string, args: Record<string, unknown>): LhMessage {
	return { id: `m_${id}`, role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id, name: "check_point", arguments: args }] } as never;
}
function answerTo(id: string, at: string): LhMessage {
	return { ...newAnswerResult(id, "check_point", { kind: "explain", text: "his answer" }), timestamp: Date.parse(at) } as LhMessage;
}

/** The fixture record with p_unchecked's item carrying exactly one prior attempt. */
function withLastAttempt(result: AnswerResult, chatId: string, status: PointStatus): TestRecord {
	return recordOf({
		sections: RECORD.sections.map((section) => ({
			...section,
			points: section.points.map((point) =>
				point.id === "p_unchecked"
					? rollUpPoint({
							...point,
							items: point.items.map((item) => ({
								...item,
								status,
								history: [{ at: "2026-11-10T01:00:00.000Z", chatId, result }],
							})),
						})
					: point,
			),
		})),
	});
}

const DRAFT: PlanDraftSection[] = [
	{
		title: "Cells",
		points: [{ text: "Membrane transport", source: "slides 4", items: [{ text: "Diffusion" }] }],
	},
];

// ── the registry ────────────────────────────────────────────────────────────

describe("testPrepTools registry", () => {
	it("carries the four session tools plus the read-only learner-filesystem set", () => {
		const tools = testPrepTools(ctxOf(fakeTests(recordOf()).tests));
		assert.deepEqual(Object.keys(tools).sort(), [
			"check_point",
			"find",
			"grep",
			"ls",
			"propose_plan",
			"read",
			"record_result",
			"test_progress",
		]);
	});

	it("wires the pdf job when a jobs context is passed — and omits it without one", () => {
		// Outlines and slides are usually PDFs: without the job context the
		// agent could not read the folder it was pointed at.
		const plain = testPrepTools(ctxOf(fakeTests(recordOf()).tests));
		assert.equal(plain.pdf, undefined);
		assert.equal(plain.sweep_materials, undefined, "the sweep tool needs the jobs context");
		const withJobs = testPrepTools({ ...ctxOf(fakeTests(recordOf()).tests), jobs: JOBS });
		assert.ok(withJobs.pdf, "pdf job present with a jobs context");
		assert.ok(withJobs.research, "the same job set practice carries");
		assert.ok(withJobs.sweep_materials, "sweep_materials present with a jobs context");
	});

	it("check_point is a question tool: it folds onto the explain kind (the turn pauses)", () => {
		assert.ok((QUESTION_TOOLS as readonly string[]).includes("check_point"));
		assert.equal(toolQuestionKind("check_point"), "explain");
	});
});

// ── direct web tools (2026-11-12) ───────────────────────────────────────────

describe("direct web tools", () => {
	const ctx = { ...ctxOf(fakeTests(recordOf()).tests), jobs: JOBS };

	it("search seam → both web tools; web:false → neither; nothing else is filtered", () => {
		const on = testPrepTools({ ...ctx, search: () => null });
		assert.ok(on.web_search && on.web_fetch);
		const off = testPrepTools({ ...ctx, search: () => null }, { web: false, research: false, pdf: false });
		assert.equal(off.web_search, undefined);
		assert.equal(off.web_fetch, undefined);
		assert.ok(off.research, "research:false is ignored here, as before");
		assert.ok(off.pdf, "pdf:false is ignored here, as before");
		assert.deepEqual(
			Object.keys(off).sort(),
			Object.keys(testPrepTools(ctx)).sort(),
			"research:false and pdf:false are ignored here, as before",
		);
	});

	it("no search seam → no web tools", () => {
		const tools = testPrepTools(ctx);
		assert.equal(tools.web_search, undefined);
		assert.equal(tools.web_fetch, undefined);
	});

	it("the factory forwards the web switch", () => {
		const on = createTestPrepAgent({ ...ctx, search: () => null }, { engine: fauxEngine() });
		const onNames = on.state.tools.map((tool) => tool.name);
		assert.ok(onNames.includes("web_search") && onNames.includes("web_fetch"), "the search seam reaches the registry");
		const off = createTestPrepAgent({ ...ctx, search: () => null }, { engine: fauxEngine(), toolToggles: { web: false } });
		const offNames = off.state.tools.map((tool) => tool.name);
		assert.ok(!offNames.includes("web_search") && !offNames.includes("web_fetch"));
	});
});

// ── propose_plan (Review Focus 5) ───────────────────────────────────────────

describe("propose_plan", () => {
	it("REFUSES an invalid draft without touching the record", async () => {
		const { tests, calls } = fakeTests(recordOf());
		const tool = testPrepTools(ctxOf(tests)).propose_plan!;
		const result = await tool.execute("call_plan", { sections: [{ title: "", points: [] }] } as never);
		assert.equal(result.isError, true);
		assert.equal(calls.savePlan.length, 0, "an invalid plan is never saved");
	});

	it("saves a valid draft UNCONFIRMED and tells the model to wait for review", async () => {
		const { tests, calls } = fakeTests(recordOf({ planConfirmed: false }));
		const tool = testPrepTools(ctxOf(tests)).propose_plan!;
		const result = await tool.execute("call_plan", { sections: DRAFT } as never);
		assert.equal(result.isError, undefined);
		assert.equal(calls.savePlan.length, 1);
		assert.equal(calls.savePlan[0]!.confirm, false);
		assert.deepEqual(calls.savePlan[0]!.draft, DRAFT);
		assert.match((result.content[0] as { text: string }).text, /end your turn/i);
		assert.match((result.content[0] as { text: string }).text, /review/i);
	});

	it("REFUSES a first proposal split into topic sections without saving", async () => {
		const { tests, calls } = fakeTests(recordOf({ sections: [] }));
		const tool = testPrepTools(ctxOf(tests)).propose_plan!;
		const result = await tool.execute("call_plan", {
			sections: [
				{ title: "Cells", points: [{ text: "Define", source: "slides 4", items: [{ text: "Diffusion" }] }] },
				{ title: "Genetics", points: [{ text: "Match", source: "slides 5", items: [{ text: "Allele" }] }] },
			],
		} as never);

		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /ONE section/);
		assert.equal(calls.savePlan.length, 0, "a topic-split first plan is never saved");
	});

	it("REFUSES a plan over the size limit without saving", async () => {
		const { tests, calls } = fakeTests(recordOf({ sections: [] }));
		const tool = testPrepTools(ctxOf(tests)).propose_plan!;
		const result = await tool.execute("call_plan", {
			sections: [
				{
					title: "Question types",
					points: [{ text: "Define", source: "slides 4", items: Array.from({ length: 41 }, (_, i) => ({ text: `term ${i}` })) }],
				},
			],
		} as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems.join(" "), /would ask 41 questions \(one per checklist item\); the limit is 40/);
		assert.equal(calls.savePlan.length, 0);
	});

	it("stays available after confirmation (the learner may ask for changes)", async () => {
		const { tests, calls } = fakeTests(recordOf({ planConfirmed: true }));
		const tool = testPrepTools(ctxOf(tests)).propose_plan!;
		const result = await tool.execute("call_plan", { sections: DRAFT } as never);
		assert.equal(result.isError, undefined);
		assert.equal(calls.savePlan.length, 1);
	});

	it("describes the sweep-built plan: sections, source as the file and page or slide", () => {
		const tool = testPrepTools(ctxOf(fakeTests(recordOf()).tests)).propose_plan!;
		const schema = JSON.stringify(proposePlanInputObject);
		assert.match(tool.description, /the file and page or slide it came from/);
		assert.doesNotMatch(tool.description + schema, /outline/i);
		assert.match(schema, /the file and page or slide this point came from/);
	});

	it("REFUSES a missing test with a clean invalid-input result instead of throwing", async () => {
		const missing: TestPrepToolContext["tests"] = {
			get: () => null,
			setFolder: () => {
				throw new Error("Test not found: test_missing");
			},
			savePlan: () => {
				throw new Error("Test not found: test_missing");
			},
			recordResult: () => {
				throw new Error("Test not found: test_missing");
			},
		};
		const tool = testPrepTools({ chatId: "chat_now", testId: "test_missing", tests: missing, record: () => [] }).propose_plan!;

		const result = await tool.execute("call_plan", { sections: DRAFT } as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /not found/i);
	});
});

// ── check_point (Review Focus 1, the recall mechanism) ──────────────────────

describe("check_point", () => {
	it("REFUSES before the plan is confirmed — no mutation", async () => {
		const { tests, calls } = fakeTests(recordOf({ planConfirmed: false }));
		const tool = testPrepTools(ctxOf(tests)).check_point!;
		const result = await tool.execute("call_q", { ask: CHECK_INPUT } as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /not confirmed/i);
		assert.equal(calls.recordResult.length, 0);
		assert.equal(calls.savePlan.length, 0);
	});

	it("REFUSES an unknown point id — no mutation", async () => {
		const { tests, calls } = fakeTests(recordOf());
		const tool = testPrepTools(ctxOf(tests)).check_point!;
		const result = await tool.execute("call_q", { ask: { ...CHECK_INPUT, pointId: "p_ghost" } } as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /p_ghost/);
		assert.equal(calls.recordResult.length, 0);
	});

	it("poses the pending question and ends the turn exactly like recall", async () => {
		const { tests } = fakeTests(recordOf());
		const tool = testPrepTools(ctxOf(tests)).check_point!;
		const result = await tool.execute("call_q", { ask: CHECK_INPUT } as never);
		assert.equal(result.isError, undefined);
		assert.equal(result.terminate, true);
		assert.match((result.content[0] as { text: string }).text, /Question posed/);
		assert.equal(tool.executionMode, "sequential");
	});

	it("REFUSES an item id that is not in the point", async () => {
		const { tests, calls } = fakeTests(recordOf());
		const tool = testPrepTools(ctxOf(tests)).check_point!;
		const result = await tool.execute("call_q", { ask: { ...CHECK_INPUT, itemId: "r-1" } } as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /r-1/);
		assert.equal(calls.recordResult.length, 0);
	});

	it("REFUSES a question in several parts, saying how to fix it", async () => {
		const multiPart = [
			"**(a)** Define a frame of reference.\n\n**(b)** Classify a spinning centrifuge.",
			"Name the stage: (i) chromosomes line up; (ii) chromatids separate.",
			"**Part 1.** Give the factor.\n\n**Part 2.** Choose the graph.",
			"Classify each frame:\n1. A bus speeding up\n2. A plane cruising",
		];
		for (const question of multiPart) {
			const { tests } = fakeTests(recordOf());
			const tool = testPrepTools(ctxOf(tests)).check_point!;
			const result = await tool.execute("call_q", { ask: { ...CHECK_INPUT, question } } as never);
			assert.equal(result.isError, true, question);
			assert.match((result.details as { problems: string[] }).problems[0]!, /ONE thing in one part.*later questions/);
		}
	});

	it("accepts one-part questions, including lettered multiple choice and function notation", async () => {
		const onePart = [
			"Which frame is non-inertial?\nA. A plane cruising\nB. A spinning centrifuge\nC. A parked car\nD. A train at constant speed",
			"For f(x) = x², what is f(b) − f(a) when a = 1 and b = 3?",
			"A 60 kg person stands on a scale in an elevator accelerating up at 2.0 m/s². What does the scale read?",
		];
		for (const question of onePart) {
			const { tests } = fakeTests(recordOf());
			const tool = testPrepTools(ctxOf(tests)).check_point!;
			const result = await tool.execute("call_q", { ask: { ...CHECK_INPUT, question } } as never);
			assert.equal(result.isError, undefined, question);
		}
	});

	it("REFUSES an item that is already solid", async () => {
		const { tests } = fakeTests(recordOf());
		const tool = testPrepTools(ctxOf(tests)).check_point!;
		const result = await tool.execute("call_q", { ask: { ...CHECK_INPUT, pointId: "p_solid", itemId: "s-1" } } as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /already solid/);
	});

	it("REFUSES an item fixed in this sitting, with the later-sitting message", async () => {
		const fixedHere = recordOf({
			sections: RECORD.sections.map((section) => ({
				...section,
				points: section.points.map((point) =>
					point.id === "p_unchecked"
						? {
								...point,
								items: point.items.map((item) => ({
									...item,
									status: "fixed-recheck" as const,
									fixedIn: "chat_now",
								})),
							}
						: point,
				),
			})),
		});
		const { tests } = fakeTests(fixedHere);
		const tool = testPrepTools(ctxOf(tests)).check_point!;
		const result = await tool.execute("call_q", { ask: CHECK_INPUT } as never);
		assert.equal(result.isError, true);
		assert.equal(
			(result.details as { problems: string[] }).problems[0]!,
			"item u-1 was fixed this sitting — it is re-checked in a later sitting",
		);
	});

	it("accepts a fixed-recheck item fixed in an earlier sitting (the recheck)", async () => {
		const { tests } = fakeTests(recordOf());
		const tool = testPrepTools(ctxOf(tests)).check_point!;
		const result = await tool.execute(
			"call_q",
			{ ask: RECHECK_INPUT } as never,
		);
		assert.equal(result.isError, undefined);
		assert.equal(result.terminate, true);
	});

	it("states that the committed answer is never shown to the learner", () => {
		const tool = testPrepTools(ctxOf(fakeTests(recordOf()).tests)).check_point!;
		assert.match(tool.description, /never shown to the learner/i);
		assert.match(tool.description, /✓/);
	});

	it("overrides the inherited correctAnswer description — no 'shown to him' leak", () => {
		const description =
			(checkPointQuestionObject.properties.correctAnswer as { description?: string }).description ?? "";
		assert.doesNotMatch(description, /shown to him/i);
		assert.match(description, /never shown to the learner/i);
		assert.match(description, /COMMITTED before/i);
	});

	it("enforces the explain commitment rule (empty correctAnswer refuses)", async () => {
		const { tests } = fakeTests(recordOf());
		const tool = testPrepTools(ctxOf(tests)).check_point!;
		const result = await tool.execute("call_q", { ask: { ...CHECK_INPUT, correctAnswer: "   " } } as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /correctAnswer/i);
	});

	it("REFUSES to pose before the last answer is recorded, and accepts once it is", async () => {
		const answered = [posed("call_1", { ask: CHECK_INPUT }), answerTo("call_1", "2026-11-10T00:30:00.000Z")];
		const { tests } = fakeTests(recordOf());
		const tools = testPrepTools(ctxOf(tests, answered));
		const refused = await tools.check_point!.execute("call_q", { ask: RECHECK_INPUT } as never);
		assert.equal(refused.isError, true);
		assert.match((refused.details as { problems: string[] }).problems[0]!, /u-1 is not recorded.*record_result/);
		await tools.record_result!.execute("call_r", { pointId: "p_unchecked", itemId: "u-1", result: "wrong", explanation: "It is telophase." } as never);
		const result = await tools.check_point!.execute("call_q", { ask: RECHECK_INPUT, next: CHECK_INPUT } as never);
		assert.equal(result.isError, undefined, "the missed item may come back as the question after this one");
		assert.equal(result.terminate, true);
	});

	it("shows the waiting question when `ask` is left out", async () => {
		const record = [posed("call_1", { ask: RECHECK_INPUT, next: CHECK_INPUT })];
		const { tests } = fakeTests(recordOf());
		const result = await testPrepTools(ctxOf(tests, record)).check_point!.execute("call_q", {} as never);
		assert.equal(result.isError, undefined);
		assert.equal(result.terminate, true);
	});

	it("REFUSES to replace the question the learner already sees, or one put at the top level", async () => {
		const shown = [posed("call_1", { ask: CHECK_INPUT, next: RECHECK_INPUT }), answerTo("call_1", "2026-11-10T00:30:00.000Z")];
		const { tests } = fakeTests(recordOf());
		const tools = testPrepTools(ctxOf(tests, shown));
		await tools.record_result!.execute("call_r", { pointId: "p_unchecked", itemId: "u-1", result: "wrong", explanation: "It is telophase." } as never);
		const problem = async (args: object) =>
			((await tools.check_point!.execute("call_q", args as never)).details as { problems: string[] }).problems[0]!;
		assert.match(await problem({ ask: CHECK_INPUT }), /already sees the waiting question/);
		assert.match(await problem(CHECK_INPUT), /inside `ask` or `next`/);
	});

	it("REFUSES a call with nothing to show", async () => {
		const { tests } = fakeTests(recordOf());
		const result = await testPrepTools(ctxOf(tests)).check_point!.execute("call_q", { next: CHECK_INPUT } as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /no question is waiting.*`ask`/);
	});

	it("REFUSES a waiting question whose point has left the plan, asking for a fresh one", async () => {
		const record = [posed("call_1", { ask: RECHECK_INPUT, next: { ...CHECK_INPUT, pointId: "p_skipped" } })];
		const { tests } = fakeTests(recordOf());
		const result = await testPrepTools(ctxOf(tests, record)).check_point!.execute("call_q", {} as never);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /can no longer be asked.*p_skipped.*`ask`/);
	});

	it("REFUSES a next question on the item being asked, or with several parts", async () => {
		const { tests } = fakeTests(recordOf());
		const tool = testPrepTools(ctxOf(tests)).check_point!;
		const same = await tool.execute("call_q", { ask: CHECK_INPUT, next: CHECK_INPUT } as never);
		assert.match((same.details as { problems: string[] }).problems[0]!, /^next: item u-1 is the one being asked now/);
		const parts = await tool.execute("call_q", {
			ask: CHECK_INPUT,
			next: { ...RECHECK_INPUT, question: "(a) Define osmosis. (b) Give an example." },
		} as never);
		assert.match((parts.details as { problems: string[] }).problems[0]!, /^next: .*ONE thing/);
	});

	it("does NOT gate a miss from an earlier sitting (another chatId)", async () => {
		const { tests } = fakeTests(withLastAttempt("wrong", "chat_old", "gap"));
		const tool = testPrepTools(ctxOf(tests)).check_point!;
		const result = await tool.execute("call_q", { ask: CHECK_INPUT } as never);
		assert.equal(result.isError, undefined);
		assert.equal(result.terminate, true);
	});
});

// ── record_result (Review Focus 1) ──────────────────────────────────────────

describe("record_result", () => {
	it("REFUSES before the plan is confirmed, without calling the store mutation", async () => {
		const { tests, calls } = fakeTests(recordOf({ planConfirmed: false }));
		const tool = testPrepTools(ctxOf(tests)).record_result!;
		const result = await tool.execute(
			"call_r",
			{ pointId: "p_unchecked", itemId: "u-1", result: "correct" } as never,
		);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /not confirmed/i);
		assert.equal(calls.recordResult.length, 0, "the refusal must not call the mutating method");
	});

	it("REFUSES an unknown point id, without calling the store mutation", async () => {
		const { tests, calls } = fakeTests(recordOf());
		const tool = testPrepTools(ctxOf(tests)).record_result!;
		const result = await tool.execute(
			"call_r",
			{ pointId: "p_ghost", itemId: "u-1", result: "correct" } as never,
		);
		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /p_ghost/);
		assert.equal(calls.recordResult.length, 0);
	});

	it("REFUSES an item id that is not in the point, without writing", async () => {
		const { tests, calls } = fakeTests(recordOf());
		const tool = testPrepTools(ctxOf(tests)).record_result!;
		const foreign = await tool.execute(
			"call_r",
			{ pointId: "p_unchecked", itemId: "r-1", result: "correct" } as never,
		);
		assert.equal(foreign.isError, true);
		assert.match((foreign.details as { problems: string[] }).problems[0]!, /r-1/);
		assert.equal(calls.recordResult.length, 0);
	});

	it("records a correct unseen item as solid and reports overall readiness in items", async () => {
		const { tests, calls } = fakeTests(recordOf());
		const tool = testPrepTools(ctxOf(tests)).record_result!;
		const result = await tool.execute(
			"call_r",
			{ pointId: "p_unchecked", itemId: "u-1", result: "correct" } as never,
		);
		assert.equal(result.isError, undefined);
		assert.equal(calls.recordResult.length, 1);
		assert.deepEqual(calls.recordResult[0], {
			id: "test_1",
			pointId: "p_unchecked",
			results: [{ itemId: "u-1", result: "correct" }],
			chatId: "chat_now",
		});
		const text = (result.content[0] as { text: string }).text;
		assert.match(text, /Item u-1 is now solid/);
		assert.match(text, /Point p_unchecked is now solid/);
		assert.match(text, /readiness/i);
		assert.match(text, /items solid/);
	});

	it("REFUSES a miss without the explanation the learner reads, and saves it with the result", async () => {
		const { tests, calls } = fakeTests(recordOf());
		const tool = testPrepTools(ctxOf(tests)).record_result!;
		for (const explanation of [undefined, "  "]) {
			const refused = await tool.execute("call_r", { pointId: "p_unchecked", itemId: "u-1", result: "dontKnow", explanation } as never);
			assert.equal(refused.isError, true);
			assert.match((refused.details as { problems: string[] }).problems[0]!, /`explanation` is required/);
		}
		assert.equal(calls.recordResult.length, 0);
		const saved = await tool.execute("call_r", { pointId: "p_unchecked", itemId: "u-1", result: "wrong", explanation: "It is telophase." } as never);
		assert.partialDeepStrictEqual(saved.details, { result: "wrong", explanation: "It is telophase." });
	});

	it("records a wrong answer as a gap on its item and rolls the point up", async () => {
		const twoItems = recordOf({
			sections: RECORD.sections.map((section) => ({
				...section,
				points: section.points.map((point) =>
					point.id === "p_unchecked"
						? {
								...point,
								items: [
									{ id: "u-1", text: "Prophase", status: "unchecked" as const, history: [] },
									{ id: "u-2", text: "Telophase", status: "unchecked" as const, history: [] },
								],
							}
						: point,
				),
			})),
		});
		const { tests } = fakeTests(twoItems);
		const tool = testPrepTools(ctxOf(tests)).record_result!;
		const result = await tool.execute("call_r", { pointId: "p_unchecked", itemId: "u-2", result: "wrong", explanation: "It is telophase." } as never);
		const text = (result.content[0] as { text: string }).text;
		assert.match(text, /Item u-2 is now gap/);
		assert.match(text, /Point p_unchecked is now gap/);
	});
});

// ── test_progress ───────────────────────────────────────────────────────────

describe("test_progress", () => {
	it("reports readiness and the queue in nextQueue order (recheck before unchecked)", async () => {
		const { tests } = fakeTests(recordOf());
		const tool = testPrepTools(ctxOf(tests)).test_progress!;
		const result = await tool.execute("call_p", {} as never);
		assert.equal(result.isError, undefined);
		const text = (result.content[0] as { text: string }).text;
		assert.match(text, /Ready: 25% \(1\/4 items solid\)/);
		assert.match(text, /Cells: 33%/);
		assert.match(text, /Genetics: 0%/);
		const recheck = text.indexOf("p_recheck · recheck · Cells › Membrane transport");
		const unchecked = text.indexOf("p_unchecked · unchecked · Cells › Mitosis stages");
		assert.ok(recheck >= 0, "the recheck line is present in the documented format");
		assert.ok(unchecked >= 0, "the unchecked line is present in the documented format");
		assert.ok(recheck < unchecked, "re-checks come before unchecked points");
		assert.ok(text.indexOf("p_gap · gap · Genetics › Punnett squares") > unchecked, "gaps come last");
		// Each queued point is followed by its open items, indented.
		assert.match(text, /p_recheck · recheck · Cells › Membrane transport\n {4}r-1 · fixed-recheck · Diffusion/);
		assert.match(text, /p_unchecked · unchecked · Cells › Mitosis stages\n {4}u-1 · unchecked · Prophase to telophase/);
	});

	it("lists every section and point with its id, text and source when full is true", async () => {
		const { tests } = fakeTests(recordOf());
		const tool = testPrepTools(ctxOf(tests)).test_progress!;
		const result = await tool.execute("call_p", { full: true } as never);
		assert.equal(result.isError, undefined);
		const text = (result.content[0] as { text: string }).text;
		assert.match(text, /^Plan:$/m);
		assert.match(text, /^sec_cells · Cells$/m);
		assert.match(text, /^  p_solid · ATP · outline 1$/m);
		assert.match(text, /^ {4}s-1 · solid · ATP$/m);
		assert.match(text, /^sec_genetics · Genetics$/m);
		assert.match(text, /^  p_gap · Punnett squares · slides 9$/m);
		assert.match(text, /^ {4}g-1 · gap · Punnett squares$/m);
	});

	it("omits the full plan by default", async () => {
		const { tests } = fakeTests(recordOf());
		const tool = testPrepTools(ctxOf(tests)).test_progress!;
		const result = await tool.execute("call_p", {} as never);
		const text = (result.content[0] as { text: string }).text;
		assert.doesNotMatch(text, /^Plan:$/m);
	});

	it("never rounds a near-perfect ratio up to 100% (100% = every point solid)", async () => {
		const many: TestRecord = recordOf({
			sections: [
				{
					id: "sec_big",
					title: "Big",
					points: Array.from({ length: 200 }, (_, i) => ({
						id: `p_${i}`,
						text: `Point ${i}`,
						source: "outline",
						items: [
							{
								id: `i_${i}`,
								text: `Fact ${i}`,
								status: i === 199 ? ("unchecked" as const) : ("solid" as const),
								history: [],
							},
						],
						status: i === 199 ? ("unchecked" as const) : ("solid" as const),
						history: [],
					})),
				},
			],
		});
		const { tests } = fakeTests(many);
		const tool = testPrepTools(ctxOf(tests)).test_progress!;
		const result = await tool.execute("call_p", {} as never);
		const text = (result.content[0] as { text: string }).text;
		assert.match(text, /Ready: 99%/);
		assert.doesNotMatch(text, /Ready: 100%/);
		assert.match(text, /Big: 99%/);
	});

	it("reports exact integer percentages without float undercount (57/100, 29/100)", async () => {
		for (const [solidCount, expected] of [
			[57, "57%"],
			[29, "29%"],
		] as const) {
			const points = Array.from({ length: 100 }, (_, i) => ({
				id: `p_${i}`,
				text: `Point ${i}`,
				source: "outline",
				items: [
					{
						id: `i_${i}`,
						text: `Fact ${i}`,
						status: i < solidCount ? ("solid" as const) : ("unchecked" as const),
						history: [],
					},
				],
				status: i < solidCount ? ("solid" as const) : ("unchecked" as const),
				history: [],
			}));
			const { tests } = fakeTests(
				recordOf({ sections: [{ id: "sec_big", title: "Big", points }] }),
			);
			const result = await testPrepTools(ctxOf(tests)).test_progress!.execute("call_p", {} as never);
			const text = (result.content[0] as { text: string }).text;
			assert.match(text, new RegExp(`Ready: ${expected}`));
			assert.match(text, new RegExp(`Big: ${expected}`));
			assert.doesNotMatch(text, new RegExp(`Ready: ${Number.parseInt(expected) - 1}%`));
		}
	});

	it("caps the queue at 30 points (items do not count toward the cap)", async () => {
		const many: TestRecord = recordOf({
			sections: [
				{
					id: "sec_big",
					title: "Big",
					points: Array.from({ length: 35 }, (_, i) => ({
						id: `p_${i}`,
						text: `Point ${i}`,
						source: "outline",
						items: [{ id: `i_${i}`, text: `Fact ${i}`, status: "unchecked" as const, history: [] }],
						status: "unchecked" as const,
						history: [],
					})),
				},
			],
		});
		const { tests } = fakeTests(many);
		const tool = testPrepTools(ctxOf(tests)).test_progress!;
		const result = await tool.execute("call_p", {} as never);
		const text = (result.content[0] as { text: string }).text;
		const queuePoints = text.split("\n").filter((line) => /^p_\d+ · unchecked · /.test(line));
		assert.equal(queuePoints.length, 30);
		const itemLines = text.split("\n").filter((line) => /^ {4}i_\d+ · unchecked · /.test(line));
		assert.equal(itemLines.length, 30, "each queued point still lists its item");
	});
});

// ── read (the sweep's extracted text) ───────────────────────────────────────

describe("read — a swept PDF returns its extracted text", () => {
	it("returns the cached transcript for a PDF in the test folder and delegates otherwise", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-test-prep-read-"));
		const cacheDir = path.join(PATHS.tests, "test_read_wrapper", "sweep");
		try {
			fs.writeFileSync(path.join(dir, "slides.pdf"), "raw-pdf-bytes");
			fs.writeFileSync(path.join(dir, "notes.txt"), "plain notes");
			fs.mkdirSync(cacheDir, { recursive: true });
			fs.writeFileSync(
				path.join(cacheDir, "hash1.md"),
				'<!-- sweep-cache: {"rel":"slides.pdf","pages":1,"visionPages":0,"unreadable":[]} -->\nSlide one: diffusion.\nSlide two: osmosis.',
			);

			const record = recordOf({
				folder: dir,
				sweep: {
					status: "done",
					startedAt: "2026-11-10T00:00:00.000Z",
					fileHashes: { "slides.pdf": "hash1" },
				},
			});
			const tools = testPrepTools({
				chatId: "chat_now",
				testId: "test_read_wrapper",
				tests: fakeTests(record).tests,
				record: () => [],
			});

			const swept = await tools.read!.execute(
				"call_read",
				{ path: path.join(dir, "slides.pdf") } as never,
				undefined as never,
				undefined as never,
			);
			const sweptText = (swept.content[0] as { text: string }).text;
			assert.equal(sweptText, "Slide one: diffusion.\nSlide two: osmosis.");
			assert.doesNotMatch(sweptText, /sweep-cache/);

			const plain = await tools.read!.execute(
				"call_read",
				{ path: path.join(dir, "notes.txt") } as never,
				undefined as never,
				undefined as never,
			);
			assert.equal((plain.content[0] as { text: string }).text, "plain notes");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
			fs.rmSync(path.join(PATHS.tests, "test_read_wrapper"), { recursive: true, force: true });
		}
	});
});

// ── sweep_materials (test material sweep) ───────────────────────────────────

/** A recording jobs context: dispatchJob creates a job and fires spawn. */
function fakeJobs() {
	const created: Array<{ kind: string; input?: unknown }> = [];
	const spawned: Array<{ job: { kind: string }; input?: unknown }> = [];
	const jobStore = {
		findJobByToolCallId: () => null,
		createJob: (args: { kind: string; chatId: string; toolCallId: string; input?: unknown }) => {
			const job = { id: `job_${created.length + 1}`, status: "running", activity: "starting", createdAt: "", updatedAt: "", ...args };
			created.push(job);
			return job;
		},
	};
	const ctx = {
		chatId: "chat_now",
		jobStore: jobStore as never,
		spawn: ((job: { kind: string }, input?: unknown) => {
			spawned.push({ job, input });
		}) as never,
	};
	return { ctx, created, spawned };
}

const SWEEP_TEXT =
	"Reading every file in the folder now. End your turn; the plan arrives when the sweep finishes.";

describe("sweep_materials", () => {
	it("REFUSES when the test already has a plan and does not dispatch", async () => {
		const { tests, calls } = fakeTests(recordOf());
		const jobs = fakeJobs();
		const tool = testPrepTools({ ...ctxOf(tests), jobs: jobs.ctx }).sweep_materials!;

		const result = await tool.execute("call_sweep", { folder: os.tmpdir() } as never);

		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /already has a plan — materials added later/i);
		assert.equal(calls.setFolder.length, 0, "a refusal never touches the record");
		assert.equal(jobs.created.length, 0, "a refusal never dispatches");
	});

	it("REFUSES while a sweep is already running with its own message", async () => {
		const running = recordOf({
			sections: [],
			sweep: { status: "running", startedAt: "2026-11-20T00:00:00.000Z", fileHashes: {} },
		});
		const { tests, calls } = fakeTests(running);
		const jobs = fakeJobs();
		const tool = testPrepTools({ ...ctxOf(tests), jobs: jobs.ctx }).sweep_materials!;

		const result = await tool.execute("call_sweep", { folder: os.tmpdir() } as never);

		assert.equal(result.isError, true);
		const problems = (result.details as { problems: string[] }).problems;
		assert.match(problems[0]!, /a sweep is already running for this test — wait for it to finish/);
		assert.doesNotMatch(problems[0]!, /already has a plan/, "distinct from the plan-exists refusal");
		assert.equal(calls.setFolder.length, 0);
		assert.equal(jobs.created.length, 0);
	});

	it("REFUSES an empty folder — an empty path would sweep the home directory", async () => {
		const { tests, calls } = fakeTests(recordOf({ sections: [] }));
		const jobs = fakeJobs();
		const tool = testPrepTools({ ...ctxOf(tests), jobs: jobs.ctx }).sweep_materials!;

		for (const folder of ["", "   "]) {
			const result = await tool.execute("call_sweep", { folder } as never);
			assert.equal(result.isError, true, `"${folder}" must be refused`);
			assert.match(
				(result.details as { problems: string[] }).problems[0]!,
				/folder is required — pass the folder the learner attached/,
			);
		}
		assert.equal(calls.setFolder.length, 0, "an empty folder never touches the record");
		assert.equal(jobs.created.length, 0, "an empty folder never dispatches");
	});

	it("REFUSES the home folder or a drive root — never sweeps the whole home", async () => {
		const { tests, calls } = fakeTests(recordOf({ sections: [] }));
		const jobs = fakeJobs();
		const tool = testPrepTools({ ...ctxOf(tests), jobs: jobs.ctx }).sweep_materials!;

		for (const folder of [os.homedir(), path.parse(os.homedir()).root]) {
			const result = await tool.execute("call_sweep", { folder } as never);
			assert.equal(result.isError, true, `${folder} must be refused`);
			assert.match(
				(result.details as { problems: string[] }).problems[0]!,
				/that is your whole home folder \/ drive — pass the folder with the test materials/,
			);
		}
		assert.equal(calls.setFolder.length, 0);
		assert.equal(jobs.created.length, 0);
	});

	it("REFUSES a missing folder without touching the record", async () => {
		const { tests, calls } = fakeTests(recordOf({ sections: [] }));
		const jobs = fakeJobs();
		const missing = path.join(os.tmpdir(), `lh-sweep-missing-${process.pid}-${Date.now()}`);
		const tool = testPrepTools({ ...ctxOf(tests), jobs: jobs.ctx }).sweep_materials!;

		const result = await tool.execute("call_sweep", { folder: missing } as never);

		assert.equal(result.isError, true);
		assert.match((result.details as { problems: string[] }).problems[0]!, /not a readable directory/i);
		assert.equal(calls.setFolder.length, 0);
		assert.equal(jobs.created.length, 0);
	});

	it("stores the resolved folder and dispatches a sweep job with { testId, folder }", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-sweep-tool-"));
		try {
			const { tests, calls } = fakeTests(recordOf({ sections: [] }));
			const jobs = fakeJobs();
			const tool = testPrepTools({ ...ctxOf(tests), jobs: jobs.ctx }).sweep_materials!;

			const result = await tool.execute("call_sweep", { folder: dir } as never);

			assert.equal(result.isError, undefined);
			assert.equal((result.content[0] as { text: string }).text, SWEEP_TEXT);
			const resolved = resolveSourcePath(dir, resolvePolicy());
			assert.deepEqual(calls.setFolder, [{ id: "test_1", folder: resolved }]);
			assert.equal(jobs.created.length, 1);
			assert.equal(jobs.created[0]!.kind, "sweep");
			assert.deepEqual(jobs.created[0]!.input, { testId: "test_1", folder: resolved });
			assert.equal(jobs.spawned.length, 1, "the background runner was fired");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});