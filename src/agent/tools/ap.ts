/**
 * THE AP TOOLS (AP prep stage 1, 2026-11-13): the AP tutor's toolset —
 * `ap_save_document` (store the official College Board course description,
 * released free-response papers and their scoring guidelines),
 * the three pdf readers over the course's local papers folder,
 * `propose_units` (author the unit/topic list for learner review),
 * `ap_progress` (session kind, readiness, documents, the scoped queue),
 * `ap_question` (show one question and write the one after it; terminates the
 * turn exactly like check_point), the recording tools the learner reads each
 * verdict from, plus the read-only learner-filesystem set.
 *
 * The gating law mirrors Test prep's Review Focus 1/5: nothing asks a
 * question or records a result until the learner has confirmed the unit and
 * topic list, the session is a practice sitting, and the topic id is inside
 * the sitting's scope — refusals are retryable tool errors and never call a
 * mutating store method. The committed answer and option notes stay hidden:
 * the app never marks an answer, the tutor's recorded result is the verdict.
 *
 * Mechanics-only descriptions (the doctrine ruling): the AP method lives in
 * the system prompt (prompts/ap/).
 */

import * as path from "node:path";
import { Type } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { apFrqGenInputProblems, apMcqInputProblems } from "../../core/question-core.ts";
import type { ApFrqGenToolInput, ApFrqToolInput, ApMcqToolInput } from "../../core/question-core.ts";
import {
	AP_QUESTION_TOOL,
	apQuestionInputObject,
	apQuestionOf,
	askedQuestions,
	callKey,
	healApQuestionArguments,
	upcomingQuestionOf,
	type QuestionFold,
} from "../../core/question-ahead.ts";
import { planProblems, readiness, readinessPercent } from "../../core/test-prep.ts";
import type { AnswerResult, PlanDraftSection, RecordedVerdict } from "../../core/test-prep.ts";
import { scopedQueue, sittingLabel, sittingScopeProblem, topicInScope } from "../../core/ap.ts";
import type { ApCourseRecord, ApDocument, ApSitting } from "../../core/ap.ts";
import {
	apGenQuestionId,
	apPaperFileName,
	attemptProblems,
	eligibleRealQuestions,
	generatedScoringQuestion,
	scoreAttempt,
} from "../../core/ap-frq.ts";
import { apQuestionTitle } from "../../core/ap-frq.ts";
import type {
	ApEligibleQuestion,
	ApQuestionIndex,
	ApRealAttempt,
	ApRealQuestion,
} from "../../core/ap-frq.ts";
import { parseApFrqGenInput, parseQuestionInput } from "../../core/tool-parts.ts";
import type { LhMessage } from "../../core/native-messages.ts";
import type { SearchProvider } from "../../core/search.ts";
import { filterEnabledTools, type EnabledTools } from "../../core/pending.ts";
import { invalidInputResult, questionResult, serverExecute, toToolResult } from "../tool-execute.ts";
import { parsePageSpec, pdfExtract, pdfInfo, pdfPageCount } from "../subagents/pdf-ops.ts";
import { loadLearnerImage } from "./learner-image.ts";
import type { ReadModel } from "./read.ts";
import { createPdfReadTools } from "./pdf-read.ts";
import { healEncodedArguments, healToolRecord } from "./heal.ts";
import { readTool } from "./read.ts";
import { lsTool } from "./ls.ts";
import { findTool } from "./find.ts";
import { grepTool } from "./grep.ts";
import { dispatchJob, jobTools, type JobToolContext } from "./jobs.ts";
import { tutorWebTools } from "./web.ts";

/** The course-storage port this toolset closes over — the four course-record
 *  operations it needs, structurally satisfied by store/ap-courses.ts. The
 *  agent layer never imports store adapters (the ports/factories rule), so
 *  the shape is declared here and the composition root injects the real
 *  store. */
export interface ApCourseStorePort {
	get(id: string): ApCourseRecord | null;
	savePlan(id: string, draft: PlanDraftSection[], confirm: boolean): ApCourseRecord;
	recordResult(id: string, topicId: string, result: AnswerResult, chatId: string): ApCourseRecord;
	putDocument(id: string, doc: ApDocument): ApCourseRecord;
}

/** The local-paper port: the course's folder, presence on this computer, and
 *  the two ways a file arrives — a College Board download or a learner file.
 *  Structurally satisfied by server/ap-papers.ts. */
/** Practice problems the browsing agent pulled from the learner's class
 *  sites (browser agent stage 6), per unit, in local app data — never the
 *  official papers. Injected by the composition root. */
export interface ApPulledPort {
	/** Unit ids of this course that have pulled practice problems. */
	units(courseId: string): string[];
	/** One unit's pulled problem sets (Markdown) and other saved file names. */
	read(courseId: string, unitId: string): { problems: Array<{ name: string; text: string }>; files: string[] };
}

export interface ApPapersPort {
	dir(courseId: string): string;
	present(courseId: string, file: string): boolean;
	download(courseId: string, url: string, file: string): Promise<{ file: string; bytes: number }>;
	importFile(courseId: string, sourcePath: string, file: string): Promise<{ file: string; bytes: number }>;
}

/** The synced question-index port: read the course's indexed released
 *  questions, remove one paper's entries (a re-saved paper is indexed again),
 *  and correct one part's topic tag. Structurally satisfied by
 *  store/ap-index.ts. */
export interface ApIndexPort {
	get(courseId: string): ApQuestionIndex | null;
	forgetPaper(courseId: string, paperId: string): boolean;
	retagPart(courseId: string, questionId: string, label: string, topicId: string | undefined): void;
}

/** The real-attempt port: record one graded free-response attempt and fold
 *  its per-topic outcomes into the course record. Structurally satisfied by
 *  store/ap-courses.ts. */
export interface ApAttemptsPort {
	record(
		courseId: string,
		attempt: ApRealAttempt,
		topics: { topicId: string; result: AnswerResult }[],
	): ApCourseRecord;
}

/** Whether the learner has answered one released question in this chat:
 *  "none" = never posed (or dismissed), "pending" = on screen, "answered" =
 *  the answer result has come back. */
export type ApFrqAnswerState = "answered" | "pending" | "none";

/** A drawing job's state as the injected figure port reports it —
 *  structurally src/server/ap-figures.ts's FigureState. The agent layer
 *  declares the shape here and imports no server module. */
export type ApFigureState = "ready" | "pending" | "failed" | "unknown";

/** The finished-drawing port (AP prep stage 3): a drawing job's state by id
 *  and the PNG bytes of a ready one, both scoped to this chat by the
 *  composition root. */
export interface ApFiguresPort {
	state(jobId: string): ApFigureState;
	png(jobId: string): Promise<Buffer>;
}

/** The record-reading context the gates need (the practice-tools idiom). */
export interface ApToolContext {
	chatId: string;
	courseId: string;
	/** Absent = the course's setup session. */
	sitting?: ApSitting;
	courses: ApCourseStorePort;
	papers: ApPapersPort;
	/** The synced released-question index. */
	index: ApIndexPort;
	/** The graded free-response attempts (stage 2). */
	attempts: ApAttemptsPort;
	/** The chat record as it stands, this turn's calls included. */
	record: () => readonly LhMessage[];
	/** Derived from the chat record's messages (answeredFrqFrom). */
	answeredFrq: (questionId: string) => ApFrqAnswerState;
	/** How many real answered poses of this question the chat record holds
	 *  (answeredFrqCountFrom). ap_record_frq compares it with the course's
	 *  recorded attempts so one answer is graded exactly once. */
	answeredFrqCount: (questionId: string) => number;
	/** Whether the learner skipped a pose of this question in this chat
	 *  (skippedFrqFrom). A skipped released question no longer blocks its
	 *  topic in the released-question availability rule. */
	skippedFrq: (questionId: string) => boolean;
	/** Every question the tutor wrote and showed in this chat, oldest first (generatedFrqsFrom).
	 *  ap_record_gen grades the newest answered one. */
	generatedFrqs: { toolCallId: string; input: ApFrqGenToolInput; answered: boolean }[];
	/** The finished-drawing port (stage 3), injected by the composition
	 *  root over src/server/ap-figures.ts and scoped to this chat. */
	figures: ApFiguresPort;
	/** Figure ids already looked at in this chat, derived from the saved
	 *  record (viewedFiguresFrom). Read-only; this turn's additions live in
	 *  the registry's own set. */
	viewedFigures: ReadonlySet<string>;
	/** Pulled practice problems (stage 6). Absent = none on this computer. */
	pulled?: ApPulledPort;
	/** THE RARELY-NEEDED SET (the practice-tools idiom): the research job,
	 *  injected by the composition root. Absent (tests, wiring bugs) = absent
	 *  from the registry. */
	jobs?: JobToolContext;
	/** Direct web tools (2026-11-12): the live search provider seam. Present
	 *  = web_search/web_fetch are registered (behind the settings `web`
	 *  switch); absent = not wired (tests / wiring bug), no web tools. */
	search?: () => SearchProvider | null;
}

/** The course description's fixed identity in stage 1. */
const CED_FILE = "ced.pdf";
const CED_ID = "ced";
const CED_FIRST =
	"save the course description with ap_save_document first — the unit and topic list must come from it";

/** The document kinds ap_save_document stores: the course description plus
 *  stage 2's released papers and their scoring guidelines. */
const DOCUMENT_KINDS = ["ced", "frq", "scoring"] as const;

function isDocumentKind(kind: string): kind is (typeof DOCUMENT_KINDS)[number] {
	return (DOCUMENT_KINDS as readonly string[]).includes(kind);
}

/** A sitting could otherwise replace a saved document — every kind is a
 *  setup-session write, with the description's own stage 1 wording. */
const CED_SITTING_REFUSAL =
	"The course description is saved only in the course's setup session, not during a sitting.";
const RELEASED_SITTING_REFUSAL =
	"Released papers are saved only in a setup or papers session, not during a sitting.";

/** The course description is read a few pages at a time: one pdf_extract call
 *  may resolve to at most this many pages, so a whole 200-page CED cannot
 *  flood the model's context or the saved session. */
export const AP_PDF_EXTRACT_MAX_PAGES = 15;
const AP_PDF_EXTRACT_REFUSAL = `Read at most ${AP_PDF_EXTRACT_MAX_PAGES} pages of the course description per call; ask for a specific page range.`;

/** ap_rubric's whole-result cap. Rubric points always come first, so the cap
 *  only ever cuts extracted question or guideline text. */
const AP_RUBRIC_MAX_CHARS = 60_000;
const AP_RUBRIC_TRUNCATED = "\n[rubric output truncated]";

/** Plain-text result (these tools answer the model in prose, not JSON). */
function textResult(text: string): AgentToolResult<string> {
	return { content: [{ type: "text", text }], details: text };
}

/** Model-facing prose with NOTHING in details (the rubric must never reach
 *  the UI before grading). */
function proseResult(text: string): AgentToolResult<null> {
	return { content: [{ type: "text", text }], details: null };
}

/** The course document behind a question's paper or scoring id. */
function documentFor(course: ApCourseRecord, id: string): ApDocument | undefined {
	return course.documents.find((document) => document.id === id);
}

/** The local file name a document id names (ids are file names without .pdf). */
function documentFile(course: ApCourseRecord, id: string): string {
	return documentFor(course, id)?.file ?? `${id}.pdf`;
}

