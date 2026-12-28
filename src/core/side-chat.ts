/**
 * Side questions: durable clarification threads and the side model's view of
 * the lesson.
 *
 * UI history lives in `ChatRecord.sideChats`; main requests append every
 * thread's newly completed exchanges to native history as immutable marker
 * entries. Published text never changes: later status changes and follow-ups
 * arrive as new entries.
 *
 * This module is the pure half: input validation, thread lookup, and the
 * side model's view of the lesson. The lesson is handed over as a quoted
 * document inside the first user turn, never as the model's own history.
 *
 * SPOILER RULE: an open (answerable, unanswered) question call and the
 * active practice problem appear WITHOUT their hidden half — no answer key,
 * explanation, rubric/scoring guideline or committed solution. Answered
 * questions and concluded problems appear in full. Unknown tools fail closed
 * (their input is never included).
 *
 * Browser-safe: pure logic + types, no node builtins.
 */

import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ChatRecord, SideChatAnchor, SideChatMessage, SideChatThread } from "./contracts/chat.ts";
import type { LhMarkerMessage, LhMessage } from "./native-messages.ts";
import {
	activeProblemOf,
	failedOutputCallIds,
	newMessageId,
	PRACTICE_CONCLUDE_TOOL,
	PRACTICE_PROBLEM_TOOL,
	problemInputForConclude,
	questionCallsOf,
	userFacingTextOf,
} from "./native-messages.ts";
import { activeCompactionOf, keptIndexFor } from "./compaction.ts";
import { parseOptionsIfString } from "./question-core.ts";
import type { QuestionAnswerData } from "./question-core.ts";
import { askedQuestions, callKey } from "./question-ahead.ts";
import { QUESTION_TOOLS } from "./pending.ts";

// ─── delivery to the main tutor (append-only in-entry watermarks) ────────────

/** The state a delivered side reply is in. */
function replyState(message: SideChatMessage): "stopped" | "failed" | "complete" {
	return message.stopped ? "stopped" : message.error !== undefined ? "failed" : "complete";
}

/** Completed exchanges only: a trailing user question whose answer has not
 *  finished generating is not delivered yet. */
function completedSideMessages(thread: SideChatThread): SideChatMessage[] {
	let last = -1;
	for (let i = thread.messages.length - 1; i >= 0; i--) {
		if (thread.messages[i]!.role === "assistant") { last = i; break; }
	}
	return last < 0 ? [] : thread.messages.slice(0, last + 1);
}

/** Delivery watermarks live IN immutable native entries, not in a mutable
 *  UI-thread cutoff. Recording text and its watermark is therefore one atomic
 *  write. Full native history survives compaction, so these stay recoverable. */
function sideDeliveryLedger(messages: readonly LhMessage[]) {
	const delivered = new Map<string, Map<string, SideChatMessage>>();
	const revisions = new Map<string, number>();
	for (const message of messages) {
		if (message.role !== "custom" || message.customType !== "side-question" || !message.details || typeof message.details !== "object") continue;
		const details = message.details as { threadId?: unknown; updates?: unknown };
		if (typeof details.threadId !== "string") continue;
		if (!Array.isArray(details.updates)) continue;
		const thread = delivered.get(details.threadId) ?? new Map<string, SideChatMessage>();
		for (const update of details.updates) {
			if (!update || typeof update !== "object") continue;
			const u = update as Partial<SideChatMessage> & { append?: boolean };
			if (typeof u.id !== "string" || typeof u.text !== "string" || (u.role !== "user" && u.role !== "assistant")) continue;
			const id = u.id;
			const { append, ...entry } = u;
			thread.set(id, { ...entry, id, text: append ? (thread.get(id)?.text ?? "") + entry.text : entry.text } as SideChatMessage);
		}
		delivered.set(details.threadId, thread);
		revisions.set(details.threadId, (revisions.get(details.threadId) ?? 0) + 1);
	}
	return { delivered, revisions };
}

