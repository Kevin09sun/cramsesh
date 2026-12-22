/**
 * QUESTIONS ONE AHEAD (test prep and AP practice): every question call shows
 * one question and carries the one after it, so the learner reads the next
 * question the moment they answer while the tutor grades and writes the one
 * after that.
 *
 *   ask   the question this call shows. Left out when one is already waiting.
 *   next  the question written ahead; the following call shows it.
 *
 * WHICH question a call shows therefore depends on the calls before it. This
 * fold is the only place that decides it: the dock, the answered card, the
 * answer handed to the model and the tools' own checks all read it.
 *
 * AP practice mixes three kinds of question through one tool, so the fold
 * also names the KIND each call shows, by the tool name records from before
 * the pipeline used for it (ap_mcq, ap_frq, ap_frq_gen). Those older records,
 * and older check_point calls, carry one question directly in the arguments.
 */

import { Type } from "typebox";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";

import { healEncodedArguments } from "./argument-heal.ts";
import type { LhMessage } from "./native-messages.ts";
import type { PendingQuestion } from "./pending.ts";
import { apFrqGenInputObject, apFrqInputObject, apMcqInputObject, explainInputBase } from "./question-core.ts";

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

// ─── AP practice: one tool, three kinds of question ─────────────────────────

export const AP_QUESTION_TOOL = "ap_question";

/** Each kind's field in an `ap_question` → the name its question goes by
 *  everywhere else: the dock, the cards, the answer record. */
const AP_KINDS = { mcq: "ap_mcq", released: "ap_frq", written: "ap_frq_gen" } as const;

const KIND_SCHEMAS = { mcq: apMcqInputObject, released: apFrqInputObject, written: apFrqGenInputObject };

export const apQuestionObject = Type.Object({
	mcq: Type.Optional(
		Type.Object(apMcqInputObject.properties, { description: "A multiple-choice question you write, on one topic." }),
	),
	released: Type.Optional(
		Type.Object(apFrqInputObject.properties, { description: "A released free-response question, by its id." }),
	),
	written: Type.Optional(
		Type.Object(apFrqGenInputObject.properties, { description: "A free-response question you write." }),
	),
});

export const apQuestionInputObject = Type.Object({
	ask: Type.Optional(
		Type.Object(apQuestionObject.properties, {
			description:
				"The question to show now: exactly one of `mcq`, `released` or `written`. Pass it only when no question is " +
				"waiting: the first question of a sitting, or when the waiting one can no longer be asked. Otherwise leave it " +
				"out and the waiting question is shown.",
		}),
	),
	next: Type.Optional(
		Type.Object(apQuestionObject.properties, {
			description:
				"The question after the one shown now: exactly one of `mcq`, `released` or `written`. The learner sees it the " +
				"moment they answer the current one. Always pass it while another topic is open; leave it out only when none is left.",
		}),
	),
});

/** The argument heal at every level the tool nests its questions. */
export function healApQuestionArguments(args: unknown): unknown {
	const healed = healEncodedArguments(args, apQuestionInputObject);
	if (typeof healed !== "object" || healed === null || Array.isArray(healed)) return healed;
	const out: Record<string, unknown> = { ...healed };
	for (const slot of ["ask", "next"]) {
		const question = healEncodedArguments(out[slot], apQuestionObject);
		if (typeof question !== "object" || question === null || Array.isArray(question)) continue;
		out[slot] = Object.fromEntries(
			Object.entries(question).map(([kind, input]) => [
				kind,
				healEncodedArguments(input, KIND_SCHEMAS[kind as keyof typeof KIND_SCHEMAS] ?? {}),
			]),
		);
	}
	return out;
}

/** The one question inside an `ask` or `next`; undefined when it holds none, or several. */
export function apQuestionOf(value: unknown): AskedQuestion | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const kinds = (Object.keys(AP_KINDS) as (keyof typeof AP_KINDS)[]).filter(
		(kind) => (value as Record<string, unknown>)[kind] !== undefined,
	);
	return kinds.length === 1
		? { tool: AP_KINDS[kinds[0]!], input: (value as Record<string, unknown>)[kinds[0]!] }
		: undefined;
}

// ─── the fold ───────────────────────────────────────────────────────────────

/** The question one call shows. */
export interface AskedQuestion {
	/** What kind of question it is, as a question-tool name. */
	tool: string;
	/** Question-shaped arguments; undefined when the call shows nothing usable. */
	input: unknown;
	/** The earlier call that wrote it ahead; absent when this call asked it. */
	writtenBy?: string;
}

interface WaitingQuestion extends AskedQuestion {
	writtenBy: string;
	messageId: string;
	contentIndex: number;
}

export interface QuestionFold {
	/** `messageId:contentIndex` of each call → the question it shows. */
	asked: Map<string, AskedQuestion>;
	/** The question written ahead by the last posed call, not shown yet. */
	waiting: WaitingQuestion | null;
	/** The learner's result for the last posed call, with the question it
	 *  answers. Null again once they have said something else since. */
	answered: (AskedQuestion & { toolCallId: string; dismissed: boolean; at: number; details: unknown }) | null;
}

export function callKey(messageId: string, contentIndex: number): string {
	return `${messageId}:${contentIndex}`;
}