/** The human label a question's paper is named by in refusals. */
function documentLabel(course: ApCourseRecord, id: string): string {
	return documentFor(course, id)?.label ?? documentFile(course, id);
}

/** Readiness from integer counts: the shared count-based rule (100% only
 *  when every topic is solid, exact integer percentages never undercount). */
function pct(solid: number, total: number): string {
	return `${readinessPercent(solid, total)}%`;
}

export function locateTopic(course: ApCourseRecord, topicId: string) {
	for (const unit of course.sections) {
		const topic = unit.points.find((candidate) => candidate.id === topicId);
		if (topic) return { unit, topic };
	}
	return null;
}

/** The shared pre-write gate (Review Focus 1): the course must exist, its
 *  unit and topic list must be confirmed, and the session must be a practice
 *  sitting. Empty result = the call may proceed. */
function listingGateProblems(course: ApCourseRecord | null, sitting: ApSitting | undefined, courseId: string): string[] {
	if (!course) return [`course "${courseId}" was not found`];
	if (!course.planConfirmed) {
		return [
			"the unit and topic list is not confirmed — propose it with propose_units, then wait for the learner to confirm it before asking or recording questions",
		];
	}
	if (!sitting) {
		return [
			"this is the setup session — questions are asked in a practice sitting started from the course page",
		];
	}
	return [];
}

/** The topic half of the same gate: it must exist in the confirmed list and
 *  fall inside the sitting's scope. */
function topicGateProblems(course: ApCourseRecord, sitting: ApSitting, topicId: string): string[] {
	if (!locateTopic(course, topicId)) {
		return [`topicId "${topicId}" is not in the confirmed list — use an id from the list the learner confirmed`];
	}
	if (!topicInScope(course, sitting.scope, topicId)) {
		return [`topicId "${topicId}" is outside this sitting's scope`];
	}
	return [];
}

// ─── the answered/recorded derivations ──────────────────────────────────────

interface FrqCall {
	toolCallId: string;
	questionId: string | null;
	messageIndex: number;
}

/** The calls that showed one kind of question, whichever call wrote it. A call
 *  cut off mid-generation never ran, so it showed nothing: counting it as the
 *  latest pose would hide the answer already given to the same question. */
function callsShowing(
	messages: readonly LhMessage[],
	kind: ApQuestion["tool"],
): { toolCallId: string; input: unknown; messageIndex: number }[] {
	const { asked } = askedQuestions(messages);
	return messages.flatMap((message, messageIndex) =>
		message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted"
			? []
			: message.content.flatMap((part, contentIndex) => {
					const shown = asked.get(callKey(message.id, contentIndex));
					return part.type === "toolCall" && shown?.tool === kind
						? [{ toolCallId: part.id, input: shown.input, messageIndex }]
						: [];
				}),
	);
}

function frqCalls(messages: readonly LhMessage[]): FrqCall[] {
	return callsShowing(messages, "ap_frq").map(({ toolCallId, input, messageIndex }) => {
		const questionId = (input as { questionId?: unknown } | undefined)?.questionId;
		return { toolCallId, questionId: typeof questionId === "string" ? questionId : null, messageIndex };
	});
}

interface FrqResult {
	messageIndex: number;
	isError: boolean;
	details: unknown;
}

function frqResult(messages: readonly LhMessage[], toolCallId: string): FrqResult | null {
	for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
		const message = messages[messageIndex]!;
		if (message.role === "toolResult" && message.toolCallId === toolCallId) {
			return { messageIndex, isError: message.isError === true, details: message.details };
		}
	}
	return null;
}

function isDismissed(details: unknown): boolean {
	return typeof details === "object" && details !== null && (details as { dismissed?: unknown }).dismissed === true;
}

/** The last pose of this question, and what became of it. */
function lastAnswer(messages: readonly LhMessage[], questionId: string): {
	call: FrqCall;
	result: FrqResult | null;
} | null {
	const call = frqCalls(messages)
		.filter((candidate) => candidate.questionId === questionId)
		.at(-1);
	return call === undefined ? null : { call, result: frqResult(messages, call.toolCallId) };
}

/** True only for the learner's real free-response answer result: its details
 *  carry `kind: "frq"` and it is not a dismissal. A refused pose and other
 *  tools' results never count. */
function realFrqAnswer(details: unknown): boolean {
	return (
		typeof details === "object" &&
		details !== null &&
		(details as { kind?: unknown }).kind === "frq" &&
		!isDismissed(details)
	);
}

/** How many poses of this released question in this chat carry a real,
 *  non-dismissed answer. Every answered pose counts, so a later refusal or
 *  dismissal cannot hide an earlier answer. */
export function answeredFrqCountFrom(messages: readonly LhMessage[], questionId: string): number {
	return frqCalls(messages).filter((call) => {
		if (call.questionId !== questionId) return false;
		const result = frqResult(messages, call.toolCallId);
		return result !== null && !result.isError && realFrqAnswer(result.details);
	}).length;
}

/** Whether any pose of this released question in this chat was skipped: its
 *  result is not an error and carries the dismissal record. A later re-pose
 *  does not undo an earlier skip. */
export function skippedFrqFrom(messages: readonly LhMessage[], questionId: string): boolean {
	return frqCalls(messages).some((call) => {
		if (call.questionId !== questionId) return false;
		const result = frqResult(messages, call.toolCallId);
		return result !== null && !result.isError && isDismissed(result.details);
	});
}

/** "answered" | "pending" | "none" for one released question, from the chat
 *  record's native messages. The latest pose decides whether the question is
 *  pending; otherwise any answered pose in this chat makes it "answered". A
 *  refused pose and a dismissal pose nothing, so both read "none". */
export function answeredFrqFrom(messages: readonly LhMessage[], questionId: string): ApFrqAnswerState {
	const answer = lastAnswer(messages, questionId);
	if (!answer) return "none";
	if (!answer.result) return "pending";
	return answeredFrqCountFrom(messages, questionId) > 0 ? "answered" : "none";
}

/** Every question the tutor wrote and showed in this chat, oldest first, with whether its result
 *  is a real (non-dismissed) free-response answer. A generated question's
 *  data lives only in the posing call's arguments; a call the authoring
 *  contract rejects is unparseable and skipped. */
export function generatedFrqsFrom(
	messages: readonly LhMessage[],
): { toolCallId: string; input: ApFrqGenToolInput; answered: boolean }[] {
	return callsShowing(messages, "ap_frq_gen").flatMap(({ toolCallId, input: raw }) => {
		const input = parseApFrqGenInput(raw);
		if (!input) return [];
		const result = frqResult(messages, toolCallId);
		return [{ toolCallId, input, answered: result !== null && !result.isError && realFrqAnswer(result.details) }];
	});
}

/** The caption of a successful ap_view_figure result. It is the only shape
 *  that counts as having looked at a figure. */
function viewedFigureText(figure: string): string {
	return `Figure ${figure}, as the learner will see it.`;
}

/** The figure ids the tutor has successfully looked at in this chat's saved
 *  record: one ap_view_figure call whose result succeeded with the fixed
 *  caption. The text-only-model branch, an errored result and another
 *  tool's result never count; the image itself is not needed, because an AP
 *  record keeps a text note in its place (persistTurn). */
export function viewedFiguresFrom(messages: readonly LhMessage[]): ReadonlySet<string> {
	const results = new Map<string, { toolName: string; isError: boolean; texts: string[] }>();
	for (const message of messages) {
		if (message.role !== "toolResult") continue;
		const texts = message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
		results.set(message.toolCallId, {
			toolName: message.toolName,
			isError: message.isError === true,
			texts,
		});
	}

	const viewed = new Set<string>();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const part of message.content) {
			if (part.type !== "toolCall" || part.name !== "ap_view_figure") continue;
			const figure = (part.arguments as { figure?: unknown } | undefined)?.figure;
			if (typeof figure !== "string" || figure.trim().length === 0) continue;
			const result = results.get(part.id);
			if (!result || result.toolName !== "ap_view_figure" || result.isError) continue;
			if (result.texts.includes(viewedFigureText(figure))) viewed.add(figure);
		}
	}
	return viewed;
}

// ─── ap_save_document ───────────────────────────────────────────────────────

const apSaveDocumentInputObject = Type.Object({
	kind: Type.String({
		description:
			'REQUIRED — the document kind: "ced" (the Course and Exam Description), "frq" (a released ' +
			'free-response paper) or "scoring" (a released paper\'s scoring guideline). "frq" and "scoring" ' +
			"require a year (1990–2100) and may take a set (1–9).",
	}),
	label: Type.String({ description: "REQUIRED — a human label, e.g. \"Course and Exam Description (2026)\"." }),
	year: Type.Optional(
		Type.Integer({
			description:
				'The document\'s edition year. REQUIRED for "frq" and "scoring" (1990–2100); optional for the ' +
				"course description.",
		}),
	),
	set: Type.Optional(
		Type.Integer({
			description:
				'Optional. The released paper\'s set number (1–9) when that year has several sets; only for "frq" ' +
				'and "scoring".',
		}),
	),
	url: Type.Optional(
		Type.String({
			description:
				"An official College Board link to the PDF. Pass exactly one of url or path — never both, never neither.",
		}),
	),
	path: Type.Optional(
		Type.String({
			description:
				"A local PDF path the learner attached. Pass exactly one of url or path — never both, never neither.",
		}),
	),
});

