/**
 * plan-timeline — where the time from a test-prep prompt to its plan went,
 * built from records that already exist: the session's messages, its jobs
 * (the browsing agent's timing and step log, the sweep) and the test's
 * timing log (each file's reading and the start of every sweep stage).
 * Pure: the caller loads the records (the speed-test pages, the
 * `npm run timing` script) and says whether work is still running.
 */

import type { BrowseLogEntry } from "./browse-agent.ts";
import type { JobRecord } from "./contracts/jobs.ts";

/** One line of a test's timing log (data/tests/<id>/timing.jsonl). A `read`
 *  is one file's reading, during the browse run or by the sweep itself; a
 *  `sweep` line marks the start of a stage. */
export type TimingEntry =
	| { at: string; event: "read"; file: string; during: "browse" | "sweep"; seconds: number }
	| { at: string; event: "sweep"; stage: "reading" | "finding" | "building" | "done" | "failed"; mode: "initial" | "resweep" };

export interface TimelineMessage {
	role: string;
	text: string;
	/** ms since the epoch. */
	at: number;
}

export interface TimelineInput {
	test: { id: string; title: string };
	chatId: string;
	messages: TimelineMessage[];
	/** Every job of the session, any order. */
	jobs: JobRecord[];
	timing: TimingEntry[];
	/** A turn or job of the session is still running. */
	active: boolean;
	/** Dollar estimate for a job, or null when it cannot be priced. */
	costOf?: (job: JobRecord) => number | null;
}

export interface TimelineJob {
	id: string;
	kind: "browse" | "sweep";
	startedAt: number;
	endedAt: number;
	status: "running" | "done" | "failed";
	error?: string;
	model?: string;
	/** The thinking level the job's model ran at, when recorded. */
	thinking?: string;
	steps?: number;
	tokens?: { input: number; output: number; cacheRead: number };
	cost: number | null;
}

export interface TimelineBrowse extends TimelineJob {
	kind: "browse";
	saved: number;
	browserMs?: number;
	modelMs?: number;
	log: BrowseLogEntry[];
}

export interface TimelineRow {
	at: number;
	text: string;
	details: string[];
}

export interface PlanTimeline {
	testId: string;
	testTitle: string;
	chatId: string;
	prompt?: { at: number; text: string };
	startedAt: number;
	status: "running" | "done" | "failed";
	/** When the plan was ready (done) or the run stopped (failed). */
	endedAt?: number;
	browses: TimelineBrowse[];
	sweep?: TimelineJob & {
		stages?: { readingMs: number; findingMs: number; buildingMs: number };
		readAhead: number;
		readNow: number;
	};
	/** Files read while the browsing agent worked. */
	readers: Array<{ file: string; seconds: number; at: number }>;
	rows: TimelineRow[];
	errors: string[];
}

const ms = (iso: string): number => new Date(iso).getTime();

