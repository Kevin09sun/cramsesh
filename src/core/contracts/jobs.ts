/**
 * Sub-agent job contracts — the async ack-and-steer protocol
 *
 * Part of the domain-split contracts (src/core/contracts/): each domain file
 * is owned outright by its stream — cross-domain schema changes go through
 * master. Pure types + protocol docs + tiny pure helpers; type-only imports
 * of "ai" (safe everywhere: server, client, tests). See docs/archive/vision.md.
 */
import type { CallUsage } from "./chat.ts";
import type { LhMessage, LhMarkerMessage } from "../native-messages.ts";
import { newHandoffMessage } from "../native-messages.ts";
import { coverageLine, type SweepCoverage } from "../test-prep.ts";
import type { BrowseLogEntry, BrowseTiming, SavedItem } from "../browse-agent.ts";
import type { ClassMapEntry } from "../browser.ts";

// ─── Async sub-agent jobs (docs/archive/vision.md §2.5; docs/archive/plan.md Wave 0 protocol) ────────────

export type JobKind = "research" | "demo" | "visual" | "pdf" | "ap_index" | "sweep" | "browse";
export type JobStatus = "running" | "done" | "error";

export interface JobRecord {
	id: string;
	kind: JobKind;
	chatId: string;
	/** The tool part this job fulfills. */
	toolCallId: string;
	/** Dispatch-time arguments, saved before spawn. Older jobs resolve from history. */
	input?: unknown;
	/** Session-owned delivery, independent of the worker's terminal outcome.
	 * Absent on legacy records: old terminal jobs must never be replayed. */
	delivery?: { kind: "result" | "abort"; status: "pending" | "delivered" };
	/** Worker computation only; a pending delivery does not keep it running. */
	status: JobStatus;
	/** Latest human-readable activity line, e.g. `web_search: "sigma.js v3"`. */
	activity: string;
	createdAt: string;
	updatedAt: string;
	/** The sub-agent's result (steer-artifact payload). */
	result?: unknown;
	error?: string;
	/** Money channel (observability, 2026-09): accumulated token usage of
	 * the sub-agent's run, written by the runner as steps complete. Cost is
	 * inferred at read time (core/prices.ts). Absent on pre-2026-09 jobs and
	 * until the runner's capture lands — renderers show "—", never zero. */
	usage?: JobUsage;
}

/** A sub-agent run's accumulated usage — the same accounting shape as a
 * chat turn (contracts/chat.ts CallUsage), flattened to one running total
 * plus a step count. Token fields are optional exactly like CallUsage: a
 * field NO model call reported stays undefined — absent is not zero (the
 * money-channel doctrine; cost renders "—", never $0). */
export interface JobUsage {
	/** The model that ran the sub-agent, provider-qualified ("provider:id" —
	 *  model slots wave, 2026-09-20; matches Pi catalog lookup keys). */
	model: string;
	/** Running totals summed over the run's model calls so far. */
	inputTokens: number | undefined;
	outputTokens: number | undefined;
	cacheReadTokens: number | undefined;
	cacheWriteTokens: number | undefined;
	reasoningTokens: number | undefined;
	cacheWrite1hTokens?: number;
	/** Individual calls for current-catalog per-call tier pricing. Absent on
	 * older jobs; never backfill them from cumulative totals. */
	calls?: CallUsage[];
	/** How many model calls the run has made (each bills separately). */
	steps: number;
	/** The thinking level the run's model used (absent on older jobs). */
	thinkingLevel?: string;
	/** The MOST RECENT model call's accounting (2026-09 dock contract): the
	 *  per-blob context line reads last-step input+output against the
	 *  model's LIVE catalog limit (server-joined onto the activity feed —
	 *  never the cumulative totals, never a client-side table). Absent
	 *  until the first call completes; absent provider fields stay absent
	 *  (never zero). */
	lastStep?: CallUsage;
}

/** The per-model-call usage shape we fold into JobUsage — the SDK's
 * LanguageModelUsage narrowed structurally (no runtime "ai" import: any
 * object with these fields folds, including the real thing and test fakes). */