function apSaveDocumentTool(ctx: ApToolContext): AgentTool<typeof apSaveDocumentInputObject> {
	return {
		name: "ap_save_document",
		label: "ap_save_document",
		description:
			"Save an official AP document into the course's local papers folder — from a College Board `url` or " +
			'from a learner file `path` (exactly one). Kinds: "ced" (the Course and Exam Description), "frq" (a ' +
			'released free-response paper) and "scoring" (its scoring guideline); "frq" and "scoring" require a ' +
			"four-digit `year` (1990–2100) and may take a `set` (1–9), and their file name is built from them. " +
			"Returns the stored file name and page count; pdf_info, pdf_extract and pdf_search read it by that " +
			"file name. A refused download returns the reason as a retryable error.",
		parameters: apSaveDocumentInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, apSaveDocumentInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			if (!isDocumentKind(input.kind)) {
				return invalidInputResult("ap_save_document", [
					`kind "${input.kind}" is not a document kind — use "ced", "frq" or "scoring"`,
				]);
			}
			const kind = input.kind;
			// A sitting could otherwise replace a saved paper and break every
			// topic's source page — every kind is a setup-session write.
			if (ctx.sitting) {
				return invalidInputResult("ap_save_document", [
					kind === "ced" ? CED_SITTING_REFUSAL : RELEASED_SITTING_REFUSAL,
				]);
			}

			// The description keeps stage 1's fixed identity; a released paper
			// or scoring guideline is named and identified by its year and set,
			// so re-saving the same one replaces the document.
			let file: string;
			let id: string;
			if (kind === "ced") {
				file = CED_FILE;
				id = CED_ID;
			} else {
				const year = input.year;
				if (year === undefined || !Number.isInteger(year) || year < 1990 || year > 2100) {
					return invalidInputResult("ap_save_document", [
						"year is required for a released paper or scoring guideline",
					]);
				}
				const set = input.set;
				if (set !== undefined && (!Number.isInteger(set) || set < 1 || set > 9)) {
					return invalidInputResult("ap_save_document", ["set must be a whole number from 1 to 9"]);
				}
				file = apPaperFileName(kind, year, set);
				id = file.slice(0, -".pdf".length);
			}

			const hasUrl = typeof input.url === "string" && input.url.trim().length > 0;
			const hasPath = typeof input.path === "string" && input.path.trim().length > 0;
			if (hasUrl === hasPath) {
				return invalidInputResult("ap_save_document", [
					hasUrl
						? "pass exactly one of url or path — not both"
						: "pass one of url or path — a College Board link or a local PDF path",
				]);
			}

			let pages: number;
			try {
				if (hasUrl) await ctx.papers.download(ctx.courseId, input.url!, file);
				else await ctx.papers.importFile(ctx.courseId, input.path!, file);
				// The description keeps the PDF tools' own info function (the page
				// count the learner will see); a released paper only needs the
				// cheap page count.
				const stored = path.join(ctx.papers.dir(ctx.courseId), file);
				pages = kind === "ced" ? (await pdfInfo(stored)).page_count : await pdfPageCount(stored);
			} catch (error) {
				return invalidInputResult("ap_save_document", [
					error instanceof Error ? error.message : String(error),
				]);
			}

			const doc: ApDocument = {
				id,
				kind,
				label: input.label,
				...(input.year !== undefined ? { year: input.year } : {}),
				url: hasUrl ? input.url!.trim() : "",
				file,
				pages,
			};
			ctx.courses.putDocument(ctx.courseId, doc);
			if (kind !== "ced") {
				const saved = `Saved ${input.label} as ${file} (${pages} page${pages === 1 ? "" : "s"}).`;
				// A re-saved paper replaces its file, so its old index entries no
				// longer describe what is on this computer. Clear them; the next
				// ap_index_papers run indexes the new file. A scoring guideline
				// clears its paired paper's entries.
				const paperId =
					kind === "frq"
						? id
						: apPaperFileName("frq", input.year!, input.set).slice(0, -".pdf".length);
				let removed: boolean;
				try {
					removed = ctx.index.forgetPaper(ctx.courseId, paperId);
				} catch {
					return textResult(
						`${saved} The index for this paper could not be cleared; run ap_index_papers and check the result.`,
					);
				}
				if (removed) {
					return textResult(
						`${saved} Its earlier index entries were removed; run ap_index_papers to index it again.`,
					);
				}
				return textResult(saved);
			}
			return textResult(
				`Saved ${CED_FILE} (${pages} page${pages === 1 ? "" : "s"}) to this course's papers folder. ` +
					`pdf_info, pdf_extract and pdf_search read it by the file name "${CED_FILE}".`,
			);
		},
	};
}

// ─── propose_units ──────────────────────────────────────────────────────────

const unitTopicInputObject = Type.Object({
	id: Type.Optional(
		Type.String({
			description:
				"Optional. An unchanged topic keeps its progress automatically by matching text (trimmed) — pass ids only when you know them.",
		}),
	),
	text: Type.String({ description: "REQUIRED — one official numbered topic, written as its number and title." }),
	source: Type.String({
		description: "REQUIRED — the course description page this topic came from, so the learner can audit coverage.",
	}),
});

const unitInputObject = Type.Object({
	id: Type.Optional(
		Type.String({
			description:
				"Optional. An unchanged unit is matched by title (trimmed) without an id; pass ids only when you know them.",
		}),
	),
	title: Type.String({ description: "REQUIRED — the unit heading, as the course description writes it." }),
	points: Type.Array(unitTopicInputObject, {
		description: "REQUIRED — the official numbered topics this unit covers (at least one).",
	}),
});

export const proposeUnitsInputObject = Type.Object({
	sections: Type.Array(unitInputObject, {
		description:
			"REQUIRED — the course description's units in its order, each with the numbered topics it covers.",
	}),
});

function proposeUnitsTool(ctx: ApToolContext): AgentTool<typeof proposeUnitsInputObject> {
	return {
		name: "propose_units",
		label: "propose_units",
		description:
			"Propose (or revise) the course's unit and topic list for learner review: units from the course " +
			"description, each holding the official numbered topics it covers, every topic carrying the course " +
			"description page it came from. Validates that every unit has a title and at least one topic, and that " +
			"every topic has text and a source. Refused until the course description has been stored with " +
			"ap_save_document and is present on this computer. Saves the list UNCONFIRMED and ends your move: say " +
			"nothing further that assumes scope, wait for the learner to review and confirm. Call it again whenever " +
			"the learner asks for changes — at any point, including after the list is confirmed and during a " +
			"practice sitting; a revision is unconfirmed again, so ap_question and ap_record_result refuse (and the " +
			"sitting waits) until the learner confirms it.",
		parameters: proposeUnitsInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, proposeUnitsInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const course = ctx.courses.get(ctx.courseId);
			if (!course) return invalidInputResult("propose_units", [`course "${ctx.courseId}" was not found`]);
			const ced = course.documents.find((document) => document.kind === "ced");
			if (!ced || !ctx.papers.present(ctx.courseId, ced.file)) {
				return invalidInputResult("propose_units", [CED_FIRST]);
			}
			// AP topics carry exactly one checklist item mirroring the topic text.
			const sections: PlanDraftSection[] = input.sections.map((section) => ({
				...section,
				points: section.points.map((point) => ({
					...point,
					items: [{ text: point.text }],
				})),
			}));
			const problems = planProblems(sections);
			if (problems.length > 0) return invalidInputResult("propose_units", problems);
			const saved = ctx.courses.savePlan(ctx.courseId, sections, false);
			const topics = saved.sections.reduce((total, unit) => total + unit.points.length, 0);
			return textResult(
				`Units proposed with ${saved.sections.length} unit(s) and ${topics} topic(s). ` +
					"The list is UNCONFIRMED: end your turn now and wait for the learner to review it — ap_question and " +
					"ap_record_result refuse until the learner confirms, so a practice sitting pauses here. If the learner " +
					"asks for changes, call propose_units again with the revised units; the revision is unconfirmed again.",
			);
		},
	};
}

// ─── ap_progress ────────────────────────────────────────────────────────────

const emptyInputObject = Type.Object({});

const apProgressInputObject = Type.Object({
	full: Type.Optional(
		Type.Boolean({
			description:
				"Optional. Pass true when the learner asks to change the list: besides the usual report, list every unit and " +
				"topic with its id, text and source. A propose_units revision replaces the whole list, so read the current " +
				"one first and keep every item you are not changing.",
		}),
	),
});

function apProgressTool(ctx: ApToolContext): AgentTool<typeof apProgressInputObject> {
	return {
		name: "ap_progress",
		label: "ap_progress",
		description:
			"Report where this AP course stands: whether this is the setup session or a practice sitting (with its " +
			"scope and question kind), the readiness overall and per unit, the stored documents — each named with " +
			"its kind and year and whether it is present on this computer — the number of released questions " +
			"indexed, and — in a practice sitting — the topic queue in work order " +
			"(`topicId · reason · unit › topic`, capped at 30). In a `frq` or `mixed` sitting it also lists the " +
			"eligible released questions (at most 20) as `<id> · <unused|used> · <part>→<topic>`, marking a paper " +
			"missing on this computer, or says none for this scope. Pass `full: true` before revising the list: it " +
			"also lists every unit and topic with its id, text and source. Read-only. Call it at the start of every " +
			"session, then work the queue in order.",
		parameters: apProgressInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, apProgressInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const course = ctx.courses.get(ctx.courseId);
			if (!course) return invalidInputResult("ap_progress", [`course "${ctx.courseId}" was not found`]);

			const sitting = ctx.sitting;
			const lines: string[] = [
				sitting ? `Session: practice — ${sittingLabel(course, sitting)}` : "Session: setup",
			];
			if (sitting) {
				const scopeProblem = sittingScopeProblem(course, sitting.scope);
				if (scopeProblem) lines.push(scopeProblem);
			}
			if (!course.planConfirmed) {
				lines.push(
					course.sections.length === 0
						? "Units and topics: none proposed yet — propose them with propose_units and wait for the learner to confirm before asking questions."
						: "Units and topics: UNCONFIRMED — the proposed list awaits the learner's confirmation on its card; questions wait until then.",
				);
			}

			const ready = readiness(course);
			const totals = ready.sections.reduce(
				(acc, unit) => ({ solid: acc.solid + unit.solid, total: acc.total + unit.total }),
				{ solid: 0, total: 0 },
			);
			lines.push(`Ready: ${pct(totals.solid, totals.total)} (${totals.solid}/${totals.total} points solid)`);
			for (const unit of ready.sections) {
				lines.push(`${unit.title}: ${pct(unit.solid, unit.total)} (${unit.solid}/${unit.total})`);
			}

			if (input.full) {
				lines.push("", "Units and topics:");
				for (const unit of course.sections) {
					lines.push(`${unit.id} · ${unit.title}`);
					for (const topic of unit.points) {
						lines.push(`  ${topic.id} · ${topic.text} · ${topic.source}`);
					}
				}
			}

			lines.push("", "Documents:");
			for (const document of course.documents) {
				const present = ctx.papers.present(ctx.courseId, document.file);
				const identity = document.year === undefined ? document.kind : `${document.kind} ${document.year}`;
				lines.push(
					present
						? `${document.file} · ${identity} · ${document.label} · ${document.pages ?? 0} pages`
						: `${document.file} · ${identity} · ${document.label} · MISSING on this computer`,
				);
			}
			const index = ctx.index.get(ctx.courseId);
			lines.push(`Released questions indexed: ${index?.questions.length ?? 0}`);

			if (sitting) {
				const byTopic = new Map<string, { unitTitle: string; text: string }>();
				for (const unit of course.sections) {
					for (const topic of unit.points) {
						byTopic.set(topic.id, { unitTitle: unit.title, text: topic.text });
					}
				}
				const queueEntries = scopedQueue(course, sitting.scope, ctx.chatId);
				const queue = queueEntries.slice(0, 30).map((entry) => {
					const info = byTopic.get(entry.pointId);
					return `${entry.pointId} · ${entry.reason} · ${info?.unitTitle ?? "?"} › ${info?.text ?? ""}`;
				});
				lines.push("", ...(queue.length > 0 ? ["Queue:", ...queue] : ["Queue: nothing left"]));

				if (sitting.kind === "frq" || sitting.kind === "mixed") {
					const eligible = eligibleRealQuestions(
						course,
						index,
						sitting.scope,
						ctx.chatId,
						course.realAttempts ?? [],
					);
					const paperPresent = paperPresence(ctx, course);
					if (eligible.length === 0) {
						lines.push("", "Real questions: none for this scope");
					} else {
						const listed = eligible.slice(0, 20).map((entry) => {
							const parts = entry.question.parts.map((part) => {
								const topic = part.topicId === undefined ? undefined : byTopic.get(part.topicId);
								return `${part.label}→${topic?.text ?? "none"}`;
							});
							const missing = paperPresent(entry.question.paperId)
								? ""
								: " · PAPER MISSING on this computer";
							return `${entry.question.id} · ${entry.used ? "used" : "unused"} · ${parts.join("; ")}${missing}`;
						});
						lines.push("", "Real questions:", ...listed);
					}

					// The topics the tutor must write its own question for: no
					// unused released question covers them. A question answered in
					// this chat counts as used, exactly as ap_question treats it, and so
					// do one skipped in this chat and one whose paper is missing on
					// this computer.
					const uncovered: string[] = [];
					for (const entry of queueEntries) {
						const covered =
							unusedReleasedCovering(ctx, paperPresent, eligible, entry.pointId) !== undefined;
						if (covered) continue;
						uncovered.push(`${entry.pointId} · ${byTopic.get(entry.pointId)?.text ?? ""}`);
						if (uncovered.length === 20) break;
					}
					if (uncovered.length > 0) {
						lines.push("", `Topics with no unused released question: ${uncovered.join("; ")}`);
					}
				}
			}
			return textResult(lines.join("\n"));
		},
	};
}