/** Capture only new completed exchanges from all side conversations. No
 *  changes to prior entries, and no delivery entry for an unfinished reply. */
export function sideConversationEntries(
	record: Pick<ChatRecord, "messages" | "sideChats">,
	after: readonly LhMessage[] = record.messages,
): LhMarkerMessage[] {
	const { delivered, revisions } = sideDeliveryLedger(after);
	const present = new Set(after.map((message) => message.id));
	const changes: { threadId: string; message: SideChatMessage; previous?: SideChatMessage }[] = [];
	for (const thread of record.sideChats ?? []) {
		const previous = delivered.get(thread.id);
		for (const message of completedSideMessages(thread)) {
			const old = previous?.get(message.id);
			if (!old || old.text !== message.text || replyState(old) !== replyState(message)) {
				changes.push({ threadId: thread.id, message, previous: old });
			}
		}
	}
	changes.sort((a, b) => (Date.parse(a.message.at) || 0) - (Date.parse(b.message.at) || 0));
	return changes.map(({ threadId, message, previous }) => {
		let revision = (revisions.get(threadId) ?? 0) + 1;
		let id = `exchange_${threadId}_update_${revision}`;
		while (present.has(id)) id = `exchange_${threadId}_update_${++revision}`;
		present.add(id);
		revisions.set(threadId, revision);
		const extendsPrevious = previous !== undefined && message.text.startsWith(previous.text);
		const text = !previous ? message.text : extendsPrevious ? message.text.slice(previous.text.length) : message.text;
		const label = message.role === "user" ? "Learner" : "Helper";
		const kind = !previous ? "" : previous.text === message.text ? " (reply status update)" : extendsPrevious ? " (continued reply)" : " (updated wording of the earlier reply)";
		const quoted = !previous ? (message.quotes ?? []).map((quote) => `Quoted tutor passage:\n${quote}`).join("\n\n") : "";
		const status = message.stopped ? "\n[The learner stopped this helper reply; it is incomplete.]" :
			message.error !== undefined ? "\n[This helper reply failed or was interrupted; any recorded text is incomplete.]" : "";
		return {
			id,
			role: "custom" as const,
			customType: "side-question" as const,
			content: `Recorded learner–helper conversation update\nConversation: ${threadId}\n\n${quoted ? `${quoted}\n\n` : ""}${label}${kind}:\n${text}${status}\n\nEnd of recorded learner–helper conversation update.`,
			// Store only the new suffix in the ledger, not a growing full copy.
			details: { threadId, updates: [{ ...message, text, append: extendsPrevious }] },
			display: false,
			timestamp: Date.parse(message.at) || 0,
		};
	});
}

// ─── limits ──────────────────────────────────────────────────────────────────

/** The longest question the route accepts (characters). */
export const SIDE_QUESTION_MAX_CHARS = 8_000;
/** At most this many attached quotes per question. */
export const SIDE_QUOTES_MAX = 5;
/** Each attached quote / anchor block is clipped to this many characters. */
export const SIDE_QUOTE_MAX_CHARS = 4_000;

// ─── input ───────────────────────────────────────────────────────────────────

export class SideChatInputError extends Error {}

/** One ask: a follow-up in an existing thread, the first question of a new
 *  thread, or a retry of a thread's failed last answer. */
export interface SideAskInput {
	threadId?: string;
	anchor?: SideChatAnchor;
	text?: string;
	quotes?: string[];
	retry?: boolean;
	/** Stable across an uncertain POST retry: never ask twice for one ask. */
	requestId?: string;
}

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function parseSideAnchor(raw: unknown): SideChatAnchor {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new SideChatInputError("anchor must be an object");
	const anchor = raw as Record<string, unknown>;
	if (typeof anchor.messageId !== "string" || !ID_RE.test(anchor.messageId)) {
		throw new SideChatInputError("anchor.messageId is invalid");
	}
	return { messageId: anchor.messageId };
}

