import type { PiEngine } from "../models.ts";
import type { SearchProvider } from "../../core/search.ts";
import {
	accumulateJobUsage,
	buildSubagentSteer,
	isSubagentFailure,
	piUsageToStep,
	type ApIndexResult,
	type ApIndexToolInput,
	type BrowseCopy,
	type BrowseReading,
	type BrowseResult,
	type BrowseToolInput,
	type DemoResult,
	type DemoToolInput,
	type JobKind,
	type JobRecord,
	type JobUsage,
	type PdfResult,
	type PdfToolInput,
	type ResearchResult,
	type ResearchToolInput,
	type SteerMessage,
	type SubagentResult,
	type SweepResult,
	type SweepToolInput,
	type UsageStepLike,
	type VisualResult,
	type VisualToolInput,
} from "../../core/contracts.ts";
import { emptyCoverage } from "../../core/test-prep.ts";
import { prefetchTranscript, runSweep, type SweepStore } from "./sweep/run-sweep.ts";
import type { ApCourseRecord, ApDocument } from "../../core/ap.ts";
import type { ApQuestionIndex, ApRealQuestion } from "../../core/ap-frq.ts";
import { apPaperPair } from "../../core/ap-frq.ts";
import { indexApPaper } from "./ap-indexer.ts";
import { registerJobAbort, unregisterJobAbort } from "./aborts.ts";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelRole } from "../../../config.ts";
import { ROLE_SLOT, modelsNotConfigured, type ModelSlotName, type ProviderKeyMissing } from "../../core/settings.ts";
import type { ChatStore, JobStore } from "../../core/ports.ts";
import { runDemoBuilder } from "./demo-builder.ts";
import { runPdfReaderAgent } from "./pdf-reader.ts";
import { isDocumentFile, runDocumentReaderAgent } from "./document-reader.ts";
import { runResearcherAgent } from "./researcher.ts";
import { runVisualMaker } from "./visual-maker.ts";
import { runBrowseAgent } from "./browser-agent.ts";
import type { AgentBrowser, CopiedPages, PageCapture, SaveTarget, SavedItem } from "../../core/browse-agent.ts";
import { runPageCopier } from "./page-copier.ts";
import type { ClassMap, StartingPlace } from "../../core/browser.ts";
import { loadLearnerImage, type LearnerImage } from "../tools/learner-image.ts";

/**
 * The background job runner (contracts.ts "THE ASYNC PROTOCOL" §2–3), created
 * via createJobRunner({ chatStore, jobStore, deliver }) — the composition root
 * (chat-handler) injects the storage ports and the WAKE SEAM (the server-side
 * steer delivery, src/server/jobs.ts); this module never imports an adapter.
 *
 *   runJob(jobId) — runs the kind's sub-agent loop in the background
 *     (the job tools' execute fires this via the spawn seam, fire-and-forget),
 *     updating the job's activity line on every iteration. On completion the
 *     runner builds the STEER MESSAGE (buildSubagentSteer) and hands it to
 *     `deliver` without waiting. The worker's final outcome and pending
 *     delivery are saved together; the session owns delivery from then on.
 *
 *   On failure the result is the failure shape (empty html/svg + "FAILED: …"
 *   notes; research: failure brief) — and it STILL steers, because the
 *   teacher must learn the outcome. Failed delivery starts stay quietly
 *   pending and never rewrite the worker's computation outcome.
 */

/**
 * Test seam: the spawn wiring has no injection point at the tool layer, so
 * tests swap in a scripted pi engine here to keep job tests off the network.
 * Undefined in production. (The jobs spawn through the module-level KIND
 * runners, which read these at call time.)
 */
export const researchModelOverride: { current?: PiEngine } = {};
export const demoModelOverride: { current?: PiEngine } = {};
export const visualModelOverride: { current?: PiEngine } = {};
export const pdfModelOverride: { current?: PiEngine } = {};
export const apIndexModelOverride: { current?: PiEngine } = {};
/** Test seam for the whole sweep orchestrator (like the model overrides):
 *  job tests script an outcome without touching a folder or a model. */
/** Most of the learner's own words a sweep gets to pick the right outline. */
const LEARNER_REQUEST_CHARS = 1_500;
export const sweepOverride: { current?: typeof runSweep } = {};

/** The dispatch-time tool input (from src/agent/tools/jobs.ts schemas). */
type JobToolInput =
	| ResearchToolInput
	| DemoToolInput
	| VisualToolInput
	| PdfToolInput
	| ApIndexToolInput
	| SweepToolInput
	| BrowseToolInput;

export interface JobRunnerDeps {
	chatStore: ChatStore;
	jobStore: JobStore;
	/**
	 * Hand a finished job's steer to the session delivery registry. The
	 * promise tracks durable marker acceptance, but the worker never waits
	 * on it. Its persisted pending obligation survives process restart.
	 */
	deliver: (steer: SteerMessage) => Promise<void>;
	/** Settings-resolved engine per role (model slots wave, 2026-09-20):
	 *  the role-override → slot chain, read FRESH per job (the server
	 *  wiring passes effectiveSettings-based resolution). Test overrides
	 *  (below) still win. BYOK (owner, 2026-09-22): the chain may end
	 *  EMPTY → undefined; runJob then refuses the spawn honestly instead
	 *  of guessing a model. */
	engineFor?: (role: ModelRole) => PiEngine | undefined;
	/** The search seam (search port wave, 2026-09-20): resolves the LIVE
	 *  provider fresh per job — server/search.ts composition injected by
	 *  the wiring; null = honestly unavailable (the researcher's web_search
	 *  reports it as recoverable text). Absent seam (tests) reads the same;
	 *  research dispatch and web_fetch do not require search credentials. */
	searchProvider?: () => SearchProvider | null;
	/** Key-presence gate (provider-key interlude, 2026-09-25): given the
	 *  resolved engine's provider + the kind's slot tier, return the
	 *  refusal envelope when the provider's key is missing (null = run).
	 *  Injected because the agent layer may not read the key store; absent
	 *  in tests that inject engines directly (test engines never owe a key). */
	providerKeyMissing?: (provider: string, tier: ModelSlotName) => ProviderKeyMissing | null;
	/** The AP indexing port (AP prep stage 2): the course record, the synced
	 *  question index, and the local paper folder — injected by the
	 *  composition root so this layer imports no store or server module. */
	apIndex?: {
		course(courseId: string): ApCourseRecord | null;
		index(courseId: string): ApQuestionIndex | null;
		putPaper(courseId: string, paperId: string, questions: ApRealQuestion[]): void;
		/** The absolute path of a saved PDF, or null when it is not on this
		 *  computer. */
		paperPath(courseId: string, file: string): string | null;
	};
	/** The test-material sweep's store (test prep, 2026-11-20): the test
	 *  record, the sweep state and the plan writers — injected by the
	 *  composition root so this layer imports no store module. Absent =
	 *  sweep jobs are refused ("sweep store not wired"). */
	sweepStore?: SweepStore;
	/** The learner's own browser for the browsing agent (browser agent stage
	 *  3): one AgentBrowser per run, bound to the job's abort signal, plus the
	 *  learner's starting places — injected by the composition root so this
	 *  layer imports no server module. Absent = browse jobs fail honestly. */
	browser?: {
		forRun(signal: AbortSignal): AgentBrowser;
		startingPlaces(): StartingPlace[];
		/** Classes the learner confirmed (stage 4). */
		classMaps(): ClassMap[];
		/** Where a run for this chat saves (stage 4); null = no saving. May wait
		 *  on the learner (a test with no folder asks for one), saying so with
		 *  `onActivity`. */
		saveTargetFor(
			chatId: string,
			input: { unit?: string },
			onActivity?: (line: string) => void,
		): SaveTarget | null | Promise<SaveTarget | null>;
		/** The run that saved into `save` is over, finished or not. */
		runEnded?(save: SaveTarget | null): void;
		/** Follow-up after a finished run (stage 5: a test with a plan re-sweeps). */
		afterRun?(chatId: string, result: BrowseResult): void;
		/** Write a copier's problems (and the page picture) into the run's save folder; null when there were none. */
		saveCopiedPages?(save: SaveTarget, capture: PageCapture, copied: CopiedPages): Promise<{ item: SavedItem; markdown: string } | null>;
	};
}

