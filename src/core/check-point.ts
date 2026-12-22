/**
 * TEST PREP'S QUESTION PIPELINE: every `check_point` call shows one question
 * and carries the one after it, so the learner reads the next question the
 * moment they answer while the tutor grades and writes the one after that.
 *
 *   ask   the question this call shows. Left out when one is already waiting.
 *   next  the question written ahead; the following call shows it.
 *
 * WHICH question a call shows therefore depends on the calls before it. This
 * fold is the only place that decides it: the dock, the answered card, the
 * answer handed to the model and the tool's own checks all read it. Records
 * from before the pipeline carry one question directly in the arguments.
 */

import { Type } from "typebox";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";

import { healEncodedArguments } from "./argument-heal.ts";
import type { LhMessage } from "./native-messages.ts";
import type { PendingQuestion } from "./pending.ts";
import { explainInputBase } from "./question-core.ts";

export const CHECK_POINT_TOOL = "check_point";

export const checkPointQuestionObject = Type.Object({
	pointId: Type.String({
		description:
			"REQUIRED — the plan point this question checks, exactly as it appears in test_progress. " +
			"Validated against the confirmed plan; an unknown id is rejected.",
	}),
	itemId: Type.String({
		description:
			"REQUIRED — the ONE open checklist item this question checks, an id from test_progress. One question checks one item.",
	}),
	question: Type.String({
		description:
			"The single question to ask, in one part: no (a)/(b) parts, no Part 1/Part 2, no numbered list of cases to " +
			"answer each. A multiple-choice question letters its options A, B, C, D; a calculation asks for one result.",
	}),
	correctAnswer: Type.String({
		description:
			"REQUIRED. The full correct answer in your own words, reasoning included — COMMITTED before the learner " +
			"ever sees the question. The commitment is immutable: when his answer returns, grade it strictly against this " +
			"text — never revise the commitment after seeing his words, and never mark a wrong answer right to be kind. " +
			"The committed answer is NEVER shown to the learner: he sees only a ✓ verdict when right, or your " +
			"explanation when wrong.",
	}),
	details: explainInputBase.properties.details,
});

export const checkPointInputObject = Type.Object({
	ask: Type.Optional(
		Type.Object(checkPointQuestionObject.properties, {
			description:
				"The question to show now. Pass it only when no question is waiting: the first question of a sitting, or " +
				"when the waiting one can no longer be asked. Otherwise leave it out and the waiting question is shown.",
		}),
	),
	next: Type.Optional(
		Type.Object(checkPointQuestionObject.properties, {
			description:
				"The question after the one shown now, on a DIFFERENT open item. The learner sees it the moment they answer " +
				"the current one. Always pass it while another item is open; leave it out only when none is left.",
		}),
	),
});

/** The question one `check_point` call shows. */
export interface AskedCheckPoint {
	/** Question-shaped arguments; undefined when the call shows nothing usable. */
	input: unknown;
	/** The earlier call that wrote it ahead; absent when this call asked it. */
	writtenBy?: string;
}

interface WaitingCheckPoint {
	input: unknown;
	writtenBy: string;
	messageId: string;
	contentIndex: number;
}

export interface CheckPointFold {
	/** `messageId:contentIndex` of each call → the question it shows. */
	asked: Map<string, AskedCheckPoint>;
	/** The question written ahead by the last posed call, not shown yet. */
	waiting: WaitingCheckPoint | null;
	/** The learner's result for the last posed call, with the question it answers. */
	answered: { input: unknown; dismissed: boolean; at: number; index: number } | null;
}

export function checkPointKey(messageId: string, contentIndex: number): string {
	return `${messageId}:${contentIndex}`;
}

function callQuestions(args: unknown): { ask?: unknown; next?: unknown } {
	if (typeof args !== "object" || args === null) return {};
	if ("question" in args) return { ask: args };
	return healEncodedArguments(args, checkPointInputObject) as { ask?: unknown; next?: unknown };
}

/** @param before the id of a call to leave out: the one being checked. */
export function checkPointQuestions(messages: readonly LhMessage[], before?: string): CheckPointFold {
	const rejected = new Set<string>();
	for (const m of messages) {
		if (m.role === "toolResult" && m.toolName === CHECK_POINT_TOOL && m.isError) rejected.add(m.toolCallId);
	}
	const fold: CheckPointFold = { asked: new Map(), waiting: null, answered: null };
	let posed: { id: string; input: unknown } | null = null;
	for (const [index, m] of messages.entries()) {
		if (m.role === "toolResult") {
			const result = m as ToolResultMessage & { details?: { dismissed?: boolean } | null };
			// The "question posed" acknowledgement carries no details: not an answer.
			if (posed === null || result.toolCallId !== posed.id || result.isError || result.details == null) continue;
			fold.answered = { input: posed.input, dismissed: result.details.dismissed === true, at: result.timestamp, index };
			continue;
		}
		if (m.role !== "assistant") continue;
		const assistant = m as AssistantMessage & { id: string };
		const failed = assistant.stopReason === "error" || assistant.stopReason === "aborted";
		for (const [contentIndex, block] of assistant.content.entries()) {
			if (block.type !== "toolCall" || block.name !== CHECK_POINT_TOOL || block.id === before) continue;
			const { ask, next } = callQuestions(block.arguments);
			const shown: AskedCheckPoint = ask !== undefined
				? { input: ask }
				: { input: fold.waiting?.input, ...(fold.waiting ? { writtenBy: fold.waiting.writtenBy } : {}) };
			fold.asked.set(checkPointKey(assistant.id, contentIndex), shown);
			// A refused or failed call showed nothing, and one still being written
			// has not yet: whatever was waiting still is, so its card stays put.
			if (failed || assistant.stopReason === "pending" || rejected.has(block.id)) continue;
			posed = { id: block.id, input: shown.input };
			fold.answered = null;
			fold.waiting = next === undefined
				? null
				: { input: next, writtenBy: block.id, messageId: assistant.id, contentIndex };
		}
	}
	return fold;
}

/** The dock and draft identity of a question written ahead: the same before
 *  and after the call that shows it lands, so a half-typed answer stays. */
export function writtenAheadKey(writtenBy: string): string {
	return `next:${writtenBy}`;
}

/**
 * The question to show while the tutor grades the last answer. Null unless
 * the learner has just answered: a message typed since then may change the
 * plan, and a skip removes the waiting question along with its point.
 */
export function upcomingQuestionOf(messages: readonly LhMessage[], before?: string): PendingQuestion | null {
	const { waiting, answered } = checkPointQuestions(messages, before);
	if (!waiting || !answered) return null;
	if (messages.slice(answered.index + 1).some((m) => m.role === "user")) return null;
	const pointOf = (input: unknown) => (input as { pointId?: unknown } | null | undefined)?.pointId;
	if (answered.dismissed && pointOf(answered.input) === pointOf(waiting.input)) return null;
	return {
		toolCallId: waiting.writtenBy,
		tool: CHECK_POINT_TOOL,
		input: waiting.input,
		messageId: waiting.messageId,
		contentIndex: waiting.contentIndex,
		key: writtenAheadKey(waiting.writtenBy),
	};
}