/** Parse the ask route's body. Throws SideChatInputError on bad shapes. */
export function parseSideAskInput(raw: unknown): SideAskInput {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new SideChatInputError("The question must be sent as an object.");
	const body = raw as Record<string, unknown>;
	if (body.requestId !== undefined && (typeof body.requestId !== "string" || !ID_RE.test(body.requestId))) {
		throw new SideChatInputError("The request id is not valid.");
	}
	const extra = typeof body.requestId === "string" ? { requestId: body.requestId } : {};
	if (body.retry === true) {
		if (typeof body.threadId !== "string" || !ID_RE.test(body.threadId)) {
			throw new SideChatInputError("Retrying needs an existing side conversation.");
		}
		return { threadId: body.threadId, text: "", quotes: [], retry: true, ...extra };
	}
	const text = typeof body.text === "string" ? body.text.trim() : "";
	if (!text) throw new SideChatInputError("Type a question first.");
	if (text.length > SIDE_QUESTION_MAX_CHARS) {
		throw new SideChatInputError(`Keep a question to ${SIDE_QUESTION_MAX_CHARS} characters or fewer.`);
	}
	const quotesRaw = body.quotes ?? [];
	if (!Array.isArray(quotesRaw) || quotesRaw.some((quote) => typeof quote !== "string")) {
		throw new SideChatInputError("Quoted passages must be a list of text.");
	}
	const quotes = (quotesRaw as string[]).map((quote) => quote.trim()).filter(Boolean);
	if (quotes.length > SIDE_QUOTES_MAX) {
		throw new SideChatInputError(`Attach at most ${SIDE_QUOTES_MAX} quoted passages.`);
	}
	if (body.threadId !== undefined) {
		if (typeof body.threadId !== "string" || !ID_RE.test(body.threadId)) {
			throw new SideChatInputError("The side conversation id is not valid.");
		}
		return {
			threadId: body.threadId,
			text,
			quotes: quotes.map((quote) => clip(quote, SIDE_QUOTE_MAX_CHARS)),
			...extra,
		};
	}
	const anchor = body.anchor === undefined || body.anchor === null ? undefined : parseSideAnchor(body.anchor);
	return {
		...(anchor === undefined ? {} : { anchor }),
		text,
		quotes: quotes.map((quote) => clip(quote, SIDE_QUOTE_MAX_CHARS)),
		...extra,
	};
}

// ─── threads ─────────────────────────────────────────────────────────────────