export interface UsageStepLike {
	inputTokens?: number | undefined;
	inputTokenDetails?: { cacheReadTokens?: number; cacheWriteTokens?: number; cacheWrite1hTokens?: number } | undefined;
	outputTokens?: number | undefined;
	outputTokenDetails?: { reasoningTokens?: number } | undefined;
}

/** pi-ai's Usage shape (input/output/cacheRead/cacheWrite/reasoning?) →
 * UsageStepLike. Structural — no pi import here; the engine band maps at
 * its boundaries. */
export function piUsageToStep(usage: {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	reasoning?: number;
}): UsageStepLike {
	return {
		inputTokens: usage.input,
		outputTokens: usage.output,
		inputTokenDetails: { cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite, cacheWrite1hTokens: usage.cacheWrite1h ?? 0 },
		outputTokenDetails: usage.reasoning !== undefined ? { reasoningTokens: usage.reasoning } : undefined,
	};
}

/** Fold one model call's usage into the run's running total (pure). A
 * field neither the total nor the step reported stays undefined; once
 * reported, later unreported calls contribute 0. The `steps` counter is
 * the billing count: one per model call, reported or not. */
export function accumulateJobUsage(
	total: JobUsage | undefined,
	model: string,
	step: UsageStepLike,
): JobUsage {
	const add = (a: number | undefined, b: number | undefined): number | undefined =>
		a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
	const call: CallUsage = {
		inputTokens: step.inputTokens,
		outputTokens: step.outputTokens,
		cacheReadTokens: step.inputTokenDetails?.cacheReadTokens,
		cacheWriteTokens: step.inputTokenDetails?.cacheWriteTokens,
		cacheWrite1hTokens: step.inputTokenDetails?.cacheWrite1hTokens,
		reasoningTokens: step.outputTokenDetails?.reasoningTokens,
	};
	return {
		model,
		inputTokens: add(total?.inputTokens, step.inputTokens),
		outputTokens: add(total?.outputTokens, step.outputTokens),
		cacheReadTokens: add(total?.cacheReadTokens, step.inputTokenDetails?.cacheReadTokens),
		cacheWriteTokens: add(total?.cacheWriteTokens, step.inputTokenDetails?.cacheWriteTokens),
		reasoningTokens: add(total?.reasoningTokens, step.outputTokenDetails?.reasoningTokens),
		cacheWrite1hTokens: ((total?.cacheWriteTokens ?? 0) > 0 && total?.cacheWrite1hTokens === undefined) ||
			((call.cacheWriteTokens ?? 0) > 0 && call.cacheWrite1hTokens === undefined)
			? undefined : add(total?.cacheWrite1hTokens, call.cacheWrite1hTokens),
		steps: (total?.steps ?? 0) + 1,
		...(!total || total.calls ? { calls: [...(total?.calls ?? []), call] } : {}),
		lastStep: call,
	};
}

/**
 * THE ASYNC PROTOCOL — "ack now, steer later" (the pi sub-agents model,
 * vision §2.5):
 *
 *  1. Job tools (research / demo / visual / pdf / ap_index) are SERVER-EXECUTED. The model
 *     calls one MID-TURN; execute creates the job record, fires the
 *     background runner, and resolves IMMEDIATELY with an acknowledgement
 *     ("dispatched — continue your turn"). The teacher's turn does NOT end
 *     at the call: it keeps teaching, may dispatch other independent jobs
 *     (full parallelism), and ends whenever it ends. The tool part's output
 *     is the ack, forever.
 *
 *  2. The background runner (src/agent/subagents/runner.ts) runs the kind's
 *     sub-agent loop — isolated context, modelFor(role), the
 *     verify-never-one-shot doctrine (headless-tested demos, looked-at SVGs,
 *     sourced briefs) — tracking a live activity line in the job record.
 *     ONE central client poll of GET /api/jobs?chatId=… (in Chat) drives every
 *     job surface: the transcript dispatch cards (live activity by
 *     toolCallId, quiet one-liner after worker completion), the sub-agents sidebar
 *     panel, and the single re-sync when a job settles.
 *
 *  3. Dispatch saves input on the job before spawn. On completion the
 *     runner saves result + terminal worker status + pending delivery in
 *     one job update, then queues buildSubagentSteer WITHOUT waiting for
 *     delivery. The native custom marker's content is model-facing text;
 *     details carry the full artifact payload for the UI. Worker resources
 *     are released even if a question keeps the result pending indefinitely.
 *     Only computing workers appear in Background agents or accept abort.
 *
 *  4. Session delivery owns one registry entry per deterministic steer ID,
 *     including while a wake is in flight or a 409/403 returns its cargo.
 *     A live agent takes it via pi steering; registration restores saved
 *     pending jobs before the answer run's first poll. Otherwise the idle
 *     wake uses the normal turn composition and respects pending questions,
 *     dismissal, and background consent. A saved transcript marker completes
 *     delivery; HTTP 200 or streamed visibility alone does not.
 *
 *     Failed starts remain quietly pending until a learner run or restart
 *     recovery, without new timers, visible delivery errors, or worker-status
 *     changes. Existing 409 backoff and consent deferral remain. Accepted
 *     turns are never automatically replayed. Legacy running records with a
 *     result become finished/pending; legacy terminal records with no
 *     delivery metadata remain untouched. Session deletion discards pending
 *     deliveries rather than treating them as running work.
 *
 *  5. No pending job parts ever exist, so the composer never gates on jobs
 *     (the learner can interject mid-job; the steer queues behind their
 *     turn) and job tool outputs never trigger the client-side
 *     sendAutomatically continuation — that mechanism stays quiz/ask-only.
 */

export interface ResearchToolInput {
	question: string;
	/** What the teacher needs it for — focuses the research brief. */
	context?: string;
}

export interface ResearchResult {
	brief: string;
	sources: { title: string; url: string }[];
}

export interface DemoToolInput {
	title: string;
	/** Precise brief: concept, parameters/interactions, visual style. */
	brief: string;
}

export interface DemoResult {
	title: string;
	/** Self-contained single-file HTML/JS document (sandboxed-iframe ready). */
	html: string;
	/** The builder sub-agent headlessly executed the demo before delivery. */
	tested: true;
	notes?: string;
}

export interface VisualToolInput {
	/** Precise brief for ONE visual (what it must show, exactly). */
	brief: string;
	/** A learner image file to annotate (issue #363): the maker draws its
	 *  marks on top of it instead of authoring a figure from scratch. */
	image?: string;
}

export interface VisualResult {
	/** Complete SVG markup (verified by the maker looking at the render).
	 *  Annotation SVGs retain a learner-image placeholder; image identifies the session snapshot. */
	svg: string;
	notes?: string;
	/** Present when the figure annotates a learner image: its absolute
	 *  path. Photos never invert, so the card hides the switch. */
	image?: { path: string; snapshotId: string };
}

/** The pdf-reader (sources v0, 2026-09): reads a learner-provided PDF on
 *  the teacher's behalf — triage, targeted extraction, look-at-the-page
 *  renders inside its own loop — and returns a text brief with page
 *  citations (user-decided: rendered images never leave the sub-agent's
 *  context; the teacher gets text). */
export interface PdfToolInput {
	/** Path to the learner's PDF (relative or absolute). */
	path: string;
	/** What the teacher needs from the document — focuses the brief. */
	question: string;
}

export interface PdfResult {
	path: string;
	question: string;
	/** The distilled brief. Page citations inside the text point at
	 *  pagesConsulted. Failure shape: /^PDF failed:/i (mirrors research). */
	brief: string;
	/** Pages the reader actually READ — extract or render output entered the
	 *  loop (the honest count for the UI badge; search-hit snippets don't
	 *  count — sources v1 split, 2026-09-19, after the "78 pages consulted"
	 *  overstatement on a long-book search-first read). */
	pagesRead: number[];
	/** Every page whose content entered the loop, search-hit context lines
	 *  included — the full audit set (the brief's citations may point here). */
	pagesConsulted: number[];
}