export interface JobRunner {
	/** Run one job's sub-agent loop to completion (background; never throws).
	 *  The tool input rides along from dispatch (the spawn fires mid-stream,
	 *  before the tool part is persisted). Recovery reads saved job input,
	 *  with transcript fallback for legacy jobs. Delivery is not awaited. */
	runJob(jobId: string, input?: JobToolInput): Promise<void>;
}

/** One job loop's injected machinery: the kill switch (real abort, 2026-09
 * semantics) and the usage tap (money channel — every model call folds into
 * JobRecord.usage as it completes). */
interface LoopContext {
	/** Fires when abortJob kills the run; abortSignal is passed into every
	 * model call so the spend stops mid-call, not at the next loop check. */
	abortSignal: AbortSignal;
	/** The job's chat (debug: raw provider-event recording under
	 * LH_PROVIDER_EVENTS=1 — forwarded into every subagent run). */
	chatId?: string;
	/** Fold one model call's usage into the job record (progress write). */
	onUsage: (step: UsageStepLike) => void;
}

/** The kind→role table (model slots wave, 2026-09-20): which ModelRole's
 * engine each sub-agent kind runs — the engineFor injection key. */
/** Saved documents a browse run reads at once while it goes on: one reader
 *  per document, so ten saves are ten reads in flight, not a queue. */
const READS_AT_ONCE = 10;
/** E-book spreads it copies at once (each writes a file, so a smaller bound). */
const COPIES_AT_ONCE = 3;
/** The question each PDF saved outside Tests mode is read with (owner-approved, 2026-12-01). */
export const BROWSE_READING_QUESTION =
	"Summarize this file for a tutor who will teach from it: what it covers, its key ideas and terms, and any problems or questions in it, with page numbers.";

const KIND_ROLE: Record<JobKind, ModelRole> = {
	research: "researcher",
	demo: "demoBuilder",
	visual: "visualMaker",
	pdf: "pdfReader",
	ap_index: "apIndexer",
	sweep: "sweepMerger",
	browse: "browser",
};