/** m:ss, or h:mm:ss past an hour. */
export function formatSpan(milliseconds: number): string {
	const total = Math.max(0, Math.round(milliseconds / 1000));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = String(total % 60).padStart(2, "0");
	return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function oneLine(text: string, max = 80): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

interface BrowseResultShape {
	ok?: boolean;
	error?: string;
	steps?: number;
	saved?: unknown[];
	timing?: { browserSeconds: number; modelSeconds: number };
	log?: BrowseLogEntry[];
}

function jobBase(job: JobRecord, costOf: TimelineInput["costOf"]) {
	const result = (job.result ?? {}) as { ok?: boolean; error?: string };
	const failed = job.status === "error" || result.ok === false;
	const usage = job.usage;
	return {
		id: job.id,
		startedAt: ms(job.createdAt),
		endedAt: ms(job.updatedAt),
		status: job.status === "running" ? ("running" as const) : failed ? ("failed" as const) : ("done" as const),
		...(failed ? { error: result.error ?? job.error ?? job.status } : {}),
		...(usage ? { model: usage.model, steps: usage.steps } : {}),
		...(usage?.thinkingLevel ? { thinking: usage.thinkingLevel } : {}),
		...(usage
			? {
					tokens: {
						input: usage.inputTokens ?? 0,
						output: usage.outputTokens ?? 0,
						cacheRead: usage.cacheReadTokens ?? 0,
					},
				}
			: {}),
		cost: costOf ? costOf(job) : null,
	};
}

/**
 * The run of the test's LATEST plan building: its sweep job, the browse
 * jobs before it (after the session's previous sweep), the prompt that
 * started them, and the timing-log lines in that window. Before any sweep
 * has started, the run is the browse jobs after the last prompt.
 */
export function buildPlanTimeline(input: TimelineInput): PlanTimeline {
	const { test, chatId, costOf } = input;
	const jobs = [...input.jobs].sort((a, b) => ms(a.createdAt) - ms(b.createdAt));
	const sweeps = jobs.filter((job) => job.kind === "sweep" && (job.input as { testId?: string } | undefined)?.testId === test.id);
	const sweepJob = sweeps.at(-1);
	const previousSweepEnd = Math.max(0, ...sweeps.slice(0, -1).map((job) => ms(job.updatedAt)));
	const browseJobs = jobs.filter(
		(job) =>
			job.kind === "browse" &&
			ms(job.createdAt) > previousSweepEnd &&
			(sweepJob === undefined || ms(job.createdAt) < ms(sweepJob.createdAt)),
	);
	const userMessages = input.messages.filter((message) => message.role === "user").sort((a, b) => a.at - b.at);
	const firstJob = browseJobs[0] ?? sweepJob;
	const prompt = firstJob
		? [...userMessages].reverse().find((message) => message.at <= ms(firstJob.createdAt))
		: userMessages.at(-1);
	const startedAt = prompt?.at ?? (firstJob ? ms(firstJob.createdAt) : Date.now());

	const browses: TimelineBrowse[] = browseJobs.map((job) => {
		const result = (job.result ?? {}) as BrowseResultShape;
		return {
			...jobBase(job, costOf),
			kind: "browse",
			saved: result.saved?.length ?? 0,
			...(result.timing
				? { browserMs: result.timing.browserSeconds * 1000, modelMs: result.timing.modelSeconds * 1000 }
				: {}),
			...(result.steps !== undefined ? { steps: result.steps } : {}),
			log: result.log ?? [],
		};
	});

	const windowEnd = sweepJob ? ms(sweepJob.updatedAt) + 5000 : Number.POSITIVE_INFINITY;
	const timing = input.timing
		.filter((entry) => ms(entry.at) >= startedAt && ms(entry.at) <= windowEnd)
		.sort((a, b) => ms(a.at) - ms(b.at));
	const readers = timing.flatMap((entry) =>
		entry.event === "read" && entry.during === "browse" ? [{ file: entry.file, seconds: entry.seconds, at: ms(entry.at) }] : [],
	);

	let sweep: PlanTimeline["sweep"];
	if (sweepJob) {
		const stageAt = (stage: string) =>
			timing.find((entry) => entry.event === "sweep" && entry.stage === stage)?.at;
		const reading = stageAt("reading");
		const finding = stageAt("finding");
		const building = stageAt("building");
		const ended = stageAt("done") ?? stageAt("failed");
		const sweepReads = timing.filter((entry) => entry.event === "read" && entry.during === "sweep");
		const readNow = sweepReads.filter((entry) => entry.event === "read" && entry.seconds >= 1).length;
		sweep = {
			...jobBase(sweepJob, costOf),
			kind: "sweep",
			...(reading && finding && building && ended
				? {
						stages: {
							readingMs: ms(finding) - ms(reading),
							findingMs: ms(building) - ms(finding),
							buildingMs: ms(ended) - ms(building),
						},
					}
				: {}),
			readAhead: sweepReads.length - readNow,
			readNow,
		};
	}

	const status: PlanTimeline["status"] =
		sweep?.status === "done" ? "done" : sweep?.status === "failed" || !input.active ? "failed" : "running";
	const endedAt =
		status === "done" || sweep?.status === "failed"
			? sweep!.endedAt
			: status === "failed"
				? Math.max(startedAt, ...browses.map((browse) => browse.endedAt))
				: undefined;

	// ─── the readable timeline ──────────────────────────────────────────────
	const rows: TimelineRow[] = [];
	const row = (at: number, text: string, details: string[] = []) => rows.push({ at, text, details });
	if (prompt) row(prompt.at, "You sent the prompt");
	for (const message of userMessages) {
		if (message.at > startedAt && (endedAt === undefined || message.at < endedAt)) {
			row(message.at, `You replied: "${oneLine(message.text, 60)}"`);
		}
	}
	browses.forEach((browse, index) => {
		const label = browses.length > 1 ? `Browser agent (try ${index + 1})` : "Browser agent";
		const took = formatSpan(browse.endedAt - browse.startedAt);
		row(browse.startedAt, `${label} started`);
		if (browse.status === "running") return;
		if (browse.status === "failed") {
			row(browse.endedAt, `${label} stopped after ${took}: ${oneLine(browse.error ?? "", 90)}`);
			return;
		}
		row(
			browse.endedAt,
			`${label} finished in ${took}` +
				(browse.browserMs !== undefined && browse.modelMs !== undefined
					? ` (in the browser ${formatSpan(browse.browserMs)}, thinking ${formatSpan(browse.modelMs)})`
					: "") +
				`, ${browse.steps ?? 0} steps, ${browse.saved} ${browse.saved === 1 ? "file" : "files"} saved`,
		);
	});
	if (readers.length > 0) {
		const longest = Math.max(...readers.map((reader) => reader.seconds));
		row(
			Math.max(...readers.map((reader) => reader.at)),
			`Readers (run while browsing) done: ${readers.length} ${readers.length === 1 ? "file" : "files"}, longest ${formatSpan(longest * 1000)}`,
			readers.map((reader) => `${formatSpan(reader.seconds * 1000).padStart(6)}  ${reader.file}`),
		);
	}
	if (sweep) {
		row(
			sweep.startedAt,
			"Plan building started",
			sweep.stages
				? [
						`Reading files        ${formatSpan(sweep.stages.readingMs)}  (${sweep.readAhead} already read while browsing, ${sweep.readNow} read now)`,
						`Finding test items   ${formatSpan(sweep.stages.findingMs)}`,
						`Building the plan    ${formatSpan(sweep.stages.buildingMs)}`,
					]
				: sweep.status === "running"
					? []
					: ["(no stage times for this run: runs from before the timing log show the total only)"],
		);
		if (sweep.status === "done") row(sweep.endedAt, `Plan ready (plan building took ${formatSpan(sweep.endedAt - sweep.startedAt)})`);
		if (sweep.status === "failed") row(sweep.endedAt, `Plan building stopped: ${oneLine(sweep.error ?? "", 90)}`);
	}
	rows.sort((a, b) => a.at - b.at);

	const errors = [
		...browses.flatMap((browse) => (browse.error ? [`Browser agent: ${browse.error}`] : [])),
		...(sweep?.error ? [`Plan building: ${sweep.error}`] : []),
		...(status === "failed" && !sweep ? ["The session ended without building a plan."] : []),
	];

	return {
		testId: test.id,
		testTitle: test.title,
		chatId,
		...(prompt ? { prompt: { at: prompt.at, text: prompt.text } } : {}),
		startedAt,
		status,
		...(endedAt !== undefined ? { endedAt } : {}),
		browses,
		...(sweep ? { sweep } : {}),
		readers,
		rows,
		errors,
	};
}