/** The questions in one call's arguments; null when the call asks none. */
function callQuestions(name: string, args: unknown): { ask?: AskedQuestion; next?: AskedQuestion } | null {
	const ahead = name === CHECK_POINT_TOOL || name === AP_QUESTION_TOOL;
	if (!ahead) return (Object.values(AP_KINDS) as string[]).includes(name) ? { ask: { tool: name, input: args } } : null;
	if (typeof args !== "object" || args === null) return {};
	if (name === CHECK_POINT_TOOL && "question" in args) return { ask: { tool: name, input: args } };
	const checks = name === CHECK_POINT_TOOL;
	const { ask, next } = (checks ? healEncodedArguments(args, checkPointInputObject) : healApQuestionArguments(args)) as {
		ask?: unknown;
		next?: unknown;
	};
	const read = (raw: unknown): AskedQuestion =>
		checks ? { tool: name, input: raw } : (apQuestionOf(raw) ?? { tool: name, input: undefined });
	return { ...(ask === undefined ? {} : { ask: read(ask) }), ...(next === undefined ? {} : { next: read(next) }) };
}

/** @param before the id of a call to leave out: the one being checked. */
export function askedQuestions(messages: readonly LhMessage[], before?: string): QuestionFold {
	const rejected = new Set<string>();
	for (const m of messages) {
		if (m.role === "toolResult" && m.isError) rejected.add(m.toolCallId);
	}
	const fold: QuestionFold = { asked: new Map(), waiting: null, answered: null };
	let posed: (AskedQuestion & { toolCallId: string }) | null = null;
	for (const m of messages) {
		if (m.role === "user") fold.answered = null;
		if (m.role === "toolResult") {
			const result = m as ToolResultMessage & { details?: { dismissed?: boolean } | null };
			// The "question posed" acknowledgement carries no details: not an answer.
			if (posed === null || result.toolCallId !== posed.toolCallId || result.isError || result.details == null) continue;
			fold.answered = { ...posed, dismissed: result.details.dismissed === true, at: result.timestamp, details: result.details };
			continue;
		}
		// Content saved as plain text holds no call.
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		const assistant = m as AssistantMessage & { id: string };
		const failed = assistant.stopReason === "error" || assistant.stopReason === "aborted";
		for (const [contentIndex, block] of assistant.content.entries()) {
			if (block.type !== "toolCall" || block.id === before) continue;
			const questions = callQuestions(block.name, block.arguments);
			if (questions === null) continue;
			const { ask, next } = questions;
			const waiting: AskedQuestion | null = fold.waiting && {
				tool: fold.waiting.tool, input: fold.waiting.input, writtenBy: fold.waiting.writtenBy,
			};
			const shown = ask ?? waiting ?? { tool: block.name, input: undefined };
			fold.asked.set(callKey(assistant.id, contentIndex), shown);
			// A refused or failed call showed nothing, and one still being written
			// has not yet: whatever was waiting still is, so its card stays put.
			if (failed || assistant.stopReason === "pending" || rejected.has(block.id)) continue;
			posed = { ...shown, toolCallId: block.id };
			fold.answered = null;
			fold.waiting = next === undefined
				? null
				: { ...next, writtenBy: block.id, messageId: assistant.id, contentIndex };
		}
	}
	return fold;
}

/** The dock and draft identity of a question written ahead: the same before
 *  and after the call that shows it lands, so a half-typed answer stays. */
export function writtenAheadKey(writtenBy: string): string {
	return `next:${writtenBy}`;
}

export function isWrittenAheadKey(key: string): boolean {
	return key.startsWith("next:");
}

/**
 * The question to show while the tutor grades the last answer. Null unless
 * the learner has just answered: a message typed since then may change the
 * plan, and a skip removes the waiting question along with its point. (An AP
 * question has no point to remove: skipping one runs no turn to wait out.)
 */
export function upcomingQuestionOf(messages: readonly LhMessage[], before?: string): PendingQuestion | null {
	const { waiting, answered } = askedQuestions(messages, before);
	if (!waiting || !answered) return null;
	const pointOf = (input: unknown) => (input as { pointId?: unknown } | null | undefined)?.pointId;
	if (answered.dismissed && pointOf(answered.input) === pointOf(waiting.input)) return null;
	return {
		toolCallId: waiting.writtenBy,
		tool: waiting.tool,
		input: waiting.input,
		messageId: waiting.messageId,
		contentIndex: waiting.contentIndex,
		key: writtenAheadKey(waiting.writtenBy),
	};
}

/** How the learner's last answer in an AP sitting went, as far as it is known. */
export type LastApAnswer =
	| { state: "checking" }
	| { state: "graded"; correct: boolean; points?: { earned: number; total: number } };

const AP_RECORDING_TOOLS = ["ap_record_result", "ap_record_frq", "ap_record_gen"];

/** Read from the record, like the cards that show the whole verdict. Null when
 *  there is no answer, or the learner has said something else since. */
export function lastApAnswerOf(messages: readonly LhMessage[]): LastApAnswer | null {
	let last: LastApAnswer | null = null;
	const questions = new Set<string>();
	for (const m of messages) {
		if (m.role === "user") last = null;
		if (m.role === "assistant" && Array.isArray(m.content)) {
			for (const block of m.content) {
				if (block.type === "toolCall" && callQuestions(block.name, block.arguments) !== null) questions.add(block.id);
			}
		}
		if (m.role !== "toolResult" || m.isError || m.details == null) continue;
		if (questions.has(m.toolCallId)) {
			last = (m.details as { dismissed?: boolean }).dismissed === true ? null : { state: "checking" };
		} else if (last !== null && AP_RECORDING_TOOLS.includes(m.toolName)) {
			const { result, earned, total } = m.details as { result?: unknown; earned?: unknown; total?: unknown };
			if (typeof earned === "number" && typeof total === "number") {
				last = { state: "graded", correct: earned === total, points: { earned, total } };
			} else {
				// Results recorded before the verdict was part of them say nothing here.
				last = typeof result === "string" ? { state: "graded", correct: result === "correct" } : null;
			}
		}
	}
	return last;
}