// ─── the figure gate shared by the question tools ───────────────────────────

/** The figure gate (stage 3): a figure must be a finished drawing of this
 *  chat that the tutor has actually looked at — in the saved record, or
 *  earlier in this same turn (the registry's per-turn set). Null = the
 *  figure may be used. Shared by both kinds that take a figure so the refusals can
 *  never drift. */
function figureProblem(
	ctx: ApToolContext,
	viewedThisTurn: ReadonlySet<string>,
	figure: string,
): string | null {
	const state = ctx.figures.state(figure);
	if (state === "unknown") return `figure ${figure} is not a figure drawn in this session`;
	if (state === "pending") {
		return `figure ${figure} is not finished yet — ask a question that needs no figure meanwhile`;
	}
	if (state === "failed") return `figure ${figure} could not be drawn`;
	if (!ctx.viewedFigures.has(figure) && !viewedThisTurn.has(figure)) {
		return `look at figure ${figure} with ap_view_figure before using it`;
	}
	return null;
}

// ─── the released-question availability rule ────────────────────────────────

/** Whether a question's paper is on THIS computer, checked once per paper:
 *  one call's checks share the answer instead of re-reading the folder. */
function paperPresence(ctx: ApToolContext, course: ApCourseRecord): (paperId: string) => boolean {
	const known = new Map<string, boolean>();
	return (paperId) => {
		let present = known.get(paperId);
		if (present === undefined) {
			present = ctx.papers.present(ctx.courseId, documentFile(course, paperId));
			known.set(paperId, present);
		}
		return present;
	};
}

/** The released question still standing in for a topic, or undefined: it is
 *  unused, covers the topic, was neither answered nor skipped in this chat
 *  (owner decision 2026-11-15: a skip no longer blocks the topic), and its
 *  paper is on THIS computer (ap_question refuses a missing paper, so a synced
 *  index on a computer without the PDFs must not block the written
 *  question). The cheap checks run first. Shared by ap_question's
 *  released-first refusal and ap_progress's "no unused released question"
 *  line so the two can never disagree. */
function unusedReleasedCovering(
	ctx: ApToolContext,
	paperPresent: (paperId: string) => boolean,
	eligible: readonly ApEligibleQuestion[],
	topicId: string,
): ApEligibleQuestion | undefined {
	return eligible.find(
		(entry) =>
			!entry.used &&
			entry.topicIds.includes(topicId) &&
			ctx.answeredFrqCount(entry.question.id) === 0 &&
			!ctx.skippedFrq(entry.question.id) &&
			paperPresent(entry.question.paperId),
	);
}

// ─── ap_pulled_examples (browser agent stage 6) ─────────────────────────────
// Wording approved by the owner 2026-11-29.

const PULLED_FIRST =
	"This unit has practice problems pulled from the learner's class sites. Read them with ap_pulled_examples first, then write your question in their style.";

export const apPulledExamplesInputObject = Type.Object({
	unitId: Type.String({ minLength: 1, description: "The unit's id from the course." }),
});

function apPulledExamplesTool(
	ctx: ApToolContext,
	pulled: ApPulledPort,
	readThisTurn: Set<string>,
): AgentTool<typeof apPulledExamplesInputObject> {
	return {
		name: "ap_pulled_examples",
		label: "ap_pulled_examples",
		description:
			"Read the practice problems the browsing agent pulled from the learner's class sites for one unit. They show how " +
			"the learner's class asks questions; use them as a style guide when you write your own question for that unit. " +
			"Never present them as released AP questions.",
		parameters: apPulledExamplesInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, apPulledExamplesInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const course = ctx.courses.get(ctx.courseId);
			const unitId = input.unitId.trim();
			const unit = course?.sections.find((section) => section.id === unitId);
			if (!course || !unit) return invalidInputResult("ap_pulled_examples", [`unknown unit ${unitId}`]);
			const { problems, files } = pulled.read(ctx.courseId, unitId);
			readThisTurn.add(unitId);
			if (problems.length === 0 && files.length === 0) {
				return toToolResult(`No practice problems have been pulled for ${unit.title}.`);
			}
			const parts = problems.map((p) => `--- ${p.name} ---\n${p.text.trim()}`);
			if (files.length > 0) parts.push(`Other saved files for this unit: ${files.join(", ")}`);
			return toToolResult(`Practice problems pulled for ${unit.title}:\n\n${parts.join("\n\n")}`);
		},
	};
}

// ─── ap_question ────────────────────────────────────────────────────────────

/** One question the sitting can show, whichever kind it is. */
type ApQuestion =
	| { tool: "ap_mcq"; input: ApMcqToolInput }
	| { tool: "ap_frq"; input: ApFrqToolInput }
	| { tool: "ap_frq_gen"; input: ApFrqGenToolInput };

/** What this turn has looked at so far; the saved record has only the turns
 *  before it. */
interface ThisTurn {
	viewedFigures: ReadonlySet<string>;
	pulledRead: ReadonlySet<string>;
}

interface QuestionCheck {
	/** This question was checked when an earlier call wrote it: only what may
	 *  have changed since is checked again. */
	waiting?: boolean;
	/** The question on screen before it: a released one there counts as used. */
	shown?: ApQuestion;
}

/** Why this question cannot be shown to the learner; empty when it can. */
function questionProblems(ctx: ApToolContext, turn: ThisTurn, question: ApQuestion, check: QuestionCheck = {}): string[] {
	const course = ctx.courses.get(ctx.courseId);
	const listingProblems = listingGateProblems(course, ctx.sitting, ctx.courseId);
	if (listingProblems.length > 0) return listingProblems;
	// The gate above returns only when course and sitting are present.
	const sitting = ctx.sitting!;
	const shownId = check.shown?.tool === "ap_frq" ? check.shown.input.questionId : undefined;
	const seen: ApToolContext = shownId === undefined
		? ctx
		: { ...ctx, answeredFrqCount: (id) => ctx.answeredFrqCount(id) + (id === shownId ? 1 : 0) };
	switch (question.tool) {
		case "ap_mcq":
			return mcqProblems(ctx, turn, course!, sitting, question.input);
		case "ap_frq":
			return releasedProblems(seen, course!, sitting, question.input);
		case "ap_frq_gen":
			return writtenProblems(seen, turn, course!, sitting, question.input, check.waiting === true);
	}
}

function mcqProblems(
	ctx: ApToolContext,
	turn: ThisTurn,
	course: ApCourseRecord,
	sitting: ApSitting,
	input: ApMcqToolInput,
): string[] {
	const topicProblems = topicGateProblems(course, sitting, input.topicId);
	if (topicProblems.length > 0) return topicProblems;
	const authoring = apMcqInputProblems(input);
	if (authoring.length > 0) return authoring;
	const figure = input.figure === undefined ? null : figureProblem(ctx, turn.viewedFigures, input.figure);
	return figure === null ? [] : [figure];
}

function releasedProblems(
	ctx: ApToolContext,
	course: ApCourseRecord,
	sitting: ApSitting,
	input: ApFrqToolInput,
): string[] {
	if (input.questionId.trim().length === 0) return ["questionId must not be blank"];
	if (sitting.kind === "mcq") return ["this sitting is multiple-choice only"];
	const index = ctx.index.get(ctx.courseId);
	if (!index) {
		return ["no released questions are indexed — save the released papers and index them with ap_index_papers first"];
	}
	const question = index.questions.find((candidate) => candidate.id === input.questionId);
	if (!question) {
		return [`question "${input.questionId}" is not in the question index — use an id from ap_progress`];
	}
	const inScope = question.parts.some(
		(part) => part.topicId !== undefined && topicInScope(course, sitting.scope, part.topicId),
	);
	if (!inScope) return [`question ${question.id} tests nothing in this sitting's scope`];
	const paperFile = documentFile(course, question.paperId);
	if (!ctx.papers.present(ctx.courseId, paperFile)) {
		return [
			`${documentLabel(course, question.paperId)} is not on this computer — the learner can download it from the course page`,
		];
	}
	// The released paper is a one-time question while unused eligible
	// questions remain. Only a used question with nothing else left may
	// be asked again.
	const eligible = eligibleRealQuestions(course, index, sitting.scope, ctx.chatId, course.realAttempts ?? []);
	// A question answered only in this chat (the course attempt is
	// recorded later, during grading) counts as used, exactly like one
	// the course record already has an attempt for.
	const used =
		(eligible.find((entry) => entry.question.id === question.id)?.used ?? false) ||
		ctx.answeredFrqCount(question.id) > 0;
	const nextUnused = eligible.find(
		(entry) =>
			!entry.used && entry.question.id !== question.id && ctx.answeredFrqCount(entry.question.id) === 0,
	);
	return used && nextUnused ? [`${question.id} was already answered; ask ${nextUnused.question.id} first`] : [];
}

function writtenProblems(
	ctx: ApToolContext,
	turn: ThisTurn,
	course: ApCourseRecord,
	sitting: ApSitting,
	input: ApFrqGenToolInput,
	waiting: boolean,
): string[] {
	if (sitting.kind === "mcq") return ["this sitting is multiple-choice only"];
	const authoring = apFrqGenInputProblems(input);
	if (authoring.length > 0) return authoring;

	// Every part's topic must exist in the confirmed list; a blank id is
	// not in it. The question then must touch the sitting's scope at
	// least once.
	const unknown = input.parts
		.filter((part) => !locateTopic(course, part.topicId))
		.map((part) => `part "${part.label.trim().toLowerCase()}": unknown topic ${part.topicId.trim()}`);
	if (unknown.length > 0) return unknown;
	if (!input.parts.some((part) => topicInScope(course, sitting.scope, part.topicId))) {
		return ["this question tests nothing in this sitting's scope"];
	}

	if (input.figure !== undefined) {
		const problem = figureProblem(ctx, turn.viewedFigures, input.figure);
		if (problem !== null) return [problem];
	}
	// The two rules below decide what to write, so they were settled when a
	// waiting question was written.
	if (waiting) return [];

	// PULLED PRACTICE FIRST (owner decision, browser agent stage 6): a
	// unit with problems pulled from the learner's class sites is
	// written in their style — read them this turn before writing.
	const pulledUnits = new Set(ctx.pulled?.units(ctx.courseId) ?? []);
	for (const part of input.parts) {
		const unitId = locateTopic(course, part.topicId)!.unit.id;
		if (pulledUnits.has(unitId) && !turn.pulledRead.has(unitId)) return [PULLED_FIRST];
	}

	// RELEASED FIRST (owner decision, stage 3): an unused released
	// question covering a part's topic wins. A topic missed in THIS
	// sitting is the retry the written question exists for. A released
	// question answered in this chat counts as used, exactly as
	// releasedProblems treats it, and so do one skipped in this chat (owner
	// decision 2026-11-15) and one whose paper is missing on this computer
	// (it could not be shown).
	const eligible = eligibleRealQuestions(
		course,
		ctx.index.get(ctx.courseId),
		sitting.scope,
		ctx.chatId,
		course.realAttempts ?? [],
	);
	const paperPresent = paperPresence(ctx, course);
	for (const part of input.parts) {
		const topic = locateTopic(course, part.topicId)!.topic;
		if (topic.status === "gap" && topic.history.at(-1)?.chatId === ctx.chatId) continue;
		const covering = unusedReleasedCovering(ctx, paperPresent, eligible, part.topicId);
		if (covering) {
			return [`a released question covers ${topic.text}: ask ${covering.question.id} as \`released\` first`];
		}
	}
	return [];
}

