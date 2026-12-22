/**
 * Test prep shows its questions one ahead: a `check_point` call carries the
 * question after the one it shows, and the learner sees that question the
 * moment they answer. These pin which question every reader believes is on
 * screen, because a mismatch grades an answer against the wrong commitment.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { upcomingQuestionOf } from "../src/core/question-ahead.ts";
import { inputAppends } from "../src/core/input-events.ts";
import { danglingQuestionOf, newUserMessage, pendingQuestionOf, type LhMessage } from "../src/core/native-messages.ts";
import { projectView } from "../src/core/view.ts";

const q = (n: number, pointId = `p${n}`) => ({ pointId, itemId: `i${n}`, question: `Question ${n}?`, correctAnswer: `Answer ${n}.` });
const call = (id: string, args: unknown, stopReason = "toolUse"): LhMessage =>
	({ id: `m_${id}`, role: "assistant", stopReason, content: [{ type: "toolCall", id, name: "check_point", arguments: args }] }) as never;
const refused = (id: string): LhMessage =>
	({ id: `r_${id}`, role: "toolResult", toolCallId: id, toolName: "check_point", isError: true, content: [], details: { problems: ["no"] }, timestamp: 1 }) as never;
const answer = (messages: LhMessage[], toolCallId: string, extra: object = {}) => [
	...messages,
	...inputAppends({ messages }, { type: "answer", toolCallId, answer: { kind: "explain", text: "mine", questionText: "x", ...extra } as never }),
];
const questionOf = (input: unknown) => (input as { question?: string } | undefined)?.question;

describe("which question a check_point call shows", () => {
	const first = [call("c1", { ask: q(1), next: q(2) })];
	const answered = answer(first, "c1");
	const second = [...answered, call("c2", { next: q(3) })];

	it("shows `ask`, then what the previous call wrote ahead", () => {
		assert.equal(questionOf(pendingQuestionOf(first)!.input), "Question 1?");
		assert.equal(questionOf(pendingQuestionOf(second)!.input), "Question 2?");
		assert.equal(questionOf(danglingQuestionOf(second)!.input), "Question 2?", "the server agrees with the screen");
	});

	it("shows the next question as soon as the answer is in, under the key it keeps", () => {
		assert.equal(upcomingQuestionOf(first), null, "not before the answer");
		const upcoming = upcomingQuestionOf(answered)!;
		assert.equal(questionOf(upcoming.input), "Question 2?");
		assert.equal(upcoming.key, pendingQuestionOf(second)!.key, "a half-typed answer survives the hand-over");
		assert.equal(upcomingQuestionOf(second), null);
	});

	it("tells the model which question an answer belongs to when an earlier call wrote it", () => {
		const text = (messages: LhMessage[]) => (messages.at(-1) as { content: Array<{ text: string }> }).content[0]!.text;
		assert.doesNotMatch(text(answered), /wrote ahead/, "its own call already carries question 1");
		const later = text(answer(second, "c2"));
		assert.match(later, /wrote ahead/);
		assert.match(later, /Question 2\?/);
		assert.match(later, /Answer 2\./);
		assert.doesNotMatch(later, /Question 3/);
	});

	it("puts the question that was on screen on its answered card", () => {
		const inputs = projectView(answer(second, "c2")).flatMap((m) => m.parts).filter((p) => p.type === "tool-check_point").map((p) => questionOf(p.input));
		assert.deepEqual(inputs, ["Question 1?", "Question 2?"]);
	});

	it("keeps the waiting question through a refused or failed call", () => {
		for (const bad of [[call("bad", { next: q(9) }), refused("bad")], [call("bad", { next: q(9) }, "error")]]) {
			const retried = [...answered, ...bad, call("c2", { next: q(3) })];
			assert.equal(questionOf(pendingQuestionOf(retried)!.input), "Question 2?");
			assert.equal(questionOf(upcomingQuestionOf([...answered, ...bad])!.input), "Question 2?");
		}
	});

	it("keeps the waiting question on screen while the next call is still being written", () => {
		for (const args of [{}, { next: q(3) }]) {
			const writing = [...answered, call("c2", args, "pending")];
			assert.equal(upcomingQuestionOf(writing)!.key, pendingQuestionOf(second)!.key);
		}
	});

	it("reads a call saved before questions were written ahead", () => {
		assert.equal(questionOf(pendingQuestionOf([call("old", q(7))])!.input), "Question 7?");
		assert.equal(upcomingQuestionOf(answer([call("old", q(7))], "old")), null);
	});

	it("shows nothing ahead after a message, or when a skip removed the waiting question's point", () => {
		assert.equal(upcomingQuestionOf([...answered, newUserMessage("change the plan")]), null);
		const samePoint = answer([call("c1", { ask: q(1, "p"), next: q(2, "p") })], "c1", { dismissed: true });
		assert.equal(upcomingQuestionOf(samePoint), null);
		assert.equal(questionOf(upcomingQuestionOf(answer(first, "c1", { dismissed: true }))!.input), "Question 2?");
	});
});
