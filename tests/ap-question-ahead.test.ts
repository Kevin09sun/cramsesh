/**
 * AP practice asks one question ahead, and mixes three kinds of question in
 * one tool. These pin that every reader agrees on WHICH question, of which
 * kind, a call shows, and that the tool refuses what would grade the wrong one.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	answeredFrqFrom,
	apTools,
	generatedFrqsFrom,
	answeredFrqCountFrom,
	type ApToolContext,
} from "../src/agent/tools/ap.ts";
import { apGenQuestionId, type ApRealAttempt, type ApRealQuestion } from "../src/core/ap-frq.ts";
import type { ApCourseRecord, ApSitting } from "../src/core/ap.ts";
import { inputAppends } from "../src/core/input-events.ts";
import { pendingQuestionOf, type LhMessage } from "../src/core/native-messages.ts";
import { lastApAnswerOf, upcomingQuestionOf } from "../src/core/question-ahead.ts";
import { sessionMarkdown } from "../src/core/session-markdown.ts";
import { projectView } from "../src/core/view.ts";

const mcq = (topicId: string) => ({
	mcq: {
		topicId,
		question: `About ${topicId}?`,
		options: [1, 2, 3, 4].map((n) => ({ label: `Option ${n}`, value: `${n}` })),
		correctAnswer: "1",
		optionNotes: ["SECRET right", "SECRET b", "SECRET c", "SECRET d"],
	},
});
const written = (topicId: string) => ({
	written: {
		title: `Written on ${topicId}`,
		stem: "A stem.",
		parts: [{ label: "a", prompt: "Do it.", topicId, answer: "SECRET answer", points: ["SECRET point"] }],
	},
});
const released = (questionId: string) => ({ released: { questionId } });

const call = (id: string, args: unknown, stopReason = "toolUse"): LhMessage =>
	({ id: `m_${id}`, role: "assistant", stopReason, content: [{ type: "toolCall", id, name: "ap_question", arguments: args }] }) as never;
const FRQ_ANSWER = { kind: "frq", questionText: "x", dontKnow: false, answers: [], parts: [{ label: "a", text: "mine" }], answeredAt: "2026-12-22T00:00:00Z" };
const MCQ_ANSWER = { ...FRQ_ANSWER, kind: "quiz", tool: "ap_mcq", parts: undefined };
const answer = (messages: LhMessage[], toolCallId: string, details: object) => [
	...messages,
	...inputAppends({ messages }, { type: "answer", toolCallId, answer: details as never }),
];

describe("which AP question a call shows", () => {
	const first = [call("c1", { ask: released("2023-1"), next: written("t2") })];
	const answered = answer(first, "c1", FRQ_ANSWER);
	const second = [...answered, call("c2", { next: mcq("t3") })];
	const third = [...answer(second, "c2", FRQ_ANSWER), call("c3", {})];

	it("names each question by its kind, whichever call wrote it", () => {
		assert.deepEqual([first, second, third].map((record) => pendingQuestionOf(record)!.tool), ["ap_frq", "ap_frq_gen", "ap_mcq"]);
		const upcoming = upcomingQuestionOf(answered)!;
		assert.equal(upcoming.tool, "ap_frq_gen");
		assert.equal(upcoming.key, pendingQuestionOf(second)!.key);
	});

	it("shows only the question on screen: neither the next one nor a commitment reaches the transcript", () => {
		const parts = projectView(third).flatMap((m) => m.parts).filter((p) => p.type.startsWith("tool-"));
		assert.deepEqual(parts.map((p) => p.type), ["tool-ap_frq", "tool-ap_frq_gen", "tool-ap_mcq"]);
		const markdown = sessionMarkdown(third);
		assert.match(markdown, /Written on t2/);
		assert.doesNotMatch(markdown, /SECRET|About t3/);
	});

	it("files the answer under the tool that was called, and grades the question it answers", () => {
		const result = answer(second, "c2", FRQ_ANSWER).at(-1) as { toolName: string; content: { text: string }[] };
		assert.equal(result.toolName, "ap_question");
		assert.match(result.content[0]!.text, /ap_record_gen[\s\S]*wrote ahead[\s\S]*Written on t2/);
		const record = answer(second, "c2", FRQ_ANSWER);
		assert.equal(answeredFrqFrom(record, "2023-1"), "answered");
		assert.deepEqual(generatedFrqsFrom(record).map(({ toolCallId, answered: done }) => [toolCallId, done]), [["c2", true]]);
	});

	it("does not count a waiting released question as shown", () => {
		const waiting = answer([call("c1", { ask: mcq("t1"), next: released("2023-1") })], "c1", MCQ_ANSWER);
		assert.equal(answeredFrqFrom(waiting, "2023-1"), "none", "its rubric stays closed");
	});

	it("keeps a released answer gradable when a repeat of the question is cut off mid-generation", () => {
		for (const cut of ["error", "aborted"]) {
			const record = [...answered, call("cut", { ask: released("2023-1") }, cut)];
			assert.equal(answeredFrqFrom(record, "2023-1"), "answered");
			assert.equal(answeredFrqCountFrom(record, "2023-1"), 1);
		}
	});

	it("still reads the three tools older records called", () => {
		for (const [name, args] of [["ap_mcq", mcq("t1").mcq], ["ap_frq_gen", written("t1").written], ["ap_frq", { questionId: "2023-1" }]] as const) {
			const old = [{ id: "m", role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "o", name, arguments: args }] }] as never as LhMessage[];
			assert.equal(pendingQuestionOf(old)!.tool, name);
		}
	});
});

describe("ap_question", () => {
	const topic = (id: string) => ({ id, text: id, source: "p. 1", items: [], status: "unchecked", history: [] });
	const question = (id: string, topicId: string): ApRealQuestion =>
		({ id, paperId: "frq", scoringId: "sg", year: 2023, number: 1, pages: [1], scoringPages: [1], parts: [{ label: "a", topicId, points: [{ id: "a1", text: "p" }] }] });

	function sitting(record: LhMessage[], options: { questions?: ApRealQuestion[]; attempts?: ApRealAttempt[]; pulledUnits?: string[]; history?: object[] } = {}) {
		const course = {
			id: "course", title: "AP", planConfirmed: true, documents: [{ id: "frq", kind: "frq", label: "2023", file: "f.pdf" }],
			sections: [{ id: "u1", title: "Unit", points: ["t1", "t2", "t3"].map(topic) }],
			realAttempts: options.attempts ?? [],
		} as unknown as ApCourseRecord;
		(course.sections[0]!.points[0]! as { history: object[] }).history = options.history ?? [];
		const ctx = {
			chatId: "chat", courseId: "course", sitting: { scope: { type: "weak" }, kind: "mixed" } as unknown as ApSitting,
			record: () => record,
			courses: { get: () => course }, papers: { dir: () => ".", present: () => true },
			index: { get: () => ({ courseId: "course", version: 1, updatedAt: "", questions: options.questions ?? [] }) },
			attempts: {}, answeredFrq: (id: string) => answeredFrqFrom(record, id), answeredFrqCount: (id: string) => answeredFrqCountFrom(record, id),
			skippedFrq: () => false, generatedFrqs: generatedFrqsFrom(record),
			figures: { state: () => "unknown" }, viewedFigures: new Set(),
			pulled: { units: () => options.pulledUnits ?? [], read: () => ({ problems: [], files: [] }) },
		} as unknown as ApToolContext;
		return async (args: unknown) => {
			const tool = apTools(ctx).ap_question!;
			const result = await tool.execute("now", tool.prepareArguments!(args) as never);
			return result.isError ? (result.details as { problems: string[] }).problems.join("\n") : "posed";
		};
	}
	const recordedAt = [{ chatId: "chat", at: "2999-01-01T00:00:00Z", result: "correct" }];

	it("asks one and writes the next, then shows the waiting one", async () => {
		assert.equal(await sitting([])({ ask: mcq("t1"), next: written("t2") }), "posed");
		const record = answer([call("c1", { ask: mcq("t1"), next: written("t2") })], "c1", MCQ_ANSWER);
		assert.equal(await sitting(record, { history: recordedAt })({ next: mcq("t3") }), "posed");
		assert.match(await sitting(record, { history: recordedAt })({ ask: mcq("t3") }), /already sees the waiting question/);
		assert.match(await sitting([])({ next: mcq("t1") }), /no question is waiting/);
	});

	it("heals a question a model sent as text", async () => {
		assert.equal(await sitting([])({ ask: JSON.stringify(mcq("t1")), next: { written: JSON.stringify(written("t2").written) } }), "posed");
	});

	it("REFUSES to move on before the last answer is recorded, for every kind", async () => {
		const kinds = [
			[mcq("t1"), MCQ_ANSWER, /ap_record_result/, { history: recordedAt }],
			[released("2023-1"), FRQ_ANSWER, /ap_record_frq/, { attempts: [{ questionId: "2023-1", chatId: "chat", at: "", parts: [] }] }],
			[written("t1"), FRQ_ANSWER, /ap_record_gen/, { attempts: [{ questionId: apGenQuestionId("c1"), chatId: "chat", at: "", parts: [] }] }],
		] as const;
		for (const [ask, details, tool, recorded] of kinds) {
			const record = answer([call("c1", { ask, next: mcq("t2") })], "c1", details);
			const questions = [question("2023-1", "t1")];
			assert.match(await sitting(record, { questions })({ next: mcq("t3") }), tool);
			assert.equal(await sitting(record, { questions, ...recorded } as never)({ next: mcq("t3") }), "posed");
		}
	});

	it("lets the sitting move on when the learner asked for something else instead of answering", async () => {
		const record = answer([call("c1", { ask: mcq("t1"), next: mcq("t2") })], "c1", MCQ_ANSWER);
		const typed = { id: "u", role: "user", content: [{ type: "text", text: "The list is confirmed." }] } as never as LhMessage;
		assert.equal(await sitting([...record, typed])({ ask: mcq("t3") }), "posed");
	});

	it("REFUSES a next question that only repeats the one on screen", async () => {
		assert.match(await sitting([])({ ask: mcq("t1"), next: written("t1") }), /^next: it tests only/);
		const questions = [question("2023-1", "t1"), question("2023-2", "t1")];
		assert.match(await sitting([], { questions })({ ask: released("2023-1"), next: released("2023-1") }), /^next: 2023-1 is the question being asked now/);
	});

	it("counts the released question on screen as used when judging the next", async () => {
		const both = { ...question("2023-1", "t1"), parts: [...question("2023-1", "t1").parts, { ...question("2023-1", "t2").parts[0]!, label: "b" }] };
		const next = { written: { ...written("t2").written, parts: [...written("t2").written.parts, { ...written("t3").written.parts[0]!, label: "b" }] } };
		assert.equal(await sitting([], { questions: [both] })({ ask: released("2023-1"), next }), "posed");
		assert.match(await sitting([], { questions: [both] })({ ask: mcq("t3"), next }), /ask 2023-1 as `released` first/);
	});

	it("does not ask for the class-site examples again when a waiting question comes up", async () => {
		const record = answer([call("c1", { ask: mcq("t1"), next: written("t2") })], "c1", MCQ_ANSWER);
		assert.equal(await sitting(record, { history: recordedAt, pulledUnits: ["u1"] })({}), "posed");
		assert.match(await sitting([], { pulledUnits: ["u1"] })({ ask: written("t2") }), /ap_pulled_examples/);
	});

	it("REFUSES an ask or next that holds no question, or two", async () => {
		assert.match(await sitting([])({ ask: {} }), /exactly one of/);
		assert.match(await sitting([])({ ask: mcq("t1"), next: { ...mcq("t2"), ...written("t2") } }), /^next: give exactly one/);
	});
});

describe("the last-answer line", () => {
	const record = (toolName: string, details: object, isError = false): LhMessage =>
		({ id: `r_${toolName}`, role: "toolResult", toolCallId: `rec_${toolName}`, toolName, isError, content: [], details }) as never;
	const asked = [call("c1", { ask: written("t1"), next: mcq("t2") })];
	const sent = answer(asked, "c1", FRQ_ANSWER);

	it("says nothing before an answer, then that it is being checked, then the score", () => {
		assert.equal(lastApAnswerOf(asked), null);
		assert.deepEqual(lastApAnswerOf(sent), { state: "checking" });
		const graded = [...sent, record("ap_record_gen", { earned: 2, total: 6 })];
		assert.deepEqual(lastApAnswerOf(graded), { state: "graded", correct: false, points: { earned: 2, total: 6 } });
		// The next question coming up must not wipe the score off.
		assert.deepEqual(lastApAnswerOf([...graded, call("c2", {})]), lastApAnswerOf(graded));
	});

	it("reads a multiple-choice verdict", () => {
		assert.deepEqual(lastApAnswerOf([...sent, record("ap_record_result", { result: "correct" })]), { state: "graded", correct: true });
		assert.deepEqual(lastApAnswerOf([...sent, record("ap_record_result", { result: "dontKnow" })]), { state: "graded", correct: false });
	});

	it("says nothing about a result recorded before the verdict was part of it", () => {
		assert.equal(lastApAnswerOf([...sent, record("ap_record_result", "Recorded: correct" as never)]), null);
	});

	it("keeps checking while a refused recording is retried, and clears once the learner writes", () => {
		assert.deepEqual(lastApAnswerOf([...sent, record("ap_record_gen", { earned: 6, total: 6 }, true)]), { state: "checking" });
		const wrote = { id: "u1", role: "user", content: [{ type: "text", text: "wait" }], timestamp: 0 } as never;
		assert.equal(lastApAnswerOf([...sent, wrote]), null);
	});
});