export function newSideThreadId(): string {
	return `side_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
}

export function newSideThread(anchor: SideChatAnchor | null, at = new Date().toISOString()): SideChatThread {
	return { id: newSideThreadId(), anchor, createdAt: at, messages: [] };
}

export function newSideQuestion(text: string, quotes: readonly string[], at = new Date().toISOString()): SideChatMessage {
	return {
		id: newMessageId(),
		role: "user",
		text,
		...(quotes.length > 0 ? { quotes: [...quotes] } : {}),
		at,
	};
}

/** The anchor must name a real tutor (assistant) message in this record. */
export function anchorPointsAtTutorMessage(messages: readonly LhMessage[], anchor: SideChatAnchor): boolean {
	return messages.some((message) => message.id === anchor.messageId && message.role === "assistant");
}

// ─── the lesson document (the side model's view of the session) ─────────────

/** Tools whose input is deliberately projected by this module. Anything not
 *  listed here fails closed: its input never enters the side model's context. */
const HANDLED_QUESTION_TOOLS = [
	"quiz",
	"probe",
	"explain",
	"recall",
	"ask_user_question",
	"check_point",
	"ap_question",
	"ap_mcq",
	"ap_frq",
	"ap_frq_gen",
] as const;

/** For the guard test: every known question tool must have a handler here. */
export const SIDE_HANDLED_QUESTION_TOOLS: readonly string[] = HANDLED_QUESTION_TOOLS;
/** Practice tools whose hidden solution is projected by this module. */
export const SIDE_HANDLED_PRACTICE_TOOLS: readonly string[] = [PRACTICE_PROBLEM_TOOL, PRACTICE_CONCLUDE_TOOL];

export function handlesSideQuestionTool(tool: string): boolean {
	return (HANDLED_QUESTION_TOOLS as readonly string[]).includes(tool) || SIDE_HANDLED_PRACTICE_TOOLS.includes(tool);
}

function recordOf(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringField(obj: Record<string, unknown> | null, key: string): string {
	const value = obj?.[key];
	return typeof value === "string" ? value.trim() : "";
}

function optionLabels(raw: unknown): string[] {
	const parsed = parseOptionsIfString(raw as string | unknown[] | undefined);
	const list = Array.isArray(parsed) ? parsed : Array.isArray(raw) ? raw : [];
	const labels: string[] = [];
	for (const item of list) {
		if (typeof item === "string" && item.trim()) labels.push(item.trim());
		else {
			const obj = recordOf(item);
			const label = stringField(obj, "label");
			if (label) labels.push(label);
		}
	}
	return labels;
}

function optionList(labels: string[]): string {
	return labels.map((label) => `- ${label}`).join("\n");
}

function questionHeading(tool: string): string {
	switch (tool) {
		case "probe": return "Probe";
		case "recall": return "Recall question";
		case "explain": return "Explain question";
		case "check_point": return "Check question";
		case "ask_user_question": return "Question to the learner";
		case "ap_mcq": return "AP multiple choice";
		case "ap_frq": return "AP free-response question";
		case "ap_frq_gen": return "AP written free-response question";
		default: return "Check question";
	}
}

/** Unwrap a one-ahead wrapper's `ask` only; `next` is never shown yet. */
function shownQuestionInput(tool: string, input: unknown): Record<string, unknown> | null {
	const args = recordOf(input);
	if (!args) return null;
	if (tool === "ap_question") {
		const ask = recordOf(args.ask);
		if (!ask) return null;
		for (const kind of ["mcq", "released", "written"] as const) {
			if (Object.hasOwn(ask, kind)) {
				const inner = recordOf(ask[kind]);
				return inner ? { ...inner, __kind: kind } : null;
			}
		}
		return null;
	}
	if (tool === "check_point" && !Object.hasOwn(args, "question")) {
		const ask = recordOf(args.ask);
		return ask;
	}
	return args;
}

function openQuestionBody(tool: string, input: unknown): string[] | null {
	if (!handlesSideQuestionTool(tool)) return null;
	const args = shownQuestionInput(tool, input);
	if (!args) return null;
	const kind = typeof args.__kind === "string" ? args.__kind : undefined;
	const question = stringField(args, "question");
	const details = stringField(args, "details");
	const lines: string[] = [];
	const addHeader = () => {
		lines.push(`### OPEN question — the learner has not answered it yet (its answer key is hidden from you)`);
	};
	if (tool === "ap_frq" || (tool === "ap_question" && kind === "released")) {
		const questionId = stringField(args, "questionId");
		const questionText = stringField(args, "question");
		if (!questionId && !details && !questionText) return null;
		addHeader();
		if (questionText) lines.push(`**Q:** ${questionText}`);
		if (questionId) lines.push(`**Question id:** ${questionId}`);
		if (details) lines.push(details);
		return lines;
	}
	if (tool === "ap_frq_gen" || (tool === "ap_question" && kind === "written")) {
		const title = stringField(args, "title");
		const stem = stringField(args, "stem");
		if (!title && !stem) return null;
		addHeader();
		if (title) lines.push(`**${title}**`);
		if (stem) lines.push(stem);
		if (details) lines.push(details);
		const parts = Array.isArray(args.parts) ? args.parts : [];
		for (const rawPart of parts) {
			const part = recordOf(rawPart);
			if (!part) continue;
			const label = stringField(part, "label") || "?";
			const prompt = stringField(part, "prompt");
			if (prompt) lines.push(`**(${label})** ${prompt}`);
		}
		return lines;
	}
	if (!question) return null;
	addHeader();
	lines.push(`**Q:** ${question}`);
	if (details) lines.push(details);
	if (tool === "ask_user_question") {
		const options = optionLabels(args.options);
		if (options.length > 0) lines.push(optionList(options));
		const parts = Array.isArray(args.parts) ? args.parts : [];
		for (const rawPart of parts) {
			const part = recordOf(rawPart);
			if (!part) continue;
			const prompt = stringField(part, "prompt");
			const preset = stringField(part, "preset");
			if (prompt) lines.push(`- ${prompt}${preset ? ` (${preset})` : ""}`);
			const partOptions = optionLabels(part.options);
			for (const label of partOptions) lines.push(`  - ${label}`);
			if (Array.isArray(part.chips)) {
				const chips = (part.chips as unknown[]).filter((chip): chip is string => typeof chip === "string" && !!chip.trim());
				if (chips.length > 0) lines.push(`  - suggestions: ${chips.join(", ")}`);
			}
			const minLabel = stringField(part, "minLabel");
			const maxLabel = stringField(part, "maxLabel");
			if (minLabel || maxLabel) lines.push(`  - scale: ${minLabel || "1"} … ${maxLabel || "5"}`);
			if (Array.isArray(part.rows) && part.rows.some((row) => typeof row === "string")) {
				lines.push(`  - rows: ${(part.rows as unknown[]).filter((row): row is string => typeof row === "string").join(", ")}`);
			}
			if (Array.isArray(part.columns)) {
				const columns = (part.columns as unknown[])
					.map((column) => recordOf(column) ? stringField(recordOf(column), "label") : "")
					.filter(Boolean);
				if (columns.length > 0) lines.push(`  - columns: ${columns.join(", ")}`);
			}
		}
	}
	if (tool === "quiz" || tool === "probe" || tool === "ap_mcq" || (tool === "ap_question" && kind === "mcq")) {
		const options = optionLabels(args.options);
		// The dock shuffles these and shows no letters: a letter here would name
		// a different option than the learner sees.
		if (options.length > 0) lines.push(`Options (unlettered, and in a different order on the learner's screen; refer to them by content):\n${optionList(options)}`);
	}
	return lines;
}