/** The AP indexing job (AP prep stage 2): reads every saved released paper
 *  with its scoring guideline once and writes the synced question index.
 *  No learner content rides this job — the index is learning data. */
export interface ApIndexToolInput {
	/** The course whose papers are indexed. */
	courseId: string;
}

export interface ApIndexResult {
	/** Model-facing summary. Failure shape: /^Indexing failed:/i (every
	 *  pair failed). A partial run reports which papers failed and why. */
	brief: string;
	indexed: { paperId: string; questions: number }[];
	failed: { paperId: string; reason: string }[];
	/** Parts across the whole index that carry no topic tag. */
	untagged: number;
}

/** The test-material sweep job (test prep, 2026-11-20): reads every file in
 *  the learner's materials folder and saves the plan UNCONFIRMED. */
export interface SweepToolInput {
	/** The test whose materials folder is swept. */
	testId: string;
	/** The folder the learner attached (validated absolute path). */
	folder: string;
}

/** The sweep orchestration outcome, carried whole as the job's result
 *  (`SweepOutcome`-shaped — runSweep returns it unchanged). */
export interface SweepResult {
	ok: boolean;
	mode: "initial" | "resweep";
	points: number;
	leftOut: number;
	coverage: SweepCoverage;
	error?: string;
}

/** The browsing agent job (browser agent stage 3): one goal, run in the
 *  learner's own Chrome; it only looks and reads. */
export interface BrowseToolInput {
	goal: string;
	/** Class, unit, test date — anything that helps it look in the right place. */
	context?: string;
	/** AP courses (stage 6): the unit id the materials are for. */
	unit?: string;
}

/** What the browsing agent reports back. ok=false carries the failure reason. */
export interface BrowseResult {
	ok: boolean;
	goal: string;
	report: string;
	/** Agent actions used (page views, clicks, scrolls). */
	steps: number;
	error?: string;
	/** What it saved (stage 4): files and problem sets, with where they are. */
	saved?: SavedItem[];
	/** Where a class's materials live, proposed for the learner to confirm. */
	proposedMaps?: Array<{ name: string; entries: ClassMapEntry[] }>;
	/** Where the run's time went, for measuring speed. */
	timing?: BrowseTiming;
	/** Every action with its outcome and time, for finding what went wrong. */
	log?: BrowseLogEntry[];
	/** Tests mode, no plan yet (issue #81): the app started this test's
	 *  materials sweep from the files this run saved (or found one already
	 *  running), so the plan is on its way — the tutor must not call
	 *  sweep_materials. */
	sweepUnderway?: boolean;
	/** A reading of each PDF it saved, made while the run went on. */
	readings?: BrowseReading[];
	/** Problems copied from e-book page pictures while the run went on. */
	copies?: BrowseCopy[];
	/** Why a copy of some pages couldn't be made. */
	copyFailures?: string[];
}

/** One copied e-book spread: the problems file and its text. */
export interface BrowseCopy {
	path: string;
	pages: string;
	markdown: string;
}

/** One saved document's reading: the reader's brief ("PDF failed: …" or
 *  "Reading failed: …" when it couldn't). */
export interface BrowseReading {
	path: string;
	/** File name as saved (older records omit it; the path's last part serves). */
	name?: string;
	brief: string;
}

/** Every sub-agent result shape (the kinds' union). */
export type SubagentResult = ResearchResult | DemoResult | VisualResult | PdfResult | ApIndexResult | SweepResult | BrowseResult;

// ─── Sub-agent steer messages (THE ASYNC PROTOCOL §3–4) ─────────────────────
//
// Wave B (owner-approved 2026-09-26): steers are NATIVE record messages —
// LhMarkerMessage customs (role "custom"), the custom-message taxonomy's
// wake members. The model-facing text rides `content` (single-sourced
// below); the UI payload (the artifact, the abort badge) rides `details`
// and never reaches the model (toLlmMessages maps the marker to a user
// message carrying `content` only). The deterministic id (`steer_<jobId>`)
// IS the idempotency key — steerDelivered matches on it.

/** Message metadata marking a sub-agent steer (contracts.ts §3). */
export interface SubagentResultMeta {
	jobId: string;
	kind: JobKind;
	toolCallId: string;
	/** Present only on an abort steer (2026-09 abort semantics): the
	 * learner aborted the job (it lands as error "Aborted by learner");
	 * the teacher is told so its promise of a result doesn't hang
	 * silently in the lesson. */
	aborted?: true;
}

/** The data-subagent-artifact part payload: what the UI renders. */
export interface SubagentArtifactData {
	kind: JobKind;
	result: SubagentResult;
	/** The learner's pinned UI state (invert switch) riding the record. */
	ui?: { inverted?: boolean };
}

/** A result steer's marker details: the UI's meta + artifact in one
 *  payload (the projection splits it into metadata + data part). */
export interface SteerDetails extends SubagentResultMeta {
	result: SubagentResult;
	/** LEARNER UI state pinned onto the artifact (owner, 2026-10-07): the
	 *  invert switch's position, persisted so navigating away and back (or
	 *  restarting) keeps it. A VIEW preference — never enters the teacher's
	 *  context, never exports (the markdown engine reads `result` only). */
	ui?: { inverted?: boolean };
}

/** Set a steer message's ui.inverted (pure): returns a NEW message array
 *  with the target's details updated — no-op (same array) when the message
 *  is missing or not an invertible artifact steer. The silent route's
 *  whole body. */
export function setSteerUiInverted(
	messages: readonly LhMessage[],
	messageId: string,
	inverted: boolean,
): LhMessage[] {
	return messages.map((m) => {
		if (m.id !== messageId) return m;
		const d = (m as LhMarkerMessage).details as Partial<SteerDetails> | undefined;
		if (!d || (d.kind !== "demo" && d.kind !== "visual")) return m;
		return { ...m, details: { ...d, ui: { ...d.ui, inverted } } } as LhMessage;
	});
}

/** Anything the wake pipeline may queue and deliver — a native marker. */
export type SteerMessage = LhMarkerMessage;

/** Whether a result is the failure shape (html/svg empty, failure brief). */
export function isSubagentFailure(kind: JobKind, result: SubagentResult): boolean {
	if (kind === "research") {
		const r = result as ResearchResult;
		return r.sources.length === 0 && /^Research failed:/i.test(r.brief);
	}
	if (kind === "demo") {
		const r = result as DemoResult;
		return typeof r.html !== "string" || r.html.length === 0;
	}
	if (kind === "pdf") {
		const r = result as PdfResult;
		return /^PDF failed:/i.test(r.brief);
	}
	if (kind === "ap_index") {
		const r = result as ApIndexResult;
		return /^Indexing failed:/i.test(r.brief);
	}
	if (kind === "sweep") {
		return !(result as SweepResult).ok;
	}
	if (kind === "browse") {
		return !(result as BrowseResult).ok;
	}
	const r = result as VisualResult;
	return typeof r.svg !== "string" || r.svg.length === 0;
}

/** The model-facing text of a steer: what the result IS, what to do with it. */
function steerText(kind: JobKind, result: SubagentResult): string {
	if (isSubagentFailure(kind, result)) {
		if (kind === "research")
			return `${(result as ResearchResult).brief}\n\nContinue with what you can establish and flag the uncertainty to the learner.`;
		if (kind === "demo")
			return `The demo "${(result as DemoResult).title}" could not be built: ${
				(result as DemoResult).notes ?? "unknown reason"
			}. Fall back to explaining in prose; if the brief was the problem, re-call demo with a tighter one.`;
		if (kind === "pdf")
			return `${(result as PdfResult).brief}\n\nContinue with what you can establish from the session and flag the gap to the learner.`;
		if (kind === "ap_index")
			return `${(result as ApIndexResult).brief}\n\nContinue with what you can establish from the session and flag the gap to the learner.`;
		if (kind === "browse")
			return `Browsing failed: ${
				(result as BrowseResult).error ?? "unknown error"
			}

Tell the learner plainly what couldn't be done and what they can do about it (for example, sign in through the Browser panel), then continue.`;
		if (kind === "sweep")
			return `Sweep failed: ${
				(result as SweepResult).error ?? "unknown error"
			}\n\nTell the learner what could not be done and offer to try again.`;
		return `The figure could not be made: ${(result as VisualResult).notes ?? "unknown reason"}. Fall back to prose or mermaid, or re-call visual with a tighter brief.`;
	}
	if (kind === "research")
		return `Research complete — the researcher's full brief follows. Weave it into the lesson and cite its sources when you use its findings:\n\n${(result as ResearchResult).brief}`;
	if (kind === "browse") {
		const r = result as BrowseResult;
		const readings = (r.readings ?? []).map((reading) => {
			const name = reading.name ?? reading.path;
			if (/^PDF failed:/i.test(reading.brief))
				return reading.brief.replace(/^PDF failed:/i, `PDF failed on "${name}":`);
			if (/^Reading failed:/i.test(reading.brief))
				return reading.brief.replace(/^Reading failed:/i, `Reading failed on "${name}":`);
			return `Reading complete — the reader's brief on "${name}" follows, with page or slide citations. Weave it into the lesson and cite pages when you use it:

${reading.brief}`;
		});
		const copies = (r.copies ?? []).map((copy) =>
			`Problems copied from pages ${copy.pages || "(unnumbered)"}, saved to "${copy.path}":\n\n${copy.markdown}`);
		const copyFailures = (r.copyFailures ?? []).map((reason) => `Copying one spread of pages failed: ${reason}`);
		// The app's own record, so a file the agent only claims to have saved can't pass as saved.
		const savedList = (r.saved ?? []).length > 0
			? `Files the app saved (this list is complete; trust it over the report if they differ):\n${(r.saved ?? []).map((item) => `- ${item.name} — ${item.path}`).join("\n")}`
			: "No files were saved.";
		const sweep = r.sweepUnderway
			? "The plan is already on its way: the app started this test's materials sweep from the files this run saved, so do not call sweep_materials. Say in one line that the materials are saved and the plan is being built, then end your turn — the plan arrives as a new message, saved for the learner to review."
			: null;
		return [`Browsing finished — the browsing agent's report follows. Use what it found, and give the learner the page links when you refer to them:

${r.report}`, savedList, ...(sweep ? [sweep] : []), ...readings, ...copies, ...copyFailures].join("\n\n");
	}
	if (kind === "pdf")
		return `PDF reading complete — the reader's brief on "${(result as PdfResult).path}" follows, with page citations. Weave it into the lesson and cite pages when you use it:\n\n${(result as PdfResult).brief}`;
	if (kind === "ap_index")
		return `Indexing complete — the indexer's brief follows. Tell the learner how many questions were indexed and name any paper that failed:\n\n${(result as ApIndexResult).brief}`;
	if (kind === "sweep") {
		const r = result as SweepResult;
		return `Sweep finished: ${r.points} points proposed (${r.leftOut} left out). Coverage: ${coverageLine(r.coverage)}. The plan is saved UNCONFIRMED — give the learner a two-line summary and stop for review.`;
	}
	if (kind === "demo")
		return `The demo "${(result as DemoResult).title}" is built, headlessly tested, and rendered in the lesson. Builder notes: ${
			(result as DemoResult).notes ?? "(none)"
		}.\nTeach with it — reference its controls by name and point the learner at what to try.`;
	if ((result as VisualResult).image)
		return `The annotated image is drawn, verified by inspection, and rendered in the lesson. Maker notes: ${
			(result as VisualResult).notes ?? "(none)"
		}.\nReference its marks as you teach.`;
	return `The figure is drawn, verified by inspection, and rendered in the lesson. Maker notes: ${
		(result as VisualResult).notes ?? "(none)"
	}.\nReference its elements as you teach.`;
}