/** Why `next` may not follow the question on screen: it would ask the same
 *  thing again before the tutor knows how that one went. */
function repeatProblems(shown: ApQuestion, next: ApQuestion, topicsOf: (question: ApQuestion) => string[]): string[] {
	if (next.tool === "ap_frq") {
		return shown.tool === "ap_frq" && shown.input.questionId === next.input.questionId
			? [`${next.input.questionId} is the question being asked now — pick another, or leave \`next\` out when none is left`]
			: [];
	}
	const asked = new Set(topicsOf(shown));
	return topicsOf(next).every((topicId) => asked.has(topicId))
		? ["it tests only what the question being asked now tests — pick another open topic, or leave `next` out when none is left"]
		: [];
}

/** The learner's last answer must be on record before the sitting moves on:
 *  asking ends the turn, so a result left for later would be lost. */
function unrecordedAnswer(ctx: ApToolContext, answered: QuestionFold["answered"]): string[] {
	const course = ctx.courses.get(ctx.courseId);
	if (!answered || answered.dismissed || !course || !ctx.sitting) return [];
	const attempts = (course.realAttempts ?? []).filter((attempt) => attempt.chatId === ctx.chatId);
	const missing = (tool: string) => [
		`the learner's last answer is not recorded — call ${tool} for it first, then ap_question again`,
	];
	if (answered.tool === "ap_frq") {
		const { questionId } = answered.input as ApFrqToolInput;
		// Gone from the index since: nothing left to grade it against.
		if (!ctx.index.get(ctx.courseId)?.questions.some((question) => question.id === questionId)) return [];
		const recorded = attempts.filter((attempt) => attempt.questionId === questionId).length;
		return recorded >= ctx.answeredFrqCount(questionId) ? [] : missing("ap_record_frq");
	}
	if (answered.tool === "ap_frq_gen") {
		const questionId = apGenQuestionId(answered.toolCallId);
		return attempts.some((attempt) => attempt.questionId === questionId) ? [] : missing("ap_record_gen");
	}
	const { topicId } = answered.input as ApMcqToolInput;
	// Gone from the list or the scope since: nothing left to record it on.
	if (topicGateProblems(course, ctx.sitting, topicId).length > 0) return [];
	const recorded = locateTopic(course, topicId)!.topic.history.some(
		(attempt) => attempt.chatId === ctx.chatId && Date.parse(attempt.at) >= answered.at,
	);
	return recorded ? [] : missing("ap_record_result");
}

function apQuestionTool(ctx: ApToolContext, turn: ThisTurn): AgentTool<typeof apQuestionInputObject> {
	const refuse = (problems: string[]) => invalidInputResult(AP_QUESTION_TOOL, problems);
	const topicsOf = (question: ApQuestion): string[] => {
		if (question.tool === "ap_mcq") return [question.input.topicId.trim()];
		const parts = question.tool === "ap_frq_gen"
			? question.input.parts
			: (ctx.index.get(ctx.courseId)?.questions.find(({ id }) => id === question.input.questionId)?.parts ?? []);
		return parts.flatMap((part) => (part.topicId === undefined ? [] : [part.topicId.trim()]));
	};
	return {
		name: AP_QUESTION_TOOL,
		label: AP_QUESTION_TOOL,
		description:
			"Show the learner one question and write the question after it. `ask` is the question shown now and `next` is " +
			"the one after it, which they see the moment they answer. Once a question is waiting, leave `ask` out: the " +
			"call shows the waiting question and you only write the new `next`, which must not test only what the " +
			"question shown now tests. Each holds exactly one kind of question:\n" +
			"- `mcq`: one multiple-choice question you write on one topic in this sitting's scope. Exactly four options, " +
			"exactly one correct.\n" +
			"- `released`: one REAL released free-response question, by an id from ap_progress. Its original paper pages " +
			"and every part come from the index; the learner answers part by part and may attach photos of written work. " +
			"Refused when its paper is not on this computer, and once answered while an unused eligible one remains. The " +
			"rubric is NEVER included here: fetch it with ap_rubric after the learner has answered.\n" +
			"- `written`: one free-response question you write, when no unused released question covers the topic: a " +
			"title, a shared stem, and one to six parts (one or two for a retry after lost points), at least one of them " +
			"inside this sitting's scope. Refused while an unused released question still covers one of its topics; a " +
			"topic missed in this sitting may be retried here.\n" +
			"THE COMMITMENT RULE: correctAnswer, optionNotes, and each part's answer and rubric points are written before " +
			"the learner answers and never revised, and are NEVER shown to the learner. `figure`, when given, is a " +
			"finished drawing of this session that you have looked at with ap_view_figure. " +
			"ONE call per turn, after the last answer is recorded: call ap_question, then end your turn. Refused in the " +
			"setup session; free-response questions are refused in a multiple-choice sitting.",
		parameters: apQuestionInputObject,
		prepareArguments: (args: unknown) => healApQuestionArguments(args) as never,
		executionMode: "sequential",
		execute: async (toolCallId, input) => {
			const record = ctx.record();
			const { waiting, answered } = askedQuestions(record, toolCallId);
			const unrecorded = unrecordedAnswer(ctx, answered);
			if (unrecorded.length > 0) return refuse(unrecorded);

			const ask = apQuestionOf(input.ask) as ApQuestion | undefined;
			const next = apQuestionOf(input.next) as ApQuestion | undefined;
			for (const [slot, given, question] of [["ask", input.ask, ask], ["next", input.next, next]] as const) {
				if (given !== undefined && !question) return refuse([`${slot}: give exactly one of \`mcq\`, \`released\` or \`written\``]);
			}
			const parsed = waiting ? parseQuestionInput(waiting.tool, waiting.input) : undefined;
			const written = parsed ? ({ tool: waiting!.tool, input: parsed } as ApQuestion) : undefined;
			const shown = ask ?? written;
			if (!shown) return refuse(["no question is waiting — put the question to show now in `ask`"]);
			// They may already be answering it.
			if (
				ask && written && upcomingQuestionOf(record, toolCallId) &&
				questionProblems(ctx, turn, written, { waiting: true }).length === 0
			) {
				return refuse(["the learner already sees the waiting question — leave `ask` out and write only `next`"]);
			}
			const problems = questionProblems(ctx, turn, shown, { waiting: !ask });
			if (problems.length > 0) {
				return refuse(
					ask ? problems : [`the waiting question can no longer be asked (${problems.join("; ")}) — put a fresh one in \`ask\``],
				);
			}
			if (next) {
				const repeats = repeatProblems(shown, next, topicsOf);
				const nextProblems = repeats.length > 0 ? repeats : questionProblems(ctx, turn, next, { shown });
				if (nextProblems.length > 0) return refuse(nextProblems.map((problem) => `next: ${problem}`));
			}
			return questionResult();
		},
	};
}

// ─── ap_rubric ──────────────────────────────────────────────────────────────

const apRubricInputObject = Type.Object({
	questionId: Type.String({
		description:
			"REQUIRED — the released question the learner just answered, as named in their answer.",
	}),
});

function apRubricTool(ctx: ApToolContext): AgentTool<typeof apRubricInputObject> {
	return {
		name: "ap_rubric",
		label: "ap_rubric",
		description:
			"Read the official rubric of a released free-response question AFTER the learner has answered it: each " +
			"part with its topic and every scoring point, then the question text (from the paper on this computer, " +
			"at most 15 pages) and the scoring guideline's own text for this question's scoring pages (at most 15 " +
			"pages). The whole result is capped at 60,000 characters; the points always come first and are never " +
			"cut. The learner NEVER sees this — it is grading material only, and the answer card stays hidden until " +
			"ap_record_frq records the grading. Refused before the learner has answered this question in this chat " +
			"(`answeredFrq`).",
		parameters: apRubricInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, apRubricInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, input, signal) => {
			if ((input.questionId ?? "").trim().length === 0) {
				return invalidInputResult("ap_rubric", ["questionId must not be blank"]);
			}
			// THE SECRECY GATE: no rubric before the answer.
			if (ctx.answeredFrq(input.questionId) !== "answered") {
				return invalidInputResult("ap_rubric", [
					"the rubric is available only after the learner has answered this question",
				]);
			}
			const course = ctx.courses.get(ctx.courseId);
			if (!course) return invalidInputResult("ap_rubric", [`course "${ctx.courseId}" was not found`]);
			const index = ctx.index.get(ctx.courseId);
			const question = index?.questions.find((candidate) => candidate.id === input.questionId);
			if (!question) {
				return invalidInputResult("ap_rubric", [
					`question "${input.questionId}" is not in the question index — use an id from ap_progress`,
				]);
			}

			// Page extractions run under the same serverExecute guard as the
			// registry's pdf_extract (30s timeout + abort cascade). A timeout or
			// unreadable file falls through to the one honest line; the rubric
			// itself is still returned.
			const readPages = async (fileName: string, pages: number[]): Promise<string> => {
				const extract = serverExecute("ap_rubric", apRubricInputObject, async () =>
					pdfExtract(path.join(ctx.papers.dir(ctx.courseId), fileName), pages.join(",")),
				);
				const extracted = await extract("ap_rubric_page", { questionId: input.questionId }, signal);
				return (extracted.content[0] as { text: string }).text.trim();
			};

			const lines: string[] = [apQuestionTitle(question)];
			// The points come before any extracted text: the whole-result cap
			// below must never cut a rubric point.
			for (const part of question.parts) {
				const topic = part.topicId === undefined ? undefined : locateTopic(course, part.topicId)?.topic;
				lines.push("", `(${part.label}) topic: ${topic?.text ?? "none"}`);
				for (const point of part.points) lines.push(`${point.id}: ${point.text}`);
			}

			// The question's own pages are capped like the guideline's.
			const paperFile = documentFile(course, question.paperId);
			const paperLabel = documentLabel(course, question.paperId);
			const questionPages = question.pages.slice(0, AP_PDF_EXTRACT_MAX_PAGES);
			const questionCapped = question.pages.length > AP_PDF_EXTRACT_MAX_PAGES;
			if (!ctx.papers.present(ctx.courseId, paperFile)) {
				lines.push("", `${paperLabel} is not on this computer — the question's text cannot be read here.`);
			} else {
				lines.push(
					"",
					`Question text (pages ${questionPages.join(", ")}${questionCapped ? "; first 15 pages" : ""}):`,
				);
				try {
					lines.push(await readPages(paperFile, questionPages));
				} catch {
					lines.push(`${paperLabel} could not be read on this computer — the question's text is unavailable.`);
				}
			}

			// THE GUIDELINE TEXT, not a pointer: during a sitting the pdf tools
			// cannot open the scoring file (gateScoringGuideline), so ap_rubric
			// itself must carry what the tutor grades against.
			const scoringFile = documentFile(course, question.scoringId);
			const scoringLabel = documentLabel(course, question.scoringId);
			const scoringPages = question.scoringPages.slice(0, AP_PDF_EXTRACT_MAX_PAGES);
			const capped = question.scoringPages.length > AP_PDF_EXTRACT_MAX_PAGES;
			lines.push(
				"",
				`Scoring guideline text (pages ${scoringPages.join(", ")}${capped ? "; first 15 pages" : ""}):`,
			);
			if (!ctx.papers.present(ctx.courseId, scoringFile)) {
				lines.push(`${scoringLabel} is not on this computer — the scoring guideline cannot be read here.`);
			} else {
				try {
					lines.push(await readPages(scoringFile, scoringPages));
				} catch {
					lines.push(
						`${scoringLabel} could not be read on this computer — the scoring guideline text is unavailable.`,
					);
				}
			}
			const text = lines.join("\n");
			if (text.length <= AP_RUBRIC_MAX_CHARS) return proseResult(text);
			return proseResult(text.slice(0, AP_RUBRIC_MAX_CHARS - AP_RUBRIC_TRUNCATED.length) + AP_RUBRIC_TRUNCATED);
		},
	};
}