function openQuestionMarkdown(tool: string, input: unknown): string | null {
	const lines = openQuestionBody(tool, input);
	return lines ? lines.join("\n\n") : null;
}

function answeredQuestionMarkdown(tool: string, input: unknown, result: ToolResultMessage): string | null {
	if (!handlesSideQuestionTool(tool)) return null;
	const answer = result.details as Partial<QuestionAnswerData> | null | undefined;
	if (!answer || typeof answer !== "object" || typeof answer.questionText !== "string") return null;
	const args = shownQuestionInput(tool, input);
	const kind = typeof args?.__kind === "string" ? args.__kind : undefined;
	const isApMcq = tool === "ap_mcq" || (tool === "ap_question" && kind === "mcq");
	const isApGen = tool === "ap_frq_gen" || (tool === "ap_question" && kind === "written");
	const lines: string[] = [`### ${questionHeading(tool)} (answered)`];
	if (typeof answer.readingThinking === "string" && answer.readingThinking.trim()) {
		lines.push(`*The learner's notes while reading, before this question:* ${answer.readingThinking.trim()}`);
	}
	lines.push(`**Q:** ${answer.questionText}`);
	const details = stringField(args, "details");
	if (details) lines.push(details);
	if (isApGen && args) {
		const title = stringField(args, "title");
		const stem = stringField(args, "stem");
		if (title) lines.push(`**${title}**`);
		if (stem) lines.push(stem);
	}
	if (answer.dismissed) {
		lines.push("The learner skipped this question.");
		return lines.join("\n\n");
	}
	if (Array.isArray(answer.partAnswers) && answer.partAnswers.length > 0) {
		for (const part of answer.partAnswers) {
			const pieces: string[] = [];
			if (part.picks) pieces.push(...part.picks);
			if (part.other) pieces.push(part.other);
			if (part.text) pieces.push(part.text);
			if (part.scale !== undefined) pieces.push(`${part.scale}/5`);
			if (part.cells) for (const cell of part.cells) pieces.push(`${cell.row} / ${cell.column}: ${cell.value}`);
			lines.push(`**${part.prompt}** ${pieces.length > 0 ? pieces.join("; ") : "—"}`);
		}
	}
	if (Array.isArray(answer.parts) && answer.parts.length > 0) {
		for (const part of answer.parts) lines.push(`**(${part.label})** ${part.text.trim() || "—"}`);
	}
	const chosen = new Set((answer.answers ?? []).map((entry) => entry.index));
	const correct = new Set(isApMcq ? [] : answer.correctIndices ?? []);
	if (Array.isArray(answer.options) && answer.options.length > 0) {
		lines.push(
			answer.options.map((option) => {
				const marks: string[] = [];
				if (!isApMcq && answer.kind === "quiz" && correct.has(option.index)) marks.push("correct");
				if (chosen.has(option.index)) marks.push("chosen by the learner");
				return `- ${option.index}. ${option.label}${marks.length > 0 ? ` *(${marks.join(", ")})*` : ""}`;
			}).join("\n"),
		);
	}
	if (answer.other) lines.push(`The learner wrote their own option: "${answer.other}"`);
	if (answer.text) lines.push(`The learner answered: "${answer.text}"`);
	if (answer.dontKnow) lines.push("The learner answered \"I don't know\".");
	if (!isApMcq && tool !== "ap_frq" && tool !== "ap_frq_gen" && answer.kind === "quiz" && !answer.dontKnow && typeof answer.correct === "boolean") {
		lines.push(`Verdict: ${answer.correct ? "correct" : "incorrect"}.`);
	}
	if (typeof answer.confidence === "number") lines.push(`The learner's stated confidence: ${answer.confidence}%.`);
	const thinking = answer.thinking ?? answer.note;
	if (typeof thinking === "string" && thinking.trim()) lines.push(`*The learner's notes:* ${thinking.trim()}`);
	if (!isApMcq) {
		if (answer.explanation) lines.push(`**Explanation shown to the learner:** ${answer.explanation}`);
		if (answer.committed && tool !== "check_point") lines.push(`**The teacher's committed answer, shown to the learner:** ${answer.committed}`);
	}
	const photos = Array.isArray(answer.photos) ? answer.photos.length : 0;
	for (let i = 0; i < photos; i++) lines.push("Photo attached");
	return lines.join("\n\n");
}