/** The id a job's result (or abort) message has in the transcript. */
export function jobSteerId(jobId: string): string {
	return `steer_${jobId}`;
}

/**
 * Build the steer message for a finished job (pure — shared by the runner,
 * the wake pipeline, and tests). Deterministic id per job makes re-delivery
 * idempotent.
 */
export function buildSubagentSteer(
	job: Pick<JobRecord, "id" | "kind" | "toolCallId">,
	result: SubagentResult,
): SteerMessage {
	return {
		id: jobSteerId(job.id),
		role: "custom",
		customType: "subagent-steer",
		content: steerText(job.kind, result),
		display: true,
		details: {
			jobId: job.id,
			kind: job.kind,
			toolCallId: job.toolCallId,
			result,
		},
		timestamp: Date.now(),
	};
}

/** Build the abort steer for an aborted job (pure — shared by the
 * abort path in src/server/jobs.ts and tests). Same id space as the result
 * steer (same id space — exactly one delivers). */
export function buildAbortSteer(
	job: Pick<JobRecord, "id" | "kind" | "toolCallId">,
): SteerMessage {
	const meta = { jobId: job.id, kind: job.kind, toolCallId: job.toolCallId, aborted: true } as const;
	return {
		id: jobSteerId(job.id),
		role: "custom",
		customType: "subagent-abort",
		content: abortText(job.kind),
		display: true,
		details: meta,
		timestamp: Date.now(),
	};
}

/** What the teacher reads: one line telling it the result is not coming,
 * how to acknowledge, and that re-dispatching is allowed. */
function abortText(kind: JobKind): string {
	if (kind === "research")
		return "Research aborted — the learner aborted the research job, so no brief is coming. Acknowledge it in one line and continue teaching without it (or offer to re-dispatch it).";
	if (kind === "demo")
		return "The demo job was aborted by the learner — no demo is coming. Acknowledge it in one line and teach the topic in prose instead (a re-dispatch is fine if the learner wants it).";
	if (kind === "pdf")
		return "The PDF reading job was aborted by the learner — no brief is coming. Acknowledge it in one line and continue without it (a re-dispatch is fine if the learner wants it).";
	if (kind === "ap_index")
		return "The paper-indexing job was aborted by the learner — no index is coming. Acknowledge it in one line and continue without it (a re-dispatch is fine if the learner wants it).";
	if (kind === "browse")
		return "The browsing job was stopped by the learner — no report is coming. Acknowledge it in one line and continue without it (offer to try again if they want).";
	if (kind === "sweep")
		return "The material sweep was aborted by the learner — no plan is coming. Acknowledge it in one line and continue without it (a re-dispatch is fine if the learner wants it).";
	return "The figure job was aborted by the learner — no figure is coming. Acknowledge it in one line and teach without it (a re-dispatch is fine if the learner wants it).";
}

// ─── the probe handoff steer (the probe→teach split, docs/archive/probe-teach-split.md §2) ──
//
// probe_done's execute queues this through the same wake pipeline; the
// pump fires it once the prober's turn ends (gates + grace). It carries no
// artifact — the assessment it references is durable in the transcript as
// the probe_done tool result. Deterministic id per chat: exactly one
// handoff, idempotent re-delivery. The marker's content is HANDOFF_TEXT
// (core/contracts/chat.ts — single source); the UI renders the quiet
// system line off the customType. Nothing human-looking is persisted, ever.

export function buildProbeHandoffSteer(chatId: string): SteerMessage {
	return newHandoffMessage(chatId);
}

/** True when the transcript already carries this steer — idempotent
 *  delivery for ANY steer kind: every steer id is deterministic per its
 *  event (steer_<jobId> for jobs, steer_probe_<chatId> for the handoff). */
export function steerDelivered(messages: LhMessage[], steerId: string): boolean {
	return messages.some((m) => m.id === steerId);
}