export function createJobRunner(deps: JobRunnerDeps): JobRunner {
	const { chatStore, jobStore, deliver } = deps;

	/** Running usage totals per live job (the loop's onUsage folds here,
	 * then writes through the job store so the poll sees progress). */
	const usageTotals = new Map<string, JobUsage>();

	function makeLoopContext(jobId: string, engine: PiEngine): LoopContext {
		const chatId = jobStore.getJob(jobId)?.chatId;
		// Provider-qualified stamp: the engine's actual model — the only
		// thing that ran (BYOK: no config-pin fallback stamps exist).
		const model = `${engine.model.provider}:${engine.model.id}`;
		// Real-kill wiring (2026-09 abort semantics): the controller is what
		// the abort endpoint fires (agent/subagents/aborts.ts registry); the
		// signal rides into every model call of the loop.
		const controller = new AbortController();
		registerJobAbort(jobId, controller);
		return {
			abortSignal: controller.signal,
			chatId,
			onUsage: (step) => {
				const summed = accumulateJobUsage(usageTotals.get(jobId), model, step);
				const next = engine.level ? { ...summed, thinkingLevel: engine.level } : summed;
				usageTotals.set(jobId, next);
				jobStore.updateJob(jobId, { usage: next }); // merge patch — status untouched
			},
		};
	}

	/** True while the job may still write terminal state (result, error,
	 * steer). False once abortJob has flipped it to error ("Aborted by learner") —
	 * the runner then unwinds silently; the abort path owns the record and
	 * the abort steer. */
	function stillRunning(jobId: string): boolean {
		return jobStore.getJob(jobId)?.status === "running";
	}

	/** The kind→runner map: one sub-agent loop per kind. Each kind's
	 *  runner narrows the union input itself (dispatch-time inputs are
	 *  kind-correct by construction; transcript fallbacks are cast after). */
	/** The engine one job runs on: test override first (the old seam —
	 *  tests swap scripted engines without touching deps), then the injected
	 *  settings-resolved engineFor. undefined = the BYOK chain came up
	 *  empty (owner, 2026-09-22) — runJob refuses below, honestly. */
	function pickEngine(kind: JobKind): PiEngine | undefined {
		const testOverride: Record<string, { current?: PiEngine } | undefined> = {
			researcher: researchModelOverride,
			demoBuilder: demoModelOverride,
			visualMaker: visualModelOverride,
			pdfReader: pdfModelOverride,
			apIndexer: apIndexModelOverride,
		};
		return testOverride[KIND_ROLE[kind]]?.current ?? deps.engineFor?.(KIND_ROLE[kind]);
	}

	const KIND_RUNNERS: Record<
		JobKind,
		(jobId: string, engine: PiEngine, input: JobToolInput | undefined, loop: LoopContext) => Promise<void>
	> = {
		research: (jobId, engine, input, loop) => runResearchJob(jobId, engine, input, loop),
		demo: (jobId, engine, input, loop) => runDemoJob(jobId, engine, input, loop),
		visual: (jobId, engine, input, loop) => runVisualJob(jobId, engine, input, loop),
		pdf: (jobId, engine, input, loop) => runPdfJob(jobId, engine, input, loop),
		ap_index: (jobId, engine, input, loop) => runApIndexJob(jobId, engine, input, loop),
		sweep: (jobId, engine, input, loop) => runSweepJob(jobId, engine, input, loop),
		browse: (jobId, engine, input, loop) => runBrowseJob(jobId, engine, input, loop),
	};

	async function runJob(jobId: string, input?: JobToolInput): Promise<void> {
		const job = jobStore.getJob(jobId);
		if (!job) {
			console.error(`[job ${jobId}] not found — nothing to run`);
			return;
		}
		if (job.status !== "running") return; // already finished / re-run after crash recovery
		const run = KIND_RUNNERS[job.kind];
		if (!run) {
			console.error(`[job ${jobId}] unknown kind: ${job.kind}`);
			jobStore.updateJob(jobId, { status: "error", error: `unknown kind ${job.kind}`, activity: "failed" });
			return;
		}
		const engine = pickEngine(job.kind);
		// The per-need refusal guards (BYOK 2026-09-22 / provider-key
		// interlude 2026-09-25): no engine for the kind's tier, or the
		// resolved engine's provider key gone — both refuse through the SAME
		// convention as every other failed job: record the honest error (no
		// status flip: finalizeJob owns the terminal flip after delivery),
		// then steer the kind's failure shape through finishJob so the wake
		// pipeline resumes the lesson and the teacher reads the refusal
		// instead of waiting forever on a job it already dispatched.
		const refuse = async (reason: string): Promise<void> => {
			if (stillRunning(jobId)) jobStore.updateJob(jobId, { error: reason });
			const resolved = resolveInput(job, input) as
				| ResearchToolInput
				| DemoToolInput
				| VisualToolInput
				| PdfToolInput
				| ApIndexToolInput
				| SweepToolInput
				| undefined;
			const pdf = resolved as PdfToolInput | undefined;
			const failure: SubagentResult =
				job.kind === "research"
					? { brief: `Research failed: ${reason}`, sources: [] }
					: job.kind === "demo"
						? {
								title: typeof (resolved as DemoToolInput | undefined)?.title === "string" && (resolved as DemoToolInput).title.trim() ? (resolved as DemoToolInput).title : "Interactive demo",
								html: "",
								tested: true,
								notes: `FAILED: ${reason}`,
							}
						: job.kind === "visual"
							? { svg: "", notes: `FAILED: ${reason}` }
							: job.kind === "ap_index"
								? { brief: `Indexing failed: ${reason}`, indexed: [], failed: [], untagged: 0 }
								: job.kind === "browse"
									? { ok: false, goal: typeof (resolved as unknown as BrowseToolInput | undefined)?.goal === "string" ? (resolved as unknown as BrowseToolInput).goal : "", report: "", steps: 0, error: reason }
								: job.kind === "sweep"
									? { ok: false, mode: "initial", points: 0, leftOut: 0, coverage: emptyCoverage(), error: reason }
									: {
										path: typeof pdf?.path === "string" ? pdf.path : "",
										question: typeof pdf?.question === "string" ? pdf.question : "",
										brief: `PDF failed: ${reason}`,
										pagesRead: [],
										pagesConsulted: [],
									};
			await finishJob(jobId, failure);
		};
		if (!engine) {
			const tier = ROLE_SLOT[KIND_ROLE[job.kind]];
			const envelope = modelsNotConfigured([tier]);
			console.info(`[job ${jobId}] refused — ${JSON.stringify(envelope)}`);
			await refuse(`${envelope.error} (missing: ${tier})`);
			return;
		}
		// Key presence (2026-09-25): the engine exists, but its provider's
		// key may be gone — refuse the spawn BEFORE the loop, same
		// convention (the injected check reads the key store; absent in
		// engine-injecting tests).
		const keyRefusal =
			deps.providerKeyMissing?.(engine.model.provider, ROLE_SLOT[KIND_ROLE[job.kind]]) ?? null;
		if (keyRefusal) {
			console.info(`[job ${jobId}] refused — ${JSON.stringify(keyRefusal)}`);
			await refuse(keyRefusal.error);
			return;
		}
		try {
			await run(jobId, engine, input, makeLoopContext(jobId, engine));
		} finally {
			unregisterJobAbort(jobId);
			// The last usage write may have been mid-flight when the loop died;
			// persist what was folded (the abort path patches only status, so
			// this never resurrects an aborted job — merge patch).
			const usage = usageTotals.get(jobId);
			if (usage) jobStore.updateJob(jobId, { usage });
			usageTotals.delete(jobId);
		}
	}

	/** Dispatch input wins, then the job's saved arguments. Legacy jobs
	 * without saved input fall back to the durable transcript, which may
	 * lack a call if the dispatching turn died before settlement. */
	function resolveInput(
		job: JobRecord,
		input: JobToolInput | undefined,
	): JobToolInput | undefined {
		if (input) return input;
		if (job.input !== undefined) return job.input as JobToolInput;
		const chat = chatStore.getChat(job.chatId);
		if (!chat) return undefined;
		// Wave D: the record is native history — the scan reads the native
		// assistant blocks directly (a toolCall's arguments are the input).
		for (const m of chat.messages) {
			if ((m as { role?: string }).role !== "assistant") continue;
			const content = (m as { content?: unknown }).content;
			if (!Array.isArray(content)) continue;
			for (const block of content as Array<{ type?: string; id?: string; arguments?: unknown }>) {
				if (block.type !== "toolCall" || block.id !== job.toolCallId) continue;
				return block.arguments as JobToolInput | undefined;
			}
		}
		return undefined;
	}

	/**
	 * Save the computation outcome and session delivery obligation together.
	 * Worker liveness ends after cleanup, not after a lesson consumes the result.
	 */
	async function finishJob(jobId: string, result: SubagentResult): Promise<void> {
		const job = jobStore.getJob(jobId);
		if (!job) return;
		// Aborted mid-run (abortJob flips the record before
		// the loop unwinds): no result write, no steer — the abort path owns
		// the record and queues the abort steer itself.
		if (job.status !== "running") return;
		const failed = isSubagentFailure(job.kind, result);
		jobStore.updateJob(jobId, {
			result,
			status: failed ? "error" : "done",
			activity: failed ? "failed" : "finished",
			delivery: { kind: "result", status: "pending" },
		});
		// The saved result now belongs to the session. Do not keep the worker,
		// abort registration, or temporary resources alive behind a question.
		void deliver(buildSubagentSteer(job, result)).catch((err: unknown) => {
			console.error(`[job ${jobId}] pending delivery:`, err);
		});
	}

	/** Chat-record + input resolution shared by all three runners. */
	function jobContext(jobId: string): { job: JobRecord; chatId: string } | null {
		const job = jobStore.getJob(jobId);
		if (!job || job.status !== "running") return null;
		const chat = chatStore.getChat(job.chatId);
		if (!chat) {
			jobStore.updateJob(jobId, { status: "error", error: `Chat not found: ${job.chatId}`, activity: "failed" });
			return null;
		}
		return { job, chatId: job.chatId };
	}

	// ─── research ───────────────────────────────────────────────────────────

	async function runResearchJob(
		jobId: string,
		model: PiEngine | undefined,
		passedInput: JobToolInput | undefined,
		loop: LoopContext,
	): Promise<void> {
		const ctx = jobContext(jobId);
		if (!ctx) return;
		const { job } = ctx;

		const input = (passedInput ?? resolveInput(job, passedInput)) as ResearchToolInput | undefined;
		if (!(typeof input?.question === "string" && input.question.trim())) {
			jobStore.updateJob(jobId, { error: "research question unavailable" });
			await finishJob(jobId, { brief: "Research failed: the research question is unavailable.", sources: [] });
			return;
		}
		const question = input.question;
		const context = typeof input?.context === "string" && input.context.trim() ? input.context : undefined;

		const prompt = [
			`Research question: ${question}`,
			context ? `Context (what this is needed for): ${context}` : null,
			"Produce your final brief in the required format.",
		]
			.filter(Boolean)
			.join("\n\n");

		const fetchedUrls: string[] = [];
		// Per-job PDF dir (researcher PDF wave, 2026-10-07): web_fetch_pdf
		// downloads land here; every pdf tool is scoped to it; it dies with
		// the job (never enters the record).
		const pdfDir = await fs.mkdtemp(path.join(os.tmpdir(), "lh-research-"));

		try {
			jobStore.updateJob(jobId, { activity: "researching" });
			const brief = await runResearcherAgent(prompt, {
				engine: model,
				search: deps.searchProvider,
				pdfDir,
				abortSignal: loop.abortSignal,
				chatId: loop.chatId,
				// Money channel: each agent step is one model call — fold its
				// usage into the record as it completes (progress write).
				onUsage: (usage) => loop.onUsage(piUsageToStep(usage)),
					onToolStart: (toolName, args) => {
					const input = args as { query?: string; url?: string } | undefined;
					if (typeof input?.url === "string" && (toolName === "web_fetch" || toolName === "web_fetch_pdf")) {
						fetchedUrls.push(input.url);
					}
					jobStore.updateJob(jobId, { activity: activityLine(toolName, input) });
				},
			});
			if (!brief.trim()) throw new Error("the researcher produced no text");
			const research: ResearchResult = { brief: brief.trim(), sources: parseSources(brief.trim(), fetchedUrls) };
			await finishJob(jobId, research);
		} catch (err) {
			// Real-kill abort (2026-09): the abort path flipped the record and
			// queued the abort steer — unwind silently, keep the usage
			// folded so far (flushed by runJob's finally).
			if (loop.abortSignal.aborted) return;
			const reason = err instanceof Error ? err.message : String(err);
			if (stillRunning(jobId)) jobStore.updateJob(jobId, { error: reason });
			await finishJob(jobId, { brief: `Research failed: ${reason}`, sources: [] });
		} finally {
			await fs.rm(pdfDir, { recursive: true, force: true });
		}
	}

	// ─── demo + visual ──────────────────────────────────────────────────────

	async function runDemoJob(
		jobId: string,
		model: PiEngine | undefined,
		passedInput: JobToolInput | undefined,
		loop: LoopContext,
	): Promise<void> {
		const ctx = jobContext(jobId);
		if (!ctx) return;
		const { job } = ctx;

		const input = (passedInput ?? resolveInput(job, passedInput)) as DemoToolInput | undefined;
		const title = typeof input?.title === "string" && input.title.trim() ? input.title : "Interactive demo";
		const brief = typeof input?.brief === "string" ? input.brief : "";

		try {
			jobStore.updateJob(jobId, { activity: "building demo" });
			const result = await runDemoBuilder(
				{ title, brief },
				{
					engine: model,
					abortSignal: loop.abortSignal,
					chatId: loop.chatId,
					onUsage: (usage) => loop.onUsage(piUsageToStep(usage)),
					onActivity: (line) => jobStore.updateJob(jobId, { activity: line }),
				},
			);
			if (isDemoFailure(result) && stillRunning(jobId))
				jobStore.updateJob(jobId, { error: result.notes ?? "demo build failed" });
			await finishJob(jobId, result);
		} catch (err) {
			if (loop.abortSignal.aborted) return;
			const reason = err instanceof Error ? err.message : String(err);
			if (stillRunning(jobId)) jobStore.updateJob(jobId, { error: reason });
			await finishJob(jobId, { title, html: "", tested: true, notes: `FAILED: ${reason}` });
		}
	}

	async function runVisualJob(
		jobId: string,
		model: PiEngine | undefined,
		passedInput: JobToolInput | undefined,
		loop: LoopContext,
	): Promise<void> {
		const ctx = jobContext(jobId);
		if (!ctx) return;
		const { job } = ctx;

		const input = (passedInput ?? resolveInput(job, passedInput)) as VisualToolInput | undefined;
		const brief = typeof input?.brief === "string" ? input.brief : "";
		const imagePath = typeof input?.image === "string" ? input.image : undefined;

		try {
			// Annotation (issue #363): the learner image is read once, here,
			// and rides into the maker bounded for storage.
			let image: LearnerImage | undefined;
			if (imagePath !== undefined) {
				jobStore.updateJob(jobId, { activity: "loading image" });
				image = await loadLearnerImage(imagePath, loop.abortSignal);
			}
			jobStore.updateJob(jobId, { activity: image ? "annotating image" : "drawing figure" });
			const result = await runVisualMaker(
				{ brief, image },
				{
					engine: model,
					abortSignal: loop.abortSignal,
					chatId: loop.chatId,
					onUsage: (usage) => loop.onUsage(piUsageToStep(usage)),
					onActivity: (line) => jobStore.updateJob(jobId, { activity: line }),
				},
			);
			if (image && result.svg && stillRunning(jobId)) chatStore.saveImageSnapshot(job.chatId, image.snapshotId, image);
			if (isVisualFailure(result) && stillRunning(jobId))
				jobStore.updateJob(jobId, { error: result.notes ?? "visual build failed" });
			await finishJob(jobId, result);
		} catch (err) {
			if (loop.abortSignal.aborted) return;
			const reason = err instanceof Error ? err.message : String(err);
			if (stillRunning(jobId)) jobStore.updateJob(jobId, { error: reason });
			await finishJob(jobId, { svg: "", notes: `FAILED: ${reason}` });
		}
	}

	// ─── pdf reading (sources v0) ────────────────────────────────────────────

	async function runPdfJob(
		jobId: string,
		model: PiEngine | undefined,
		passedInput: JobToolInput | undefined,
		loop: LoopContext,
	): Promise<void> {
		const ctx = jobContext(jobId);
		if (!ctx) return;
		const { job } = ctx;

		const input = (passedInput ?? resolveInput(job, passedInput)) as PdfToolInput | undefined;
		const path = typeof input?.path === "string" && input.path.trim() ? input.path.trim() : "";
		const question = typeof input?.question === "string" ? input.question : "";

		try {
			jobStore.updateJob(jobId, { activity: "reading pdf" });
			const result = await runPdfReaderAgent(
				{ path, question },
			{
				engine: model,
				abortSignal: loop.abortSignal,
				chatId: loop.chatId,
				onUsage: (usage) => loop.onUsage(piUsageToStep(usage)),
				onActivity: (line) => jobStore.updateJob(jobId, { activity: line }),
			},
			);
			if (isPdfFailure(result) && stillRunning(jobId))
				jobStore.updateJob(jobId, { error: result.brief.replace(/^PDF failed:\s*/i, "") });
			await finishJob(jobId, result);
		} catch (err) {
			if (loop.abortSignal.aborted) return;
			const reason = err instanceof Error ? err.message : String(err);
			if (stillRunning(jobId)) jobStore.updateJob(jobId, { error: reason });
			await finishJob(jobId, { path, question, brief: `PDF failed: ${reason}`, pagesRead: [], pagesConsulted: [] });
		}
	}

	// ─── AP paper indexing (AP prep stage 2) ─────────────────────────────────

	async function runApIndexJob(
		jobId: string,
		model: PiEngine | undefined,
		passedInput: JobToolInput | undefined,
		loop: LoopContext,
	): Promise<void> {
		const ctx = jobContext(jobId);
		if (!ctx) return;

		const input = (passedInput ?? resolveInput(ctx.job, passedInput)) as ApIndexToolInput | undefined;
		const courseId = typeof input?.courseId === "string" ? input.courseId : "";

		const port = deps.apIndex;
		if (!port) {
			const brief = "Indexing failed: paper indexing is not available.";
			if (stillRunning(jobId)) jobStore.updateJob(jobId, { error: brief.replace(/^Indexing failed:\s*/i, "") });
			await finishJob(jobId, { brief, indexed: [], failed: [], untagged: 0 });
			return;
		}

		const course = courseId ? port.course(courseId) : null;
		if (!course) {
			const brief = `Indexing failed: course "${courseId}" was not found`;
			if (stillRunning(jobId)) jobStore.updateJob(jobId, { error: brief.replace(/^Indexing failed:\s*/i, "") });
			await finishJob(jobId, { brief, indexed: [], failed: [], untagged: 0 });
			return;
		}

		const topics = course.sections.flatMap((section) =>
			section.points.map((point) => ({ id: point.id, unit: section.title, text: point.text })),
		);
		const alreadyIndexed = new Set((port.index(courseId)?.questions ?? []).map((question) => question.paperId));
		const indexed: ApIndexResult["indexed"] = [];
		const failed: ApIndexResult["failed"] = [];

		for (const paper of course.documents.filter((document) => document.kind === "frq")) {
			// An abort writes nothing for the pair in flight; the abort path
			// owns the record and the steer.
			if (loop.abortSignal.aborted) return;
			if (alreadyIndexed.has(paper.id)) continue;

			const scoring = pairedScoring(course, paper);
			if (!scoring) {
				failed.push({ paperId: paper.id, reason: "no scoring guideline saved for this paper" });
				continue;
			}
			const paperPath = port.paperPath(courseId, paper.file);
			const scoringPath = port.paperPath(courseId, scoring.file);
			if (paperPath === null || scoringPath === null) {
				failed.push({ paperId: paper.id, reason: "not on this computer" });
				continue;
			}

			let questions: ApRealQuestion[];
			try {
				questions = await indexApPaper(
					{ paper, scoring, paperPath, scoringPath, topics },
					{
						engine: model,
						signal: loop.abortSignal,
						chatId: loop.chatId,
						onUsage: (usage) => loop.onUsage(piUsageToStep(usage)),
					},
				);
			} catch (err) {
				if (loop.abortSignal.aborted) return;
				const reason = pairFailureReason(err);
				// The real error is ours to read; the brief carries only the
				// plain reason the learner and the tutor can act on.
				if (reason === "could not be read") console.error(`[job ${jobId}] indexing ${paper.id}:`, err);
				failed.push({ paperId: paper.id, reason });
				continue;
			}
			// The pair succeeded only in full: a thrown/aborted run never
			// reaches this write, so no half index is ever stored.
			if (loop.abortSignal.aborted) return;
			try {
				port.putPaper(courseId, paper.id, questions);
			} catch (err) {
				if (loop.abortSignal.aborted) return;
				// The real error is ours to read; the brief carries only the
				// plain reason the learner and the tutor can act on.
				console.error(`[job ${jobId}] saving ${paper.id}:`, err);
				failed.push({ paperId: paper.id, reason: "could not be saved" });
				continue;
			}
			indexed.push({ paperId: paper.id, questions: questions.length });
			jobStore.updateJob(jobId, { activity: `indexed ${paper.label}` });
		}

		const untagged = (port.index(courseId)?.questions ?? []).reduce(
			(total, question) => total + question.parts.filter((part) => part.topicId === undefined).length,
			0,
		);
		const questionsIndexed = indexed.reduce((total, entry) => total + entry.questions, 0);
		const labelOf = (paperId: string) =>
			course.documents.find((document) => document.id === paperId)?.label ?? paperId;

		const sentences = [`Indexed ${questionsIndexed} questions from ${indexed.length} papers.`];
		if (untagged > 0) sentences.push(`${untagged} parts have no topic tag.`);
		if (failed.length > 0) {
			sentences.push(`Failed: ${failed.map((entry) => `${labelOf(entry.paperId)} (${entry.reason})`).join("; ")}.`);
		}
		const result: ApIndexResult = {
			brief:
				indexed.length === 0 && failed.length > 0
					? `Indexing failed: ${failed.map((entry) => entry.reason).join("; ")}`
					: sentences.join(" "),
			indexed,
			failed,
			untagged,
		};

		if (indexed.length === 0 && failed.length > 0 && stillRunning(jobId)) {
			jobStore.updateJob(jobId, { error: result.brief.replace(/^Indexing failed:\s*/i, "") });
		}
		await finishJob(jobId, result);
	}

	// ─── test material sweep (test prep, 2026-11-20) ─────────────────────────

	/**
	 * First sweep without a tutor turn (owner, issue #81 / Dec 16 speed test):
	 * a browse that saved files into a test's folder with no plan yet starts
	 * that test's initial sweep the moment it ends. True = a sweep for the
	 * test is under way (started here, or already running), so the browse
	 * report must tell the tutor not to call sweep_materials. A test that
	 * already has a plan is left to afterRun (its re-sweep).
	 */
	function startInitialSweep(chatId: string, browseJobId: string, save: SaveTarget | null, savedCount: number): boolean {
		const target = save?.sweep;
		const store = deps.sweepStore;
		if (!target || !store || savedCount === 0) return false;
		let test = store.get(target.testId);
		if (!test || test.sections.length > 0) return false;
		// One initial sweep per test: a record (or a live job) still running
		// means the plan is already being built.
		if (test.sweep?.status === "running") return true;
		for (const job of jobStore.listJobs(chatId)) {
			const input = job.input as { testId?: unknown } | undefined;
			if (job.kind === "sweep" && job.status === "running" && input?.testId === target.testId) return true;
		}
		// The folder picker was cancelled: the run saved into the app-data
		// fallback, which only becomes the test's folder now (afterRun does
		// the same for a test that already has a plan).
		if (!test.folder) test = store.setFolder(target.testId, target.folder);
		const toolCallId = `auto-sweep-${browseJobId}`;
		if (jobStore.findJobByToolCallId(chatId, toolCallId)) return false;
		const input: SweepToolInput = { testId: target.testId, folder: test.folder ?? target.folder };
		const job = jobStore.createJob({ kind: "sweep", chatId, toolCallId, input });
		void runJob(job.id, input).catch((error: unknown) => {
			console.error(`[job ${job.id}] auto-sweep failed:`, error);
		});
		return true;
	}

	// ─── browse (browser agent stage 3) ────────────────────────────────────────

	async function runBrowseJob(
		jobId: string,
		model: PiEngine | undefined,
		passedInput: JobToolInput | undefined,
		loop: LoopContext,
	): Promise<void> {
		const ctx = jobContext(jobId);
		if (!ctx) return;
		const input = (passedInput ?? resolveInput(ctx.job, passedInput)) as BrowseToolInput | undefined;
		const goal = typeof input?.goal === "string" ? input.goal.trim() : "";
		const context = typeof input?.context === "string" && input.context.trim() ? input.context.trim() : undefined;
		const fail = async (reason: string): Promise<void> => {
			if (stillRunning(jobId)) jobStore.updateJob(jobId, { error: reason });
			const failure: BrowseResult = { ok: false, goal, report: "", steps: 0, error: reason };
			await finishJob(jobId, failure);
		};
		if (!goal) {
			await fail("the browsing goal is unavailable");
			return;
		}
		if (!deps.browser) {
			await fail("the browser is not available in this app");
			return;
		}
		const onActivity = (line: string): void => { if (stillRunning(jobId)) jobStore.updateJob(jobId, { activity: line }); };
		let save: SaveTarget | null;
		try {
			save = await deps.browser.saveTargetFor(
				ctx.job.chatId,
				{ ...(typeof input?.unit === "string" && input.unit.trim() ? { unit: input.unit.trim() } : {}) },
				onActivity,
			);
		} catch (err) {
			await fail(err instanceof Error ? err.message : String(err));
			return;
		}
		let followUps: ReturnType<typeof browseFollowUps> | undefined;
		try {
			// A reader's progress line may only take the activity line once the
			// browsing agent is done: while it works, its actions are the story.
			let browsing = true;
			const readActivity = (line: string): void => { if (!browsing) onActivity(line); };
			followUps = browseFollowUps(loop, save, readActivity);
			jobStore.updateJob(jobId, { activity: "Starting the browser" });
			const outcome = await runBrowseAgent({
				engine: model,
				browser: deps.browser.forRun(loop.abortSignal),
				chatId: ctx.job.chatId,
				goal,
				context,
				startingPlaces: deps.browser.startingPlaces(),
				knownClasses: deps.browser.classMaps(),
				save,
				abortSignal: loop.abortSignal,
				onUsage: (usage) => loop.onUsage(piUsageToStep(usage)),
				onActivity,
				onSaved: followUps.add,
				...(followUps.canCopy ? { onPagesCaptured: followUps.capture } : {}),
			});
			browsing = false;
			if (followUps.pending() > 0 && stillRunning(jobId)) jobStore.updateJob(jobId, { activity: "Reading the saved files" });
			const done = await followUps.finish();
			const saved = [...outcome.saved, ...done.copiedItems];
			// Issue #81: the sweep starts here, not on the tutor's next turn.
			const sweepUnderway = startInitialSweep(ctx.job.chatId, jobId, save, saved.length);
			const result: BrowseResult = {
				ok: true, goal, report: outcome.report, steps: outcome.steps,
				...(saved.length > 0 ? { saved } : {}),
				...(sweepUnderway ? { sweepUnderway } : {}),
				...(outcome.proposedMaps.length > 0 ? { proposedMaps: outcome.proposedMaps } : {}),
				timing: outcome.timing,
				log: outcome.log,
				...(done.readings.length > 0 ? { readings: done.readings } : {}),
				...(done.copies.length > 0 ? { copies: done.copies } : {}),
				...(done.copyFailures.length > 0 ? { copyFailures: done.copyFailures } : {}),
			};
			try {
				deps.browser.afterRun?.(ctx.job.chatId, result);
			} catch (error) {
				console.error(`[job ${jobId}] after-run follow-up failed:`, error);
			}
			await finishJob(jobId, result);
		} catch (err) {
			followUps?.cancel();
			if (loop.abortSignal.aborted) return;
			await fail(err instanceof Error ? err.message : String(err));
		} finally {
			deps.browser.runEnded?.(save);
		}
	}

	/**
	 * Work that runs beside a browse run (owner, 2026-12-01; one reader per
	 * document, issue #42): in Tests mode each saved file is read into the
	 * test's sweep (its reader, its cache) so the sweep afterwards starts at
	 * extraction; elsewhere every saved document gets its own reader — the
	 * PDF agent for PDFs, the document reader for slides, Word files, notes
	 * and scans — and all of them run side by side, so ten saves are ten
	 * readers, not one long pass. Each reading comes back with the report,
	 * named after its file and grouped on the card. Each captured e-book
	 * spread is copied into a problems file. Usage counts under the browse
	 * job, as the sweep counts its reader and extractor. Without a usable
	 * reader engine there are no readings (the tutor can still read the
	 * files) and no copier (the agent copies pages itself).
	 */
	function browseFollowUps(loop: LoopContext, save: SaveTarget | null, activity: (line: string) => void) {
		const engine = pickEngine("pdf");
		const usable = engine !== undefined && (deps.providerKeyMissing?.(engine.model.provider, ROLE_SLOT.pdfReader) ?? null) === null;
		const sweepReader = save?.sweep ? deps.engineFor?.("sweepReader") : undefined;
		const sweepReaderUsable =
			sweepReader !== undefined && (deps.providerKeyMissing?.(sweepReader.model.provider, ROLE_SLOT.sweepReader) ?? null) === null;
		const sweepExtractor = save?.sweep ? deps.engineFor?.("sweepExtractor") : undefined;
		const sweepExtractorUsable =
			sweepExtractor !== undefined && (deps.providerKeyMissing?.(sweepExtractor.model.provider, ROLE_SLOT.sweepExtractor) ?? null) === null;
		const saveCopy = deps.browser?.saveCopiedPages;
		const canCopy = usable && save !== null && saveCopy !== undefined && (engine?.model.input.includes("image") ?? false);
		const controller = new AbortController();
		const onAbort = (): void => controller.abort();
		loop.abortSignal.addEventListener("abort", onAbort, { once: true });
		const inTurns = (limit: number) => {
			let running = 0;
			const waiting: Array<() => void> = [];
			return async <T>(work: () => Promise<T>): Promise<T> => {
				while (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
				running++;
				try {
					return await work();
				} finally {
					running--;
					waiting.shift()?.();
				}
			};
		};
		const readTurn = inTurns(READS_AT_ONCE);
		const copyTurn = inTurns(COPIES_AT_ONCE);
		const readings: Array<Promise<BrowseReading>> = [];
		const copies: Array<Promise<{ copy: BrowseCopy; item: SavedItem } | { failed: string } | null>> = [];
		const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
		const onUsage = (usage: Parameters<typeof piUsageToStep>[0]) => loop.onUsage(piUsageToStep(usage));
		return {
			canCopy,
			add: (item: SavedItem): void => {
				if (item.kind !== "file") return;
				const sweep = save?.sweep;
				if (sweep) {
					// The sweep reads every file in the folder: read it now, once,
					// and start finding its test items. The report doesn't wait —
					// a sweep that starts first joins any read or search still running.
					void readTurn(() => prefetchTranscript(sweep.testId, sweep.folder, item.path, {
						engines: {
							reader: sweepReaderUsable ? sweepReader : undefined,
							extractor: sweepExtractorUsable ? sweepExtractor : undefined,
						},
						signal: controller.signal,
						onUsage: (_role, usage) => onUsage(usage),
					}));
					return;
				}
				if (!usable) return;
				activity(`Reading ${item.name}`);
				const read = /\.pdf$/i.test(item.path)
					? readTurn(() =>
							runPdfReaderAgent(
								{ path: item.path, question: BROWSE_READING_QUESTION },
								{
									engine,
									abortSignal: controller.signal,
									chatId: loop.chatId,
									onUsage,
									// The file's name rides every step, so the live line
									// says WHICH document is being read.
									onActivity: (line: string) => activity(`Reading ${item.name} — ${line}`),
								},
							),
						).then(
							(result) => ({ path: item.path, name: item.name, brief: result.brief }),
							(error: unknown) => ({ path: item.path, name: item.name, brief: `PDF failed: ${reasonOf(error)}` }),
						)
					: isDocumentFile(item.path)
						? readTurn(() =>
								runDocumentReaderAgent(
									{ path: item.path },
									{ engine, abortSignal: controller.signal, chatId: loop.chatId, onUsage, onActivity: activity },
								),
							).then(
								(result) => ({ path: item.path, name: item.name, brief: result.brief }),
								(error: unknown) => ({ path: item.path, name: item.name, brief: `Reading failed: ${reasonOf(error)}` }),
							)
						: undefined;
				if (read) readings.push(read);
			},
			capture: (capture: PageCapture): void => {
				if (!canCopy || !save || !saveCopy) return;
				copies.push(
					copyTurn(async () => {
						const copied = await runPageCopier(capture, { engine, abortSignal: controller.signal, chatId: loop.chatId, onUsage });
						const written = await saveCopy(save, capture, copied);
						return written ? { copy: { path: written.item.path, pages: copied.pages, markdown: written.markdown }, item: written.item } : null;
					}).catch((error: unknown) => ({ failed: reasonOf(error) })),
				);
			},
			pending: (): number => readings.length + copies.length,
			finish: async () => {
				try {
					const read = await Promise.all(readings);
					const copied = await Promise.all(copies);
					return {
						readings: read,
						copies: copied.flatMap((entry) => (entry && "copy" in entry ? [entry.copy] : [])),
						copiedItems: copied.flatMap((entry) => (entry && "item" in entry ? [entry.item] : [])),
						copyFailures: copied.flatMap((entry) => (entry && "failed" in entry ? [entry.failed] : [])),
					};
				} finally {
					loop.abortSignal.removeEventListener("abort", onAbort);
				}
			},
			cancel: (): void => {
				controller.abort();
				loop.abortSignal.removeEventListener("abort", onAbort);
			},
		};
	}

	/** What the learner has asked for in the test's chat, in their own words (newest kept). */
	function learnerRequest(chatId: string): string {
		const messages = chatStore.getChat(chatId)?.messages ?? [];
		const said = messages.flatMap((message) => {
			if (message.role !== "user") return [];
			const content: unknown = message.content;
			if (typeof content === "string") return [content];
			if (!Array.isArray(content)) return [];
			return content.flatMap((part: unknown) => {
				const text = (part as { type?: unknown; text?: unknown } | null);
				return text?.type === "text" && typeof text.text === "string" ? [text.text] : [];
			});
		});
		return said.join("\n\n").trim().slice(-LEARNER_REQUEST_CHARS);
	}

	async function runSweepJob(
		jobId: string,
		model: PiEngine | undefined,
		passedInput: JobToolInput | undefined,
		loop: LoopContext,
	): Promise<void> {
		const ctx = jobContext(jobId);
		if (!ctx) return;

		const input = (passedInput ?? resolveInput(ctx.job, passedInput)) as SweepToolInput | undefined;
		const testId = typeof input?.testId === "string" ? input.testId : "";

		/** One failed-sweep outcome: honest record error, then the kind's
		 *  failure shape through finishJob (the teacher learns the outcome). */
		const fail = async (reason: string): Promise<void> => {
			if (stillRunning(jobId)) jobStore.updateJob(jobId, { error: reason });
			await finishJob(jobId, {
				ok: false,
				mode: "initial",
				points: 0,
				leftOut: 0,
				coverage: emptyCoverage(),
				error: reason,
			});
		};

		const store = deps.sweepStore;
		if (!store) {
			await fail("sweep store not wired");
			return;
		}
		if (!testId) {
			await fail("test id unavailable");
			return;
		}

		// The sweep's other two engines (2026-11-20): the extractor is
		// load-bearing — its provider key gone refuses the job before any
		// folder is read. The reader is best-effort: without its key the
		// sweep still runs and the affected pages carry "(vision failed)".
		const extractor = deps.engineFor?.("sweepExtractor");
		const extractorRefusal =
			extractor ? deps.providerKeyMissing?.(extractor.model.provider, ROLE_SLOT.sweepExtractor) ?? null : null;
		if (extractorRefusal) {
			await fail(extractorRefusal.error);
			return;
		}
		const reader = deps.engineFor?.("sweepReader");
		const readerKeyless =
			reader !== undefined &&
			(deps.providerKeyMissing?.(reader.model.provider, ROLE_SLOT.sweepReader) ?? null) !== null;

		// Mirror the sweep's own progress patches onto the job record so the
		// dispatch card and activity dock show the live line.
		const progressStore: SweepStore = {
			get: (id) => store.get(id),
			setFolder: (id, folder) => store.setFolder(id, folder),
			updateSweep: (id, patch) => {
				if (patch.activity !== undefined && stillRunning(jobId)) {
					jobStore.updateJob(jobId, { activity: patch.activity });
				}
				return store.updateSweep(id, patch);
			},
			saveSweepPlan: (id, draft, leftOut) => store.saveSweepPlan(id, draft, leftOut),
			setPendingAdditions: (id, additions) => store.setPendingAdditions(id, additions),
		};

		try {
			jobStore.updateJob(jobId, { activity: "reading materials" });
			// Reader/extractor are separate vision/cheap tiers; the picked engine
			// (KIND_ROLE.sweep = sweepMerger) merges. The orchestrator catches its
			// own errors into an outcome; the try/catch is a last-resort guard.
			const outcome: SweepResult = await (sweepOverride.current ?? runSweep)(testId, "initial", {
				store: progressStore,
				engines: {
					reader: readerKeyless ? undefined : reader,
					extractor,
					merger: model,
				},
				signal: loop.abortSignal,
				onUsage: (_role, usage) => loop.onUsage(piUsageToStep(usage)),
				request: learnerRequest(ctx.chatId),
			});
			if (!outcome.ok && stillRunning(jobId)) jobStore.updateJob(jobId, { error: outcome.error });
			await finishJob(jobId, outcome);
		} catch (err) {
			// The abort path flipped the record and owns the abort steer.
			if (loop.abortSignal.aborted) return;
			await fail(err instanceof Error ? err.message : String(err));
		}
	}

	return { runJob };
}

/** The scoring guideline saved beside a released paper: same year and set,
 *  named by the shared file-name rule. Undefined = none was saved. */
function pairedScoring(course: ApCourseRecord, paper: ApDocument): ApDocument | undefined {
	const pair = apPaperPair(paper);
	if (!pair) return undefined;
	return course.documents.find((document) => document.kind === "scoring" && document.id === pair.scoringId);
}

/** The fixed reasons a pair may fail with, verbatim. Anything else is an
 *  unexpected extraction/model error and reads as the plain "could not be
 *  read" (the real error goes to the log, never to the learner). */
const FIXED_PAIR_REASONS = new Set([
	"too long to index",
	"no readable text (scanned document)",
	"the indexer never submitted a question index",
]);

function pairFailureReason(err: unknown): string {
	const message = err instanceof Error ? err.message : String(err);
	return FIXED_PAIR_REASONS.has(message) ? message : "could not be read";
}

// ─── module-level pure helpers ──────────────────────────────────────────────

/** Failure shape (W6 brief): html === "" with "FAILED: …" notes. */
function isDemoFailure(result: DemoResult): boolean {
	return typeof result.html !== "string" || result.html.length === 0;
}

function isVisualFailure(result: VisualResult): boolean {
	return typeof result.svg !== "string" || result.svg.length === 0;
}

/** The pdf-reader's failure brief (mirrors the research failure shape). */
function isPdfFailure(result: PdfResult): boolean {
	return /^PDF failed:/i.test(result.brief);
}

/** The activity line shown in the UI: `web_search: "query"` / `web_fetch: host`. */
function activityLine(toolName: string, input: { query?: string; url?: string } | undefined): string {
	if (toolName === "web_search") return `web_search: "${input?.query ?? ""}"`;
	if (toolName === "web_fetch") return `web_fetch: ${hostOf(input?.url)}`;
	return toolName;
}

function hostOf(url: string | undefined): string {
	if (!url) return "(no url)";
	try {
		return new URL(url).hostname;
	} catch {
		return url.slice(0, 40);
	}
}

/** Sources for the result: markdown links cited in the brief, else fetched URLs. */
function parseSources(brief: string, fetchedUrls: string[]): ResearchResult["sources"] {
	const sources: ResearchResult["sources"] = [];
	const seen = new Set<string>();
	for (const match of brief.matchAll(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g)) {
		const title = (match[1] ?? "").trim();
		const url = match[2]!;
		if (!title || seen.has(url)) continue;
		seen.add(url);
		sources.push({ title, url });
	}
	if (sources.length === 0) {
		for (const url of fetchedUrls) {
			if (seen.has(url)) continue;
			seen.add(url);
			sources.push({ title: hostOf(url), url });
		}
	}
	return sources.slice(0, 10);
}