function problemStatement(input: unknown): string {
	return stringField(recordOf(input), "statement");
}

function openProblemMarkdown(input: unknown): string | null {
	const statement = problemStatement(input);
	return statement ? `### OPEN problem — the learner is working on it now (its solution is hidden from you)\n\n${statement}` : null;
}

function problemMarkdown(input: unknown): string | null {
	const statement = problemStatement(input);
	return statement ? `### Problem\n\n${statement}` : null;
}

function concludedMarkdown(messages: readonly LhMessage[], input: unknown, result: ToolResultMessage): string | null {
	const args = recordOf(input);
	if (!args) return null;
	const outcome = stringField(args, "outcome");
	const verdict = stringField(args, "verdict");
	if (outcome === "dismissed") return "### Concluded\n\nThe learner skipped this problem.";
	const label = outcome ? `**${outcome.charAt(0).toUpperCase()}${outcome.slice(1)}.**` : "**Concluded.**";
	const lines = [verdict ? `${label} ${verdict}` : label];
	const solution = problemInputForConclude(messages, result.toolCallId)?.modelSolution;
	if (typeof solution === "string" && solution.trim()) {
		lines.push(`**Model solution revealed to the learner:**\n\n${solution.trim()}`);
	}
	return `### Concluded\n\n${lines.join("\n\n")}`;
}

