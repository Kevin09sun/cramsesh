/**
 * Session → markdown — the ONE formatting engine (owner ruling 2026-09-27).
 *
 * The extractor's view of a teaching session and the future user-facing
 * session export share this engine: a session is rendered as clean,
 * readable markdown — speaker headers, quiz/check-in blocks, tool notes —
 * with optional message-id anchors. Since the submit-schema slim
 * (2026-09-28) propositions no longer report message ids — the extractor
 * renders anchorless and provenance is chat-level — so the anchors today
 * serve only the future user-facing export; `anchors: false` mints the
 * same document without them.
 *
 * Pure core: native messages in (LhMessage), string out. Content parity
 * with the coverage line builder (core/coverage.ts messageViewLines) is
 * deliberate — every message that produces view lines produces a markdown
 * block, in the same order — but the formats are SEPARATE by design
 * (2026-09-27): coverage fingerprints hash the line format and stay stable
 * (no mass re-extraction when presentation changes); markdown is
 * presentation. A failed tool call renders nothing (retry context, not
 * learning evidence); custom markers are invisible, same as the view.
 */

import type { RecordedVerdict } from "./test-prep.ts";
import type { LhMessage } from "./native-messages.ts";
import {
	failedOutputCallIds,
	PRACTICE_CONCLUDE_TOOL,
	PRACTICE_PROBLEM_TOOL,
	problemInputForConclude,
	SEND_TO_USER_TOOL,
	userFacingTextOf,
} from "./native-messages.ts";
import { AP_QUESTION_TOOL, askedQuestions, callKey } from "./question-ahead.ts";
import type { QuestionAnswerData } from "./question-core.ts";
import type { ToolResultMessage } from "@earendil-works/pi-ai";

/** The practice join context (owner-approved, 2026-10-06 export round):
 *  practice tool RESULTS are acks — the statement, outcome, and verdict
 *  all live in the assistant's call arguments, and the model solution
 *  commits at POSE time. The markdown blocks join them the same way the
 *  view seam folds cards (clean-only: a refused pose's result is errored
 *  and renders nothing before this join is ever reached). */
export interface MarkdownContext {
	messages: ReadonlyArray<LhMessage>;
	/** toolCallId → the call part's name + arguments; for a question, the kind
	 *  it shows and that question, which an earlier call may have written. */
	calls: Map<string, { name: string; args: Record<string, unknown> | undefined }>;
	failedOutputCalls?: ReadonlySet<string>;
}

function markdownContext(messages: ReadonlyArray<LhMessage>): MarkdownContext {
	const calls: MarkdownContext["calls"] = new Map();
	const { asked } = askedQuestions(messages);
	for (const message of messages) {
		if ((message as { role?: string }).role !== "assistant") continue;
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const [contentIndex, part] of content.entries()) {
			const block = part as { type?: string; id?: string; name?: string; arguments?: unknown };
			if (block.type === "toolCall" && typeof block.id === "string") {
				const shown = asked.get(callKey(message.id, contentIndex));
				calls.set(block.id, {
					name: shown?.tool ?? (typeof block.name === "string" ? block.name : ""),
					args: ((shown ? shown.input : block.arguments) ?? undefined) as Record<string, unknown> | undefined,
				});
			}
		}
	}
	return { messages, calls, failedOutputCalls: failedOutputCallIds(messages) };
}

/** solvedWithHints → "Solved with hints" — the outcome enum reads as prose. */
function outcomeLabel(outcome: string): string {
	const spaced = outcome.replace(/([a-z])([A-Z])/g, (_, lo: string, hi: string) => `${lo} ${hi.toLowerCase()}`);
	return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** A tool result's section, plus a plain line when the learner sent a scratch
 *  page with the answer: never its path, exactly like an attached photo. */
function toolResultBody(raw: ToolResultMessage, ctx?: MarkdownContext): { heading: string; body: string[] } {
	const section = toolResultSection(raw, ctx);
	const answer = raw.details as Partial<QuestionAnswerData> | null | undefined;
	return typeof answer === "object" && typeof answer?.scratchPage === "string"
		? { ...section, body: [...section.body, "Scratch page attached"] }
		: section;
}

/** One tool result's learner-visible outcome, rendered as body lines. */
function toolResultSection(raw: ToolResultMessage, ctx?: MarkdownContext): { heading: string; body: string[] } {
	// AP practice asks every kind of question through one tool; the export
	// words each by its kind.
	const kind = raw.toolName === AP_QUESTION_TOOL ? ctx?.calls.get(raw.toolCallId)?.name : undefined;
	const result = kind === undefined ? raw : { ...raw, toolName: kind };
	const out = result.details as
		| Partial<{
				questionText: string;
				correct: boolean;
				dontKnow: boolean;
				note: string;
				text: string;
				answers: string[];
				other: string;
				dismissed: boolean;
		  }>
		| undefined;

	// AP free response: the export shows the released question's title, the
	// learner's answer to each part and a plain "Photo attached" per photo —
	// never a photo path, a verdict or the rubric (the tutor grades after).
	if (result.toolName === "ap_frq") {
		const answer = result.details as Partial<QuestionAnswerData> | undefined;
		const body: string[] = [];
		const title =
			typeof answer?.frq?.title === "string" && answer.frq.title
				? answer.frq.title
				: typeof answer?.questionText === "string" && answer.questionText
					? answer.questionText
					: "(no question title)";
		body.push(`**${title}**`);
		if (answer?.dismissed === true) body.push("The learner skipped this question.");
		else if (answer?.dontKnow === true) body.push("The learner did not know.");
		else {
			for (const part of Array.isArray(answer?.parts) ? answer.parts : []) {
				body.push(`**(${part.label})** ${part.text.trim() ? part.text : "—"}`);
			}
		}
		const photos = Array.isArray(answer?.photos) ? answer.photos : [];
		for (let i = 0; i < photos.length; i++) body.push("Photo attached");
		return { heading: "AP free-response", body };
	}

	// AP generated free response (stage 3): the tutor wrote this question, so
	// the committed answers and rubric points live in the posing call's
	// arguments and NEVER appear here. What is shown is the title, the stem,
	// each part's prompt and the learner's answer to it, and a plain "Photo
	// attached" per photo.
	if (result.toolName === "ap_frq_gen") {
		const answer = result.details as Partial<QuestionAnswerData> | undefined;
		const input = ctx?.calls.get(result.toolCallId)?.args as
			| { title?: unknown; stem?: unknown; parts?: unknown }
			| undefined;
		const title =
			typeof input?.title === "string" && input.title.trim()
				? input.title
				: typeof answer?.frq?.title === "string" && answer.frq.title
					? answer.frq.title
					: typeof answer?.questionText === "string" && answer.questionText
						? answer.questionText
						: "(no question title)";
		const body: string[] = [`**${title}**`];
		const stem = typeof input?.stem === "string" ? input.stem.trim() : "";
		if (stem) body.push(stem);
		if (answer?.dismissed === true) body.push("The learner skipped this question.");
		else if (answer?.dontKnow === true) body.push("The learner did not know.");
		else {
			const answers = new Map(
				(Array.isArray(answer?.parts) ? answer.parts : []).map((part) => [part.label, part.text] as const),
			);
			const parts = Array.isArray(input?.parts) ? input.parts : [];
			for (const rawPart of parts) {
				const part = rawPart as { label?: unknown; prompt?: unknown };
				if (typeof part.label !== "string") continue;
				const label = part.label.trim().toLowerCase();
				const prompt = typeof part.prompt === "string" ? part.prompt.trim() : "";
				body.push(prompt ? `**(${label})** ${prompt}` : `**(${label})**`);
				const reply = answers.get(label);
				body.push(reply !== undefined && reply.trim() ? reply : "—");
			}
		}
		const photos = Array.isArray(answer?.photos) ? answer.photos : [];
		for (let i = 0; i < photos.length; i++) body.push("Photo attached");
		return { heading: "AP free-response (generated)", body };
	}

	// AP multiple choice: the export shows the question, the options, the
	// learner's pick and reasoning — never a correctness mark, the correct
	// option or the option notes (the tutor's reply is the verdict).
	if (result.toolName === "ap_mcq") {
		const answer = result.details as Partial<QuestionAnswerData> | undefined;
		const question = typeof answer?.questionText === "string" && answer.questionText ? answer.questionText : "(no question text)";
		const body = [`**Q:** ${question}`];
		if (Array.isArray(answer?.options) && answer.options.length > 0) {
			body.push(answer.options.map((option) => `- ${option.label}`).join("\n"));
		}
		if (answer?.dismissed === true) body.push("The learner skipped this question.");
		else if (answer?.dontKnow === true) body.push("The learner did not know.");
		else {
			const picks = Array.isArray(answer?.answers) ? answer.answers.map((choice) => choice.label).filter(Boolean) : [];
			if (picks.length > 0) body.push(`The learner chose: ${picks.join(", ")}`);
		}
		const thinking = answer?.thinking ?? answer?.note;
		if (typeof thinking === "string" && thinking) body.push(`*(his thinking: ${thinking})*`);
		return { heading: "AP question", body };
	}

	if (
		result.toolName === "quiz" ||
		result.toolName === "probe" ||
		result.toolName === "explain" ||
		result.toolName === "recall" ||
		result.toolName === "check_point"
	) {
		const heading =
			result.toolName === "quiz"
				? "Quiz"
				: result.toolName === "probe"
					? "Probe"
					: result.toolName === "recall"
						? "Recall"
						: result.toolName === "check_point"
							? "Check"
							: "Recall check"; // explain — the teach free-recall name
		const question = typeof out?.questionText === "string" && out.questionText ? out.questionText : "(no question text)";
		const body = [`**Q:** ${question}`];
		if (out?.dismissed === true) body.push("The learner skipped this check.");
		else if (out?.dontKnow === true) body.push("The learner did not know.");
		else if (out?.correct === true) body.push("The learner answered correctly.");
		else if (out?.correct === false) body.push("The learner answered incorrectly.");
		else if (typeof out?.text === "string" && out.text.trim()) body.push(`The learner answered in his own words: ${out.text.trim()}`);
		if (typeof out?.note === "string" && out.note) body.push(`*(his thinking: ${out.note})*`);
		return { heading, body };
	}

	if (result.toolName === "ap_record_frq" || result.toolName === "ap_record_gen") {
		const score = result.details as
			| { title?: unknown; earned?: unknown; total?: unknown; photoReading?: unknown; explanation?: unknown }
			| null
			| undefined;
		if (typeof score?.title === "string") {
			const body = [`**${score.title}** scored ${score.earned}/${score.total}`];
			if (typeof score.photoReading === "string") body.push(`Read from the photos: ${score.photoReading}`);
			if (typeof score.explanation === "string") body.push(score.explanation);
			return { heading: "Score", body };
		}
	}

	if (result.toolName === "record_result" || result.toolName === "ap_record_result") {
		const verdict = result.details as Partial<RecordedVerdict> | string | null | undefined;
		if (verdict !== null && typeof verdict === "object" && verdict.result !== undefined) {
			return { heading: "Verdict", body: [verdict.result === "correct" ? "✓" : (verdict.explanation ?? "")] };
		}
	}

	if (ctx !== undefined && result.toolName === PRACTICE_PROBLEM_TOOL) {
		const statement = ctx.calls.get(result.toolCallId)?.args?.statement;
		return {
			heading: "Problem",
			body: [typeof statement === "string" && statement.trim() ? statement.trim() : "(no statement)"],
		};
	}

	if (ctx !== undefined && result.toolName === PRACTICE_CONCLUDE_TOOL) {
		const args = ctx.calls.get(result.toolCallId)?.args;
		const outcome = typeof args?.outcome === "string" && args.outcome.trim() ? args.outcome.trim() : "";
		const verdict = typeof args?.verdict === "string" && args.verdict.trim() ? args.verdict.trim() : undefined;
		if (outcome === "dismissed") return { heading: "Concluded", body: ["The learner skipped this problem."] };
		const label = outcome !== "" ? `**${outcomeLabel(outcome)}.**` : "**Concluded.**";
		const body = [verdict !== undefined ? `${label} ${verdict}` : label];
		// The reveal (owner round, 2026-10-05): the solution committed at
		// pose time — the newest cleanly-posed problem before this conclude.
		const input = problemInputForConclude(ctx.messages, result.toolCallId);
		const solution = typeof input?.modelSolution === "string" && input.modelSolution.trim() ? input.modelSolution.trim() : undefined;
		if (solution !== undefined) body.push(`> **Model solution**\n>\n> ${solution.replace(/\n/g, "\n> ")}`);
		return { heading: "Concluded", body };
	}

	if (result.toolName === "ask_user_question") {
		const question = typeof out?.questionText === "string" && out.questionText ? out.questionText : "(no question text)";
		const body = [`**Q:** ${question}`];
		// Ask forms (issue #59): each sub-question and the learner's answer.
		const partAnswers = (result.details as Partial<QuestionAnswerData> | undefined)?.partAnswers;
		if (Array.isArray(partAnswers) && partAnswers.length > 0) {
			if (out?.dismissed === true) body.push("The learner skipped this question.");
			for (const part of partAnswers) {
				const answers: string[] = [];
				if (part.picks) answers.push(...part.picks);
				if (part.other) answers.push(part.other);
				if (part.text) answers.push(part.text);
				if (part.scale !== undefined) answers.push(`${part.scale}/5`);
				if (part.cells) {
					for (const cell of part.cells) answers.push(`${cell.row} / ${cell.column}: ${cell.value}`);
				}
				body.push(`**${part.prompt}** ${answers.length > 0 ? answers.join("; ") : "—"}`);
			}
			if (typeof out?.note === "string" && out.note) body.push(`*(his thinking: ${out.note})*`);
			return { heading: "Question", body };
		}
		const chosen = [
			...(Array.isArray(out?.answers) ? out!.answers! : []),
			...(typeof out?.other === "string" && out.other.trim() ? [out.other.trim()] : []),
		];
		if (typeof out?.text === "string" && out.text.trim()) body.push(`The learner answered: ${out.text.trim()}`);
		else if (chosen.length > 0) body.push(`The learner chose: ${chosen.join(", ")}`);
		else if (out?.dismissed === true) body.push("The learner skipped this question.");
		if (typeof out?.note === "string" && out.note) body.push(`*(his thinking: ${out.note})*`);
		return { heading: "Question", body };
	}

	// Parity with the line builder: other clean tool results are one line.
	return { heading: "Tool", body: [`*${result.toolName} result delivered*`] };
}

/**
 * ONE message as a markdown block — `null` when the message renders
 * nothing (a failed tool call, a bare marker, an empty text part set).
 * `mid` is the provenance anchor shown when `anchors` is on.
 */
export function messageMarkdown(
	message: LhMessage,
	mid: string,
	anchors = true,
	ctx?: MarkdownContext,
): string | null {
	const role = (message as { role?: string }).role;
	const anchor = anchors ? ` · ${mid}` : "";
	const parts: string[] = [];

	if (role === "user") {
		for (const text of userFacingTextOf((message as { content: unknown }).content)) {
			parts.push(`### Learner${anchor}\n\n${text.trim()}`);
		}
	} else if (role === "assistant") {
		for (const text of userFacingTextOf((message as { content: unknown }).content, ctx?.failedOutputCalls ?? failedOutputCallIds([message]))) {
			parts.push(`### Teacher${anchor}\n\n${text.trim()}`);
		}
	} else if (role === "toolResult") {
		const result = message as ToolResultMessage;
		if (result.isError || result.toolName === SEND_TO_USER_TOOL) return null; // retry context or output ack, not learning evidence
		const { heading, body } = toolResultBody(result, ctx);
		parts.push(`### ${heading}${anchor}\n\n${body.join("\n\n")}`);
	}

	// custom markers are invisible, same as the extraction view.
	return parts.length > 0 ? parts.join("\n\n") : null;
}

/**
 * A whole session (or one extraction BATCH — same engine, subset of
 * messages) as one markdown document. Blocks render in message order;
 * messages that render nothing are skipped silently. The optional title
 * mints the document header (`# <title>`).
 */
export function sessionMarkdown(
	messages: ReadonlyArray<LhMessage>,
	opts: { title?: string; anchors?: boolean } = {},
): string {
	const blocks: string[] = [];
	if (opts.title !== undefined && opts.title.length > 0) blocks.push(`# ${opts.title}`);
	const ctx = markdownContext(messages);
	for (const message of messages) {
		const block = messageMarkdown(message, (message as { id?: string }).id ?? "", opts.anchors ?? true, ctx);
		if (block !== null) blocks.push(block);
	}
	return blocks.join("\n\n");
}