// ─── ap_view_photo ──────────────────────────────────────────────────────────

const apViewPhotoInputObject = Type.Object({
	path: Type.String({
		description:
			"REQUIRED — the local path of one photo of the learner's written work, exactly as the answer result listed it.",
	}),
});

/** Look at one photo of the learner's written work. The image rides the read
 *  tool's escape hatch (a native image content part); a model that cannot see
 *  images gets one honest sentence instead. Any guard refusal (missing file,
 *  oversized, unsupported format) is returned as a NORMAL result — the tutor
 *  can say so and grade the dictated answer only. `model` is rebound per
 *  engine in teacher-agent.ts, exactly like read. */
export function createApViewPhotoTool(model?: ReadModel): AgentTool<typeof apViewPhotoInputObject> {
	return {
		name: "ap_view_photo",
		label: "ap_view_photo",
		description:
			"Look at one photo of the learner's written free-response work (jpg, png, gif, webp or bmp; at most " +
			"25 MiB). Use it only for a photo the learner's answer result lists. If the file cannot be opened the " +
			"reason is returned as the result — say so and grade the dictated answer only. This model receives the " +
			"image as an attachment when it can see images.",
		parameters: apViewPhotoInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, apViewPhotoInputObject) as never,
		executionMode: "sequential",
		execute: serverExecute("ap_view_photo", apViewPhotoInputObject, async ({ path: rawPath }, { signal }) => {
			if (model && !model.input.includes("image")) {
				return { text: "This model cannot see images. Say so, and grade the dictated answer only." };
			}
			try {
				const image = await loadLearnerImage(rawPath, signal);
				return {
					text: "Photo of the learner's written work.",
					images: [{ data: image.data, mimeType: image.mimeType }],
				};
			} catch (error) {
				return { text: error instanceof Error ? error.message : String(error) };
			}
		}),
	};
}

/** The unwrapped tool (teacher-agent rebinds its execute to the live model). */
export const apViewPhotoTool = createApViewPhotoTool();

// ─── ap_view_figure ─────────────────────────────────────────────────────────

const apViewFigureInputObject = Type.Object({
	figure: Type.String({
		description:
			"REQUIRED — the job id of the finished drawing to look at, exactly as the drawing job's result gives it. " +
			"A blank id is refused. Refused for an id that is not a figure drawn in this session, for a drawing " +
			"that is not finished yet and for a drawing that could not be drawn.",
	}),
});

/** A per-turn ap_view_figure: it owns this turn's viewed set, so each
 *  registry has its own instance. `bindModel` swaps in the session's live
 *  model, the way teacher-agent rebinds read and ap_view_photo. */
export interface ApViewFigureTool extends AgentTool<any> {
	bindModel(model?: ReadModel): AgentTool<any>;
}

/** Whether this is the app's own ap_view_figure tool (not a caller's test
 *  registry stand-in with the same name). */
export function isApViewFigureTool(tool: AgentTool<any>): tool is ApViewFigureTool {
	return tool.name === "ap_view_figure" && typeof (tool as unknown as { bindModel?: unknown }).bindModel === "function";
}

/**
 * Look at one finished drawing of this session. The PNG rides the tool
 * result's native image content part, exactly as ap_view_photo returns a
 * photo, and a model that cannot see images gets one honest sentence
 * instead — without
 * the id being remembered as viewed, because nothing was checked. A state
 * refusal and a blank id are retryable tool errors; a rasteriser failure is
 * returned as a normal result, exactly like ap_view_photo's file errors.
 * `model` is rebound per engine in teacher-agent.ts.
 */
export function createApViewFigureTool(
	figures: ApFiguresPort,
	viewed: Set<string>,
	model?: ReadModel,
): ApViewFigureTool {
	const bound: { current?: ReadModel } = { current: model };
	return {
		name: "ap_view_figure",
		label: "ap_view_figure",
		description:
			"Look at one finished figure the drawing tool produced in this session, by its job id, exactly as the " +
			"learner will see it in a question. Call it after the drawing job has finished and check every value, " +
			"label and direction against the question you intend to ask; a question accepts only a figure you have " +
			"looked at this way. Refused for an id that is not a figure drawn in this session, for a drawing that is " +
			"not finished yet and for a drawing that could not be drawn. This model receives the image as an " +
			"attachment when it can see images; a model that cannot see images cannot check a figure, so pose " +
			"questions without one.",
		parameters: apViewFigureInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, apViewFigureInputObject) as never,
		executionMode: "sequential",
		bindModel(next?: ReadModel) {
			bound.current = next;
			return this;
		},
		execute: async (_toolCallId, rawInput, signal) => {
			// The agent loop validates against the schema above; the loose
			// AgentTool<any> surface needs this narrowing here.
			const input = rawInput as { figure: string };
			if ((input.figure ?? "").trim().length === 0) {
				return invalidInputResult("ap_view_figure", ["figure must not be blank"]);
			}
			const state = figures.state(input.figure);
			if (state === "unknown") {
				return invalidInputResult("ap_view_figure", [
					`figure ${input.figure} is not a figure drawn in this session`,
				]);
			}
			if (state === "pending") {
				return invalidInputResult("ap_view_figure", [`figure ${input.figure} is not finished yet`]);
			}
			if (state === "failed") {
				return invalidInputResult("ap_view_figure", [`figure ${input.figure} could not be drawn`]);
			}
			if (bound.current && !bound.current.input.includes("image")) {
				return toToolResult({
					text: "This model cannot see images, so the figure cannot be checked. Pose the question without a figure.",
				});
			}
			try {
				signal?.throwIfAborted();
				const png = await figures.png(input.figure);
				// Remembered only once the image has actually been produced:
				// the tutor has now seen what the learner will see.
				viewed.add(input.figure);
				return toToolResult({
					text: viewedFigureText(input.figure),
					images: [{ data: png.toString("base64"), mimeType: "image/png" }],
				});
			} catch (error) {
				return toToolResult({ text: error instanceof Error ? error.message : String(error) });
			}
		},
	};
}

// ─── the shared per-point recording ─────────────────────────────────────────

/** The recording both free-response tools share (stage 2's released question
 *  and stage 3's generated one): build the attempt from the submitted grading
 *  (every part empty for a dontKnow), score it against the committed rubric,
 *  fold each tagged topic into the course record, and return the score card's
 *  text and details. A store failure is the calling tool's retryable input
 *  error. `title` is the question's visible name. */
function recordFreeResponse(
	ctx: ApToolContext,
	toolName: string,
	course: ApCourseRecord,
	questionId: string,
	title: string,
	scoringQuestion: Pick<ApRealQuestion, "parts">,
	givenParts: { label: string; earned: string[] }[],
	input: { dontKnow?: boolean; explanation?: string; photoReading?: string },
): AgentToolResult<unknown> {
	const dontKnow = input.dontKnow === true;
	const explanation = input.explanation?.trim() ?? "";
	const photoReading = input.photoReading?.trim() ?? "";
	const knownTopicIds = new Set(
		course.sections.flatMap((unit) => unit.points.map((topic) => topic.id)),
	);
	const attempt: ApRealAttempt = {
		questionId,
		chatId: ctx.chatId,
		at: new Date().toISOString(),
		...(dontKnow ? { dontKnow: true } : {}),
		parts: dontKnow
			? scoringQuestion.parts.map((part) => ({ label: part.label, earned: [] }))
			: givenParts.map((part) => ({ label: part.label, earned: [...part.earned] })),
	};
	const score = scoreAttempt(scoringQuestion, attempt, knownTopicIds);
	const { answered } = askedQuestions(ctx.record());
	const photos = (answered?.details as { photos?: unknown[] } | undefined)?.photos ?? [];
	const unsaid: string[] = [];
	if (photos.length > 0 && photoReading === "") {
		unsaid.push("the answer came with photos — put what you read from them in `photoReading`; the learner sees it with the score");
	}
	if (score.earned < score.total && explanation === "") {
		unsaid.push("points were lost — put the correct answer to each part that lost points, and why, in `explanation`; the learner sees it with the score");
	}
	if (unsaid.length > 0) return invalidInputResult(toolName, unsaid);
	let updated: ApCourseRecord;
	try {
		updated = ctx.attempts.record(ctx.courseId, attempt, score.topics);
	} catch (error) {
		return invalidInputResult(toolName, [error instanceof Error ? error.message : String(error)]);
	}

	const lines: string[] = [`${title}: ${score.earned}/${score.total} points.`];
	for (const part of score.parts) lines.push(`(${part.label}) ${part.earned}/${part.total}`);
	for (const topic of score.topics) {
		const status = locateTopic(updated, topic.topicId)?.topic.status ?? "unknown";
		lines.push(`Topic ${topic.topicId} is now ${status}.`);
	}
	const ready = readiness(updated);
	const totals = ready.sections.reduce(
		(acc, unit) => ({ solid: acc.solid + unit.solid, total: acc.total + unit.total }),
		{ solid: 0, total: 0 },
	);
	lines.push(
		`Overall readiness: ${pct(totals.solid, totals.total)} (${totals.solid}/${totals.total} points solid).`,
	);

	return {
		content: [{ type: "text" as const, text: lines.join("\n") }],
		details: {
			questionId,
			title,
			earned: score.earned,
			total: score.total,
			...(photoReading === "" ? {} : { photoReading }),
			...(explanation === "" ? {} : { explanation }),
			parts: score.parts.map((part) => ({
				label: part.label,
				earned: part.earned,
				total: part.total,
				...(part.topicId === undefined
					? {}
					: { topicText: locateTopic(updated, part.topicId)?.topic.text ?? "none" }),
				outcome: part.topicId === undefined ? "not counted" : part.complete ? "earned" : "missed",
			})),
		},
	};
}

// ─── ap_record_frq ──────────────────────────────────────────────────────────

/** What the learner reads with the score. */
const toldWithScore = {
	photoReading: Type.Optional(
		Type.String({
			description:
				"REQUIRED when the answer came with photos: what you read from them, part by part, written to the learner so " +
				"they can spot a misreading. If a photo is unreadable, or you cannot see images, say so here.",
		}),
	),
	explanation: Type.Optional(
		Type.String({
			description:
				"REQUIRED when any point was lost, or for dontKnow: for each part that lost points, the correct answer, which " +
				"points were lost and exactly why, written to the learner. Leave it out when every point was earned.",
		}),
	),
};