/** The shared spoiler-safe lesson projection. */
function projectSideChatLesson(messages: readonly LhMessage[], conservativeCut = false) {
	const blocks: { index: number; text: string; assessment?: boolean }[] = [];
	const add = (index: number, text: string, assessment = false) => { blocks.push({ index, text, assessment }); };
	let start = 0;
	const marker = activeCompactionOf(messages);
	if (marker) {
		const kept = keptIndexFor(messages, marker);
		if (kept >= 0 || conservativeCut) {
			start = kept >= 0 ? kept : messages.indexOf(marker) + 1;
			// A model-private summary may contain the open assessment's key.
			add(-1, "### Earlier session history\n\nEarlier history is omitted after compaction; its private summary is not supplied to the helper.");
		}
	}

	// Pair every result with its preceding call occurrence (not a later reuse).
	const calls = new Map<string, { name: string; args: unknown; shown?: { tool: string; input: unknown } }>();
	const resultCall = new Map<ToolResultMessage, { name: string; args: unknown; shown?: { tool: string; input: unknown } }>();
	const { asked } = askedQuestions(messages);
	const questionToolSet = new Set<string>(QUESTION_TOOLS);
	for (const m of messages) {
		if (m.role === "assistant") {
			for (const [contentIndex, block] of m.content.entries()) {
				if (block.type !== "toolCall") continue;
				const shown = asked.get(callKey(m.id, contentIndex));
				calls.set(block.id, { name: block.name, args: block.arguments, ...(shown ? { shown } : {}) });
			}
		} else if (m.role === "toolResult" && !m.isError && (questionToolSet.has(m.toolName) || m.toolName === PRACTICE_PROBLEM_TOOL || m.toolName === PRACTICE_CONCLUDE_TOOL)) {
			const call = calls.get(m.toolCallId);
			if (call && call.name === m.toolName) resultCall.set(m, call);
		}
	}

	const activeProblem = activeProblemOf(messages);
	const failedOutputs = failedOutputCallIds(messages);
	const openQuestions = new Map<string, { tool: string; input: unknown }>();
	for (const call of questionCallsOf(messages)) {
		if (call.status !== "answerable") continue;
		openQuestions.set(JSON.stringify([call.messageId, call.contentIndex, call.toolCallId]), { tool: call.tool, input: call.input });
	}

	const renderAssistantQuestion = (message: LhMessage, source: number) => {
		if (message.role !== "assistant") return;
		for (const [contentIndex, block] of message.content.entries()) {
			if (block.type !== "toolCall") continue;
			const open = openQuestions.get(JSON.stringify([message.id, contentIndex, block.id]));
			if (!open) continue;
			const md = openQuestionMarkdown(open.tool, open.input);
			if (md) add(source, md, true);
		}
	};

	// An assessment can outlive the retained tail: keep its visible question or
	// statement without recovering the private summary or answer key.
	for (const [source, m] of messages.slice(0, start).entries()) {
		renderAssistantQuestion(m, source);
		if (m.role === "toolResult" && m.toolCallId === activeProblem?.toolCallId) {
			const call = calls.get(m.toolCallId);
			const message = openProblemMarkdown(call?.args);
			if (message) add(source, message, true);
		}
	}

	for (const [offset, m] of messages.slice(start).entries()) {
		const source = start + offset;
		if (m.role === "user") {
			for (const text of userFacingTextOf(m.content)) add(source, `### Learner\n\n${text.trim()}`);
		} else if (m.role === "assistant") {
			for (const text of userFacingTextOf(m.content, failedOutputs)) add(source, `### Teacher\n\n${text.trim()}`);
			renderAssistantQuestion(m, source);
		} else if (m.role === "toolResult") {
			const call = resultCall.get(m);
			if (!call) continue;
			if (call.name === PRACTICE_PROBLEM_TOOL) {
				const active = m.toolCallId === activeProblem?.toolCallId;
				const md = active ? openProblemMarkdown(call.args) : problemMarkdown(call.args);
				if (md) add(source, md, active);
				continue;
			}
			if (call.name === PRACTICE_CONCLUDE_TOOL) {
				const md = concludedMarkdown(messages, call.args, m);
				if (md) add(source, md);
				continue;
			}
			if (questionToolSet.has(call.name)) {
				const shown = call.shown;
				const tool = shown?.tool ?? call.name;
				const input = shown ? shown.input : call.args;
				const md = answeredQuestionMarkdown(tool, input, m);
				if (md) add(source, md);
			}
		} else if (m.role === "custom") {
			const marker = m as LhMarkerMessage;
			if (marker.customType === "practice-thinking") {
				const text = (marker.details as { text?: unknown } | null)?.text;
				if (typeof text === "string" && text.trim()) add(source, `### Learner (notes on the problem)\n\n${text.trim()}`);
			} else if (marker.customType === "problem-dismissed") {
				add(source, "### Dismissed\n\nThe learner dismissed the problem.");
			}
			// side-question and other markers are deliberately ignored.
		}
	}
	return { start, blocks };
}

export function sideChatLessonDocument(messages: readonly LhMessage[]): string {
	return projectSideChatLesson(messages).blocks.map((block) => block.text).join("\n\n");
}

/** The tutor prose of the anchored message, used as the side question's
 *  passage context. Null when the anchor is absent or names no tutor prose. */
export function sideAnchorText(messages: readonly LhMessage[], anchor: SideChatAnchor | null): string | null {
	if (!anchor) return null;
	const message = messages.find((m) => m.id === anchor.messageId);
	if (!message || message.role !== "assistant") return null;
	const text = userFacingTextOf((message as AssistantMessage).content, failedOutputCallIds(messages)).join("\n\n").trim();
	return text ? clip(text, SIDE_QUOTE_MAX_CHARS) : null;
}

// ─── the model turns ─────────────────────────────────────────────────────────

/** One text turn for the side model. */
export interface SideModelTurn {
	role: "user" | "assistant";
	text: string;
}

function quoteBlocks(quotes: readonly string[] | undefined): string {
	return (quotes ?? []).map((quote) => `<quote>\n${quote}\n</quote>`).join("\n\n");
}

export function sideQuestionText(message: SideChatMessage): string {
	const quotes = quoteBlocks(message.quotes);
	return [quotes ? `The learner highlighted:\n\n${quotes}` : "", `Side question: ${message.text}`].filter(Boolean).join("\n\n");
}

export function sideAnchorContext(anchorText: string): string {
	return `The learner opened this side question on the following passage of the lesson:\n\n<passage>\n${anchorText}\n</passage>`;
}

export function sideInitialContext(thread: SideChatThread, lessonDocument: string, anchorText?: string | null): string {
	return [
		`<lesson>\n${lessonDocument || "(The session has no teaching content yet.)"}\n</lesson>`,
		...(anchorText ? [sideAnchorContext(anchorText)] : []),
	].join("\n\n");
}

/** The full turn list for answering the thread's LAST (unanswered) user
 *  message. The lesson document and the anchor passage ride the first user
 *  turn; earlier answers replay as assistant turns. */
export function sideChatModelTurns(thread: SideChatThread, lessonDocument: string, anchorText?: string | null): SideModelTurn[] {
	const turns: SideModelTurn[] = [];
	thread.messages.forEach((message, i) => {
		if (message.role === "user") {
			const parts: string[] = [];
			if (i === 0) parts.push(sideInitialContext(thread, lessonDocument, anchorText));
			parts.push(sideQuestionText(message));
			turns.push({ role: "user", text: parts.join("\n\n") });
		} else {
			const notes: string[] = [];
			if (message.stopped) notes.push("(The learner stopped this answer here.)");
			if (message.error) notes.push("(This answer failed before it finished.)");
			const text = [message.text.trim(), ...notes].filter(Boolean).join("\n\n");
			turns.push({ role: "assistant", text: text || "(No answer was produced.)" });
		}
	});
	return turns;
}

/** Does the thread end in a question still waiting for an answer? */
export function sideThreadAwaitsAnswer(thread: SideChatThread): boolean {
	return thread.messages.at(-1)?.role === "user";
}