const apRecordFrqInputObject = Type.Object({
	questionId: Type.String({
		description: "REQUIRED — the released question the learner answered, as named in their answer.",
	}),
	dontKnow: Type.Optional(
		Type.Boolean({
			description:
				'Set true when the learner said "I don\'t know" instead of attempting the question; every part ' +
				"then scores zero and every tagged topic is recorded as dontKnow. Omit `parts` in that case.",
		}),
	),
	parts: Type.Optional(
		Type.Array(
			Type.Object({
				label: Type.String({ description: "REQUIRED — one part label from ap_rubric, e.g. \"a\"." }),
				earned: Type.Array(Type.String(), {
					description:
						"REQUIRED — the ids of the rubric points this part earned, exactly as ap_rubric lists them " +
						"(empty when none). An omitted part is refused.",
				}),
			}),
			{
				description:
					"The grading for EVERY part of the question, point by point against the official rubric. " +
					"Required unless dontKnow is true; when given with dontKnow it is still validated. A right " +
					"answer reached by flawed reasoning earns no point.",
			},
		),
	),
	...toldWithScore,
});

function apRecordFrqTool(ctx: ApToolContext): AgentTool<typeof apRecordFrqInputObject> {
	return {
		name: "ap_record_frq",
		label: "ap_record_frq",
		description:
			"Record the learner's graded free-response answer point by point against the official rubric, once per " +
			"answer, after ap_rubric. Pass every part with the rubric point ids it earned, or dontKnow alone to " +
			"score every part zero. When parts are given with dontKnow they are still validated. Validates " +
			"the grading with the shared attemptProblems rule, folds each tagged topic to correct/wrong/dontKnow in " +
			"the course record, and returns the score card details for the UI: question id and title, earned/total, " +
			"and one row per part with its outcome (earned, missed, or not counted when the part has no listed " +
			"topic). Refused before the learner has answered this question and when the answer is already recorded.",
		parameters: apRecordFrqInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, apRecordFrqInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			if ((input.questionId ?? "").trim().length === 0) {
				return invalidInputResult("ap_record_frq", ["questionId must not be blank"]);
			}
			if (ctx.answeredFrq(input.questionId) !== "answered") {
				return invalidInputResult("ap_record_frq", [
					"the learner has not answered this question in this session — ask it first",
				]);
			}
			// THE ONCE-PER-ANSWER GATE: the course file is re-read here (the
			// port re-reads it in production), so a grading recorded earlier in
			// this same turn is already visible. Each real answered pose of the
			// question earns exactly one recording.
			const course = ctx.courses.get(ctx.courseId);
			if (!course) {
				return invalidInputResult("ap_record_frq", [`course "${ctx.courseId}" was not found`]);
			}
			const recorded = (course.realAttempts ?? []).filter(
				(attempt) => attempt.questionId === input.questionId && attempt.chatId === ctx.chatId,
			).length;
			if (recorded >= ctx.answeredFrqCount(input.questionId)) {
				return invalidInputResult("ap_record_frq", [
					"the learner's answer to this question is already recorded",
				]);
			}
			const index = ctx.index.get(ctx.courseId);
			const question = index?.questions.find((candidate) => candidate.id === input.questionId);
			if (!question) {
				return invalidInputResult("ap_record_frq", [
					`question "${input.questionId}" is not in the question index — use an id from ap_progress`,
				]);
			}
			const givenParts = input.parts ?? [];
			// A dontKnow grading may omit parts; parts that ARE given are
			// validated exactly as when attempting the question.
			if (!input.dontKnow || givenParts.length > 0) {
				const problems = attemptProblems(question, givenParts);
				if (problems.length > 0) return invalidInputResult("ap_record_frq", problems);
			}

			return recordFreeResponse(
				ctx,
				"ap_record_frq",
				course,
				question.id,
				apQuestionTitle(question),
				question,
				givenParts,
				input,
			);
		},
	};
}

// ─── ap_record_gen ──────────────────────────────────────────────────────────

const apRecordGenInputObject = Type.Object({
	dontKnow: Type.Optional(
		Type.Boolean({
			description:
				'Set true when the learner said "I don\'t know" instead of attempting the question; every part ' +
				"then scores zero and every tagged topic is recorded as dontKnow. Omit `parts` in that case.",
		}),
	),
	parts: Type.Optional(
		Type.Array(
			Type.Object({
				label: Type.String({
					description: 'REQUIRED — one part label from the generated question you posed, e.g. "a".',
				}),
				earned: Type.Array(Type.String(), {
					description:
						'REQUIRED — the ids of the committed rubric points this part earned, in the form ' +
						'`<label><n>` (for part "a": "a1", "a2"; empty when none). An omitted part is refused.',
				}),
			}),
			{
				description:
					"The grading for EVERY part of the generated question, point by point against the rubric you " +
					"committed when you wrote it. Required unless dontKnow is true; when given with dontKnow it is " +
					"still validated. A right answer reached by flawed reasoning earns no point.",
			},
		),
	),
	...toldWithScore,
});

function apRecordGenTool(ctx: ApToolContext): AgentTool<typeof apRecordGenInputObject> {
	return {
		name: "ap_record_gen",
		label: "ap_record_gen",
		description:
			"Record the learner's graded answer to the generated free-response question they answered most recently " +
			"in this chat, point by point against the rubric you committed when you wrote it. Pass every part with " +
			"the rubric point ids it earned (a part's points are `<label>1`, `<label>2`, … in the order you " +
			"committed them), or dontKnow alone to score every part zero. When parts are given with dontKnow they " +
			"are still validated. The committed answers and rubric points are NEVER shown to the learner. Validates " +
			"the grading with the shared attemptProblems rule, folds each tagged topic to correct/wrong/dontKnow in " +
			"the course record, and returns the score card details for the UI: question id and title, earned/total, " +
			"and one row per part with its outcome (earned, missed, or not counted when the part has no listed " +
			"topic). `parts` is REQUIRED unless dontKnow is true. Refused before any generated question has been " +
			"answered in this session, when that answer is already recorded, and for a grading that does not match " +
			"the committed rubric.",
		parameters: apRecordGenInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, apRecordGenInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			// The newest ANSWERED generated question is the one being graded;
			// it need not be the one on screen, and poses still waiting for an
			// answer are ignored.
			const generated = ctx.generatedFrqs.filter((entry) => entry.answered).at(-1);
			if (!generated) {
				return invalidInputResult("ap_record_gen", [
					"no generated free-response question has been answered in this session",
				]);
			}
			// THE ONCE-PER-ANSWER GATE: the course file is re-read here (the
			// port re-reads it in production), so a grading recorded earlier in
			// this same turn is already visible.
			const course = ctx.courses.get(ctx.courseId);
			if (!course) {
				return invalidInputResult("ap_record_gen", [`course "${ctx.courseId}" was not found`]);
			}
			const questionId = apGenQuestionId(generated.toolCallId);
			const recorded = (course.realAttempts ?? []).some(
				(attempt) => attempt.questionId === questionId && attempt.chatId === ctx.chatId,
			);
			if (recorded) {
				return invalidInputResult("ap_record_gen", ["that question is already recorded"]);
			}
			const scoringQuestion = generatedScoringQuestion(generated.input);
			const givenParts = input.parts ?? [];
			// A dontKnow grading may omit parts; parts that ARE given are
			// validated exactly as when attempting the question.
			if (!input.dontKnow || givenParts.length > 0) {
				const problems = attemptProblems(scoringQuestion, givenParts);
				if (problems.length > 0) return invalidInputResult("ap_record_gen", problems);
			}
			return recordFreeResponse(
				ctx,
				"ap_record_gen",
				course,
				questionId,
				generated.input.title,
				scoringQuestion,
				givenParts,
				input,
			);
		},
	};
}

// ─── ap_retag_part ──────────────────────────────────────────────────────────

const apRetagPartInputObject = Type.Object({
	questionId: Type.String({
		description: "REQUIRED — the released question whose part tag is wrong, exactly as ap_progress lists it.",
	}),
	part: Type.String({ description: "REQUIRED — the lettered part to retag, e.g. \"a\"." }),
	topicId: Type.String({
		description:
			'REQUIRED — the confirmed topic id this part really tests, or the empty string "" to remove the tag ' +
			"(the part then counts for no topic). A topic id not in the confirmed list is refused.",
	}),
});

function apRetagPartTool(ctx: ApToolContext): AgentTool<typeof apRetagPartInputObject> {
	return {
		name: "ap_retag_part",
		label: "ap_retag_part",
		description:
			"Correct one part's topic tag in the synced released-question index, at the learner's request: pass the " +
			"confirmed topic id it really tests, or \"\" to remove the tag. Allowed in any AP session (setup or " +
			"sitting), but not while THAT question is on screen — wait for its answer first. Refused for a topic id " +
			"not in the confirmed list and for an unknown question or part.",
		parameters: apRetagPartInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, apRetagPartInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			if (ctx.answeredFrq(input.questionId) === "pending") {
				return invalidInputResult("ap_retag_part", [
					"a question on screen cannot be retagged — wait for the answer",
				]);
			}
			const course = ctx.courses.get(ctx.courseId);
			if (!course) return invalidInputResult("ap_retag_part", [`course "${ctx.courseId}" was not found`]);
			const topicId = input.topicId.trim();
			if (topicId.length > 0 && !locateTopic(course, topicId)) {
				return invalidInputResult("ap_retag_part", [
					`topicId "${topicId}" is not in the confirmed list — use an id from the list the learner confirmed`,
				]);
			}
			try {
				ctx.index.retagPart(
					ctx.courseId,
					input.questionId,
					input.part,
					topicId.length > 0 ? topicId : undefined,
				);
			} catch (error) {
				return invalidInputResult("ap_retag_part", [
					error instanceof Error ? error.message : String(error),
				]);
			}
			const question = ctx.index.get(ctx.courseId)?.questions.find((candidate) => candidate.id === input.questionId);
			const title = question ? apQuestionTitle(question) : input.questionId;
			if (topicId.length === 0) {
				return proseResult(`Part (${input.part}) of ${title} is now untagged.`);
			}
			const topicText = locateTopic(course, topicId)?.topic.text ?? topicId;
			return proseResult(`Part (${input.part}) of ${title} is now tagged to ${topicText}.`);
		},
	};
}

// ─── ap_record_result ───────────────────────────────────────────────────────

export const apRecordResultInputObject = Type.Object({
	topicId: Type.String({
		description: "REQUIRED — the topic this outcome belongs to; validated against the confirmed list and the sitting's scope.",
	}),
	result: Type.Union([Type.Literal("correct"), Type.Literal("wrong"), Type.Literal("dontKnow")], {
		description:
			"REQUIRED — the graded outcome as a bare word: correct, wrong, or dontKnow. A right option reached by " +
			"flawed reasoning is never correct; neither is a hint-assisted or self-assessed answer.",
	}),
});

const apSittingResultInputObject = Type.Object({
	...apRecordResultInputObject.properties,
	explanation: Type.Optional(
		Type.String({
			description:
				"REQUIRED when the result is wrong or dontKnow: the right answer and exactly where the thinking went wrong, in " +
				"one or two sentences written to the learner; for a right pick with flawed reasoning, the flaw. This is what " +
				"they read. Leave it out when the result is correct: they see a ✓.",
		}),
	),
});

function apRecordResultTool(ctx: ApToolContext): AgentTool<typeof apSittingResultInputObject> {
	return {
		name: "ap_record_result",
		label: "ap_record_result",
		description:
			"Record the learner's graded outcome for one topic: correct, wrong, or dontKnow. Updates the topic's " +
			"status and returns it plus overall readiness. Refused in the setup session, before the list is " +
			"confirmed, and for a topic id not in the sitting's scope. Call it once per multiple-choice answer, right " +
			"after grading and before ap_question, in the same reply. The learner reads the verdict from this call: a ✓, " +
			"or your `explanation`.",
		parameters: apSittingResultInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, apSittingResultInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const course = ctx.courses.get(ctx.courseId);
			const sitting = ctx.sitting;
			const listingProblems = listingGateProblems(course, sitting, ctx.courseId);
			if (listingProblems.length > 0) return invalidInputResult("ap_record_result", listingProblems);
			const topicProblems = topicGateProblems(course!, sitting!, input.topicId);
			if (topicProblems.length > 0) return invalidInputResult("ap_record_result", topicProblems);

			const explanation = input.explanation?.trim() ?? "";
			if (input.result !== "correct" && explanation === "") {
				return invalidInputResult("ap_record_result", [
					"put what was missed, including the right answer, in `explanation` — it is what the learner reads",
				]);
			}

			const updated = ctx.courses.recordResult(ctx.courseId, input.topicId, input.result, ctx.chatId);
			const located = locateTopic(updated, input.topicId);
			const ready = readiness(updated);
			const totals = ready.sections.reduce(
				(acc, unit) => ({ solid: acc.solid + unit.solid, total: acc.total + unit.total }),
				{ solid: 0, total: 0 },
			);
			const text =
				`Topic ${input.topicId} is now ${located?.topic.status ?? "unknown"}.\n` +
				`Overall readiness: ${pct(totals.solid, totals.total)} (${totals.solid}/${totals.total} points solid).`;
			const verdict: RecordedVerdict = {
				text,
				result: input.result,
				...(input.result === "correct" ? {} : { explanation }),
			};
			return { content: [{ type: "text", text }], details: verdict };
		},
	};
}

// ─── ap_index_papers ────────────────────────────────────────────────────────

const AP_INDEX_SITTING_REFUSAL =
	"Papers are indexed only in a setup or papers session, not during a sitting.";
const AP_INDEX_UNCONFIRMED_REFUSAL = "confirm the unit and topic list first — questions are tagged against it";
const AP_INDEX_ACK =
	"This call is fire-and-forget: continue your turn and do not wait, poll, or mention waiting. " +
	"Each saved released paper is read once with its scoring guideline; the indexing result arrives later as a " +
	"new message. Tell the learner the papers are being indexed.";

/**
 * Start the background indexing job (AP prep stage 2): every saved released
 * `frq` paper with its `scoring` guideline is read once into the synced
 * question index. No parameters — the job reads the course record. The same
 * async protocol as the pdf job: create the record, fire the runner, return
 * the ack.
 */
function apIndexPapersTool(ctx: ApToolContext, jobs: JobToolContext): AgentTool<typeof emptyInputObject> {
	return {
		name: "ap_index_papers",
		label: "ap_index_papers",
		description:
			"Index the course's saved released free-response papers: one background job reads every saved `frq` " +
			"paper with its `scoring` guideline once and records each question's pages, lettered parts, topic tags " +
			"and rubric points in the synced question index. Call it once after saving papers; existing indexed " +
			"papers are skipped, so calling it again only indexes what is new. Refused in a sitting and until the " +
			"unit and topic list is confirmed. The call is ASYNC and fire-and-forget — it resolves immediately; " +
			"the indexing result arrives later as a new message. Tell the learner indexing has started.",
		parameters: emptyInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, emptyInputObject) as never,
		executionMode: "sequential",
		execute: async (toolCallId) => {
			if (ctx.sitting) return invalidInputResult("ap_index_papers", [AP_INDEX_SITTING_REFUSAL]);
			const course = ctx.courses.get(ctx.courseId);
			if (!course) return invalidInputResult("ap_index_papers", [`course "${ctx.courseId}" was not found`]);
			if (!course.planConfirmed) {
				return invalidInputResult("ap_index_papers", [AP_INDEX_UNCONFIRMED_REFUSAL]);
			}
			return textResult(
				dispatchJob(jobs, "ap_index", toolCallId, AP_INDEX_ACK, { courseId: ctx.courseId }),
			);
		},
	};
}

// ─── the page-capped pdf_extract ────────────────────────────────────────────

/**
 * Wrap the generic pdf_extract for AP: a call that resolves to more than
 * AP_PDF_EXTRACT_MAX_PAGES pages — including `all` on a longer document — is
 * refused before any extraction, as a retryable input problem. Requests within
 * the cap, and a document of 15 pages or fewer, behave exactly as before. The
 * tool's name, schema and description are unchanged; `pageCount` is the
 * pdfPageCount seam (injectable for tests).
 */
export function capPdfExtract(
	tool: AgentTool<any>,
	dir: string,
	pageCount: (filePath: string) => Promise<number> = pdfPageCount,
): AgentTool<any> {
	return {
		...tool,
		execute: async (toolCallId, input, signal, onUpdate) => {
			const params = input as { path?: unknown; pages?: unknown } | null;
			const filePath = typeof params?.path === "string" ? params.path : null;
			const pages = typeof params?.pages === "string" ? params.pages : null;
			if (filePath !== null && pages !== null) {
				const root = path.resolve(dir) + path.sep;
				const scoped = path.resolve(dir, filePath);
				if (scoped.startsWith(root)) {
					try {
						const total = await pageCount(scoped);
						if (parsePageSpec(pages, total).length > AP_PDF_EXTRACT_MAX_PAGES) {
							return invalidInputResult("pdf_extract", [AP_PDF_EXTRACT_REFUSAL]);
						}
					} catch {
						// An unreadable path falls through to the tool's own error, unchanged.
					}
				}
			}
			return tool.execute(toolCallId, input, signal, onUpdate);
		},
	};
}

// ─── the scoring-guideline gate on the three pdf readers ────────────────────

/**
 * During a sitting, the AP pdf readers may open ONLY the course description
 * and released papers — never the scoring guideline, which reaches the tutor
 * through ap_rubric after the answer. The target is resolved exactly as the
 * wrapped tool resolves it (inside the papers folder), must sit directly in
 * that folder (no subfolders), and is matched against the course record's
 * `ced`/`frq` documents by basename, case-insensitively and after trimming
 * trailing dots and spaces (Windows strips those when opening a file, so a
 * trailing-dot spelling names the same file; an 8.3 short name names it too
 * but is not an allowlisted name). Anything else is refused. A setup or
 * papers session (no sitting) behaves exactly as before. When the call is
 * allowed, the canonical stored file name is passed to the wrapped tool.
 * The tool's name, schema and description are unchanged.
 */
export const AP_SCORING_GUIDELINE_REFUSAL =
	"During a sitting only the course description and released papers can be read. The scoring guideline reaches you through ap_rubric after the learner answers.";

/** Windows file-name spelling for comparison: case-insensitive, no trailing
 *  dots or spaces. */
function normalizedFileName(name: string): string {
	return name.replace(/[. ]+$/, "").toLowerCase();
}

export function gateScoringGuideline(
	tool: AgentTool<any>,
	ctx: ApToolContext,
	toolName: string,
): AgentTool<any> {
	return {
		...tool,
		execute: async (toolCallId, input, signal, onUpdate) => {
			const params = input as { path?: unknown } | null;
			const filePath = typeof params?.path === "string" ? params.path : null;
			if (ctx.sitting && filePath !== null) {
				const dir = ctx.papers.dir(ctx.courseId);
				const resolved = path.resolve(dir, filePath);
				const atFolderRoot = path.resolve(path.dirname(resolved)) === path.resolve(dir);
				const name = normalizedFileName(path.basename(resolved));
				const course = ctx.courses.get(ctx.courseId);
				const document = atFolderRoot
					? course?.documents.find(
							(candidate) =>
								(candidate.kind === "ced" || candidate.kind === "frq") &&
								normalizedFileName(candidate.file) === name,
						)
					: undefined;
				if (!document) return invalidInputResult(toolName, [AP_SCORING_GUIDELINE_REFUSAL]);
				return tool.execute(toolCallId, { ...(input as object), path: document.file }, signal, onUpdate);
			}
			return tool.execute(toolCallId, input, signal, onUpdate);
		},
	};
}

// ─── the registry ───────────────────────────────────────────────────────────

/** The AP tutor's whole registry. The three pdf readers are scoped to the
 *  course's papers folder; there is no web_fetch_pdf, no pdf job and no
 *  demo. The drawing job's `visual` tool joins exactly as Teach registers it
 *  (stage 3), behind the shared Settings switch. */
export function apTools(ctx: ApToolContext, enabled?: EnabledTools): Record<string, AgentTool<any>> {
	const jobs = ctx.jobs ? jobTools(ctx.jobs) : null;
	// The Settings switch governs drawings in AP exactly as in Teach — the
	// shared filtering site, keyed by the model-facing tool name.
	const visual = jobs?.visual ? filterEnabledTools({ visual: jobs.visual }, enabled).visual : undefined;
	// One set per registry (= per turn): a figure looked at this turn may be
	// used before the saved record has it (Review Focus 2).
	const viewedThisTurn = new Set<string>();
	// Units whose pulled practice problems were read this turn (stage 6 gate).
	const pulledReadThisTurn = new Set<string>();
	const papersDir = ctx.papers.dir(ctx.courseId);
	const pdfTools = createPdfReadTools(papersDir);
	// healToolRecord — the standard argument heal over the WHOLE registry
	// (the practice/teacher/test-prep convention).
	return healToolRecord({
		ap_save_document: apSaveDocumentTool(ctx),
		pdf_info: gateScoringGuideline(pdfTools.pdf_info!, ctx, "pdf_info"),
		pdf_extract: gateScoringGuideline(capPdfExtract(pdfTools.pdf_extract!, papersDir), ctx, "pdf_extract"),
		pdf_search: gateScoringGuideline(pdfTools.pdf_search!, ctx, "pdf_search"),
		propose_units: proposeUnitsTool(ctx),
		ap_progress: apProgressTool(ctx),
		ap_question: apQuestionTool(ctx, { viewedFigures: viewedThisTurn, pulledRead: pulledReadThisTurn }),
		...(ctx.pulled ? { ap_pulled_examples: apPulledExamplesTool(ctx, ctx.pulled, pulledReadThisTurn) } : {}),
		ap_rubric: apRubricTool(ctx),
		ap_view_photo: apViewPhotoTool,
		ap_view_figure: createApViewFigureTool(ctx.figures, viewedThisTurn),
		ap_record_frq: apRecordFrqTool(ctx),
		ap_record_gen: apRecordGenTool(ctx),
		ap_retag_part: apRetagPartTool(ctx),
		ap_record_result: apRecordResultTool(ctx),
		...(ctx.jobs ? { ap_index_papers: apIndexPapersTool(ctx, ctx.jobs) } : {}),
		read: readTool,
		ls: lsTool,
		find: findTool,
		grep: grepTool,
		...(jobs?.research ? { research: jobs.research } : {}),
		// The browsing agent (browser agent stage 3): every tutor.
		...(jobs?.browse ? { browse: jobs.browse } : {}),
		...(visual ? { visual } : {}),
		// Direct web tools: the settings `web` switch is the only toggle this
		// registry reads.
		...tutorWebTools(ctx.search, enabled),
	});
}