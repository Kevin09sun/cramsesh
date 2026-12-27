/**
 * Test-material sweep, orchestrator (Task 6).
 *
 * Runs one sweep of a test's materials folder end to end:
 *   enumerate → (cache | transcribe) → chunk → extract → merge → save.
 *
 * The first sweep saves an unconfirmed plan; a re-sweep reads only files
 * whose content hash changed, proposes the genuinely new material into
 * `pendingAdditions`, and never touches existing points. Coverage describes
 * the whole folder cumulatively; "couldn't read" (unreadable) stays distinct
 * from "read but found nothing" (empty).
 *
 * Model seams: the reader (vision descriptions), extractor and merger are
 * injected as PiEngines. `deps.describe` overrides the reader entirely, and
 * `deps.stages` overrides a stage (enumerate/extract/merge) for tests.
 */

import { createHash } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { ImageContent, TextContent, UserMessage, Usage } from "@earendil-works/pi-ai";
import { PATHS, type ModelRole } from "../../../../config.ts";
import {
	emptyCoverage,
	mergeCoverage,
	type LeftOutItem,
	type PlanDraftSection,
	type SweepCoverage,
	type SweepState,
	type ExistingPointSize,
	type TestRecord,
} from "../../../core/test-prep.ts";
import type { TimingEntry } from "../../../core/plan-timeline.ts";
import type { PiEngine } from "../../models.ts";
import { processImage } from "../../image-processing/index.ts";
import { runSubagent } from "../pi-run.ts";
import { chunkTranscripts, extractCandidates, type Candidate } from "./extract.ts";
import { mergeCandidates, type MergeInput, type MergeOutput } from "./merge.ts";
import {
	SWEEP_EXTENSIONS,
	enumerateFolder,
	transcribeFile,
	type Describe,
	type SweepFile,
	type Transcript,
} from "./transcribe.ts";

// ─── ports and inputs ───────────────────────────────────────────────────────

/** The store mints left-out ids, so a sweep may hand it id-less items. */
export type SweepLeftOutInput = Omit<LeftOutItem, "id"> & { id?: string };

/** The slice of the test store a sweep needs (structurally satisfied by testStore). */
export interface SweepStore {
	get(id: string): TestRecord | null;
	/** The folder the sweep reads (issue #81: a browse that saved into the
	 *  app-data fallback makes it the test's folder before the auto sweep). */
	setFolder(id: string, folder: string): TestRecord;
	updateSweep(id: string, patch: Partial<SweepState>): TestRecord;
	saveSweepPlan(id: string, draft: PlanDraftSection[], leftOut: SweepLeftOutInput[]): TestRecord;
	setPendingAdditions(
		id: string,
		additions: { sections: PlanDraftSection[]; leftOut: SweepLeftOutInput[] },
	): TestRecord;
}

/** Test seam: replace a filesystem or model-backed stage wholesale. */
export interface SweepStageOverrides {
	enumerate?: typeof enumerateFolder;
	extract?: typeof extractCandidates;
	merge?: typeof mergeCandidates;
	/** Per-file read limit in ms (default FILE_READ_LIMIT_MS). */
	readLimitMs?: number;
}

export interface SweepDeps {
	store: SweepStore;
	engines: { reader?: PiEngine; extractor?: PiEngine; merger?: PiEngine };
	/** Default: the reader engine via runSubagent with image content parts. */
	describe?: Describe;
	signal?: AbortSignal;
	onUsage?: (role: ModelRole, usage: Usage) => void;
	/** What the learner asked for, in their own words: picks the outline when there are several. */
	request?: string;
	/** Tests replace the model-backed extractor/merger (and enumerate) here. */
	stages?: SweepStageOverrides;
}

export interface SweepOutcome {
	ok: boolean;
	mode: "initial" | "resweep";
	points: number;
	leftOut: number;
	coverage: SweepCoverage;
	error?: string;
}

// ─── constants ──────────────────────────────────────────────────────────────

/** Extractor chunk budget in tokens (chars/4, the app-wide chunkNotes unit):
 *  about one page. Given several pages at once, the extractor sometimes stops
 *  partway and whole pages yield nothing. */
export const CHUNK_BUDGET = 1024;
/** Bounded extractor concurrency across chunks. */
const EXTRACT_CONCURRENCY = 12;
/** Files read at once. Descriptions inside them are bounded by the shared
 *  vision pool (12 process-wide, see vision-slots.ts), so picture-heavy files
 *  read side by side instead of queueing three at a time. */
const TRANSCRIBE_FILE_CONCURRENCY = 8;
/** Longest the sweep waits for one file's read before listing it unreadable
 *  and building the plan from the rest. A read that never ends once kept a
 *  plan on "Reading your materials" for good (2026-12-17); the longest real
 *  read on record is about two minutes. */
const FILE_READ_LIMIT_MS = 10 * 60_000;
const FOLDER_TIMEOUT_ENTRY = "(folder listing timed out — some files may be missing)";
/** Files named as an outline; when there are none, the next best guides. */
const OUTLINE_FILE = /outline/i;
const GUIDE_FILE = /syllabus|study guide|review/i;
/** Most outline text one plan writer gets (an outline is a page or two). */
const OUTLINE_CHARS = 40_000;
const CACHE_META = /^<!-- sweep-cache: (\{.*\}) -->\n/;

const READER_SYSTEM = `You are a vision reader for a test-prep study app. Describe the supplied image(s) faithfully so a
teacher can build a test plan from them: transcribe visible text, name every figure, diagram, table, axis, caption and
value, and keep the reading order. For a scanned page, transcribe the text rather than summarizing it. Reply with only
the description.`;

// ─── small helpers ──────────────────────────────────────────────────────────

function nowIso(): string {
	return new Date().toISOString();
}

function reasonOf(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const flat = message.replace(/\s+/g, " ").trim();
	return flat || "unknown error";
}

/** "1 file" / "2 files" — failure messages read as prose. */
function plural(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`;
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
	}
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true;
	if (error instanceof Error) {
		return error.name === "AbortError" || error.message === "aborted" || error.message === "Aborted";
	}
	return false;
}

async function mapLimit<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (true) {
			const index = next++;
			if (index >= items.length) return;
			results[index] = await fn(items[index]!, index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
	return results;
}

function hashMap(files: SweepFile[]): Record<string, string> {
	const map: Record<string, string> = {};
	for (const file of files) map[file.rel] = file.hash;
	return map;
}

type FileStats = NonNullable<SweepState["fileStats"]>;

/** Coverage counts as sums over the per-file stats of files currently present
 *  (I3): a re-read file replaces its own counts, a removed file's counts leave
 *  with it, and a failed run adds nothing. */
function coverageTotals(stats: FileStats): Pick<SweepCoverage, "files" | "pages" | "visionPages"> {
	let pages = 0;
	let visionPages = 0;
	for (const stat of Object.values(stats)) {
		pages += stat.pages;
		visionPages += stat.visionPages;
	}
	return { files: Object.keys(stats).length, pages, visionPages };
}

/** Does an unreadable entry name this marker's file+unit (e.g. "a.pdf p. 1 (vision failed)")? */
function unreadableCovers(marker: string, unreadable: string[]): boolean {
	return unreadable.some((entry) => {
		if (entry === marker) return true;
		if (!entry.startsWith(marker)) return false;
		const boundary = entry.charAt(marker.length);
		return (
			boundary === " " ||
			boundary === ":" ||
			boundary === "(" ||
			boundary === "·" ||
			boundary === "-" ||
			boundary === "–" ||
			boundary === "—"
		);
	});
}

/**
 * The outline files' full text, or "". Files named as an outline win; when
 * there are none, a syllabus, study guide or review sheet stands in. Several
 * (an old outline saved beside this test's) all go to the plan writer, each
 * headed by its name, and it follows the one for the learner's request.
 */
export function outlineText(transcripts: Transcript[]): string {
	const named = (pattern: RegExp) => transcripts.filter((transcript) => pattern.test(path.basename(transcript.rel)));
	const outlines = named(OUTLINE_FILE).length > 0 ? named(OUTLINE_FILE) : named(GUIDE_FILE);
	const text = (transcript: Transcript): string => transcript.markdown.replace(/^<!-- sweep-cache: .* -->\r?\n/, "");
	if (outlines.length <= 1) return outlines[0] ? text(outlines[0]).slice(0, OUTLINE_CHARS) : "";
	const parts: string[] = [];
	let room = OUTLINE_CHARS;
	for (const transcript of outlines) {
		if (room <= 0) break;
		const part = `--- Outline file: ${path.basename(transcript.rel)} ---\n${text(transcript)}`.slice(0, room);
		parts.push(part);
		room -= part.length;
	}
	return parts.join("\n\n");
}

/** Each existing point followed by its checklist items (one per line), so a
 *  re-sweep never re-proposes them. */
function existingPointSizes(record: TestRecord): ExistingPointSize[] {
	return record.sections.flatMap((section) =>
		section.points.map((point) => ({ text: point.text, items: point.items.map((item) => item.text) })),
	);
}

/** Marker lines survive an interrupted (or retried) transcription; derive a page count from them. */
function pagesFromMarkdown(markdown: string): number {
	return (markdown.match(/^<!-- source: .* -->$/gm) ?? []).length;
}

// ─── transcript cache ───────────────────────────────────────────────────────

function cacheDirFor(testId: string): string {
	return path.join(PATHS.tests, testId, "sweep");
}

// ─── timing log ─────────────────────────────────────────────────────────────

type TimingEvent = TimingEntry extends infer E ? (E extends TimingEntry ? Omit<E, "at"> : never) : never;

export function timingLogPath(testId: string): string {
	return path.join(PATHS.tests, testId, "timing.jsonl");
}

/** Append one timing line; best-effort, never awaited by the sweep. */
function logTiming(testId: string, event: TimingEvent): void {
	const file = timingLogPath(testId);
	const line = `${JSON.stringify({ at: nowIso(), ...event })}\n`;
	void fsp
		.mkdir(path.dirname(file), { recursive: true })
		.then(() => fsp.appendFile(file, line))
		.catch(() => {});
}

const secondsSince = (startMs: number): number => Math.round((Date.now() - startMs) / 100) / 10;

function toCache(file: SweepFile, transcript: Transcript): string {
	const meta = JSON.stringify({
		rel: file.rel,
		pages: transcript.pages,
		visionPages: transcript.visionPages,
		unreadable: transcript.unreadable,
	});
	return `<!-- sweep-cache: ${meta} -->\n${transcript.markdown}`;
}

/** A transcript read under one name, carried over to another: the cache and
 *  shared reads are keyed by content, and the same file is named from
 *  different roots (the browse prefetch names it from the test folder, a
 *  sweep run on a subfolder from that subfolder). Only this file's own
 *  source markers and unreadable notes carry its name. */
function relabel(transcript: Transcript, rel: string): Transcript {
	if (transcript.rel === rel) return transcript;
	const from = transcript.rel;
	return {
		...transcript,
		rel,
		markdown: transcript.markdown.split(`<!-- source: ${from} `).join(`<!-- source: ${rel} `),
		unreadable: transcript.unreadable.map((entry) => (entry.startsWith(`${from} `) ? `${rel}${entry.slice(from.length)}` : entry)),
	};
}

/** The cached transcript, or null when the cache is absent/foreign/unparseable. */
function fromCache(file: SweepFile, raw: string): Transcript | null {
	const match = CACHE_META.exec(raw);
	if (!match) {
		const markdown = raw;
		return { rel: file.rel, markdown, pages: pagesFromMarkdown(markdown), visionPages: 0, unreadable: [] };
	}
	let meta: { rel?: unknown; pages?: unknown; visionPages?: unknown; unreadable?: unknown };
	try {
		meta = JSON.parse(match[1]!);
	} catch {
		return null;
	}
	if (typeof meta.rel !== "string") return null;
	// The cache is keyed by content hash only: a transcript cached under
	// another name (a same-content file, or this file named from another
	// root) is reused with its source markers renamed.
	return relabel({
		rel: meta.rel,
		markdown: raw.slice(match[0].length),
		pages: typeof meta.pages === "number" ? meta.pages : 0,
		visionPages: typeof meta.visionPages === "number" ? meta.visionPages : 0,
		unreadable: Array.isArray(meta.unreadable)
			? meta.unreadable.filter((entry): entry is string => typeof entry === "string")
			: [],
	}, file.rel);
}

async function transcribeOne(
	file: SweepFile,
	describe: Describe,
	signal: AbortSignal | undefined,
	activity: (line: string) => void,
	cacheDir: string,
	hasReader: boolean,
): Promise<Transcript> {
	throwIfAborted(signal);
	const cacheFile = path.join(cacheDir, `${file.hash}.md`);
	try {
		const cached = fromCache(file, await fsp.readFile(cacheFile, "utf8"));
		if (cached) return cached;
	} catch {
		// No cache entry: transcribe from the source.
	}

	activity(`Reading ${file.rel}`);
	const transcript = await transcribeFile(file, { describe, signal, onActivity: activity, hasReader });
	// A transcript with an unreadable unit is not a finished read: caching it
	// would replay the failure forever. It is re-read on the next sweep.
	if (transcript.unreadable.length === 0) {
		try {
			await fsp.mkdir(cacheDir, { recursive: true });
			// Whole or not at all: sync may be reading the folder.
			const unfinished = `${cacheFile}.tmp-${process.pid}`;
			await fsp.writeFile(unfinished, toCache(file, transcript), "utf8");
			await fsp.rename(unfinished, cacheFile);
		} catch {
			// A cache write failure is not worth failing the sweep over.
		}
	}
	return transcript;
}

// ─── shared reads and prefetch ──────────────────────────────────────────────

/** Reads currently in flight, keyed by cache dir and content hash — a sweep
 *  that starts while a prefetch of the same file runs joins its read instead
 *  of starting a second one, whatever root each names the file from. */
const inFlightReads = new Map<string, Promise<Transcript>>();

function readKey(cacheDir: string, file: SweepFile): string {
	return `${cacheDir}\0${file.hash}`;
}

/** transcribeOne with one shared read per file: the first caller starts it,
 *  any caller arriving while it runs gets the same promise, and the entry is
 *  dropped when it settles. */
function transcribeShared(
	file: SweepFile,
	describe: Describe,
	signal: AbortSignal | undefined,
	activity: (line: string) => void,
	cacheDir: string,
	hasReader: boolean,
): Promise<Transcript> {
	const key = readKey(cacheDir, file);
	const inFlight = inFlightReads.get(key);
	// A joined read stopped by its own caller (a stopped browse run) is not
	// this caller's failure: read again (the entry is gone once it settled).
	if (inFlight) {
		return inFlight.then(
			(transcript) => relabel(transcript, file.rel),
			(error: unknown) => {
				if (signal?.aborted) throw error;
				return transcribeShared(file, describe, signal, activity, cacheDir, hasReader);
			},
		);
	}
	const read = transcribeOne(file, describe, signal, activity, cacheDir, hasReader).finally(() => {
		if (inFlightReads.get(key) === read) inFlightReads.delete(key);
	});
	inFlightReads.set(key, read);
	return read;
}

/** transcribeShared, but a read still running after `limitMs` stops being
 *  waited for: the file is listed unreadable and its read is forgotten, so
 *  the next sweep starts a fresh one instead of joining it. A read that does
 *  finish later still fills the cache. */
async function transcribeWithin(
	file: SweepFile,
	describe: Describe,
	signal: AbortSignal | undefined,
	activity: (line: string) => void,
	cacheDir: string,
	hasReader: boolean,
	limitMs: number,
): Promise<Transcript> {
	const read = transcribeShared(file, describe, signal, activity, cacheDir, hasReader);
	const key = readKey(cacheDir, file);
	const shared = inFlightReads.get(key);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), limitMs);
	});
	try {
		const transcript = await Promise.race([read, late]);
		if (transcript) return transcript;
	} finally {
		clearTimeout(timer);
	}
	read.catch(() => {});
	if (shared && inFlightReads.get(key) === shared) inFlightReads.delete(key);
	return { rel: file.rel, markdown: "", pages: 0, visionPages: 0, unreadable: [`${file.rel} (took too long to read)`] };
}

/** Read one file into a test's sweep cache ahead of its sweep (the browsing
 *  agent calls this as each file is saved). Never throws; a file outside the
 *  folder or of an unsupported type is skipped. */
export async function prefetchTranscript(
	testId: string,
	folder: string,
	absPath: string,
	deps: Pick<SweepDeps, "engines" | "describe" | "signal" | "onUsage" | "stages">,
): Promise<void> {
	try {
		let root = path.resolve(folder);
		try {
			root = await fsp.realpath(root);
		} catch {
			// Missing folder: the relative-path check below skips every file.
		}
		const abs = await fsp.realpath(absPath);
		const rel = path.relative(root, abs).split(path.sep).join("/");
		if (rel.startsWith("..") || path.isAbsolute(rel)) return;
		const ext = path.extname(abs).toLowerCase();
		if (!SWEEP_EXTENSIONS.has(ext)) return;
		const hash = createHash("sha256").update(await fsp.readFile(abs)).digest("hex");
		const describe = deps.describe ?? readerDescribe(deps);
		const hasReader = deps.describe !== undefined || deps.engines.reader !== undefined;
		const started = Date.now();
		const transcript = await transcribeShared({ rel, abs, ext, hash }, describe, deps.signal, () => {}, cacheDirFor(testId), hasReader);
		logTiming(testId, { event: "read", file: rel, during: "browse", seconds: secondsSince(started) });
		// Start finding its test items now too; the sweep takes the result (or
		// joins the search) instead of starting from scratch.
		const extractor = deps.engines.extractor;
		if (extractor || deps.stages?.extract) {
			void extractShared(transcript, hash, deps.stages?.extract ?? extractCandidates, {
				engine: extractor,
				signal: deps.signal,
				onUsage: (usage: Usage) => deps.onUsage?.("sweepExtractor", usage),
			}, false).catch(() => {});
		}
	} catch (error) {
		// A prefetch is an optimisation: the sweep reads the file itself if this
		// failed (including an abort), so only note it.
		console.warn(`[sweep] prefetch skipped ${absPath}:`, error);
	}
}

// ─── default reader (describe) ──────────────────────────────────────────────

/** Provider errors that mean "too many at once" rather than "this picture is
 *  broken": worth a short wait and another try now that descriptions run in
 *  parallel. */
const RATE_LIMIT = /\b429\b|rate.?limit|too many requests|overload|temporarily unavailable/i;
/** Waits before the second and third attempt of one description. */
const RATE_LIMIT_WAITS_MS = [600, 1_500];

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" }));
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(signal?.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" }));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function readerDescribe(deps: Pick<SweepDeps, "engines" | "signal" | "onUsage">): Describe {
	return async (images, hint) => {
		const engine = deps.engines.reader;
		// Missing reader is an ordinary vision failure: transcribeFile records
		// "(vision failed)" and keeps the page's text.
		if (!engine) throw new Error("no reader model configured");

		const content: Array<TextContent | ImageContent> = [{ type: "text", text: hint }];
		for (const image of images) {
			const processed = await processImage(image.png, image.mime, {
				resizeOptions: engine.model.inputLimits?.images?.resize,
			});
			if (processed.ok) {
				content.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
			} else {
				content.push({ type: "text", text: processed.message });
			}
		}
		const message: UserMessage = { role: "user", content, timestamp: Date.now() };
		for (let attempt = 0; ; attempt++) {
			try {
				const result = await runSubagent([], {
					role: "sweepReader",
					engine,
					systemPrompt: READER_SYSTEM,
					messages: [message],
					maxTurns: 1,
					abortSignal: deps.signal,
					onUsage: (usage) => deps.onUsage?.("sweepReader", usage),
				});
				return result.text;
			} catch (error) {
				// A provider rate limit is not this picture's failure: wait and try
				// again. A real failure still ends as "(vision failed)".
				const wait = RATE_LIMIT_WAITS_MS[attempt];
				if (wait === undefined || deps.signal?.aborted || !RATE_LIMIT.test(reasonOf(error))) throw error;
				await abortableSleep(wait, deps.signal);
			}
		}
	};
}

// ─── enumeration and extraction ─────────────────────────────────────────────

async function enumerateWithRetry(
	folder: string,
	enumerate: typeof enumerateFolder,
	signal?: AbortSignal,
): Promise<{ files: SweepFile[]; unsupported: string[]; unreadable: string[]; timedOut: boolean }> {
	try {
		return await enumerate(folder, undefined, signal);
	} catch (first) {
		if (isAbort(first, signal)) throw first;
		try {
			return await enumerate(folder, undefined, signal);
		} catch (second) {
			if (isAbort(second, signal)) throw second;
			throw new Error(`could not list the folder: ${reasonOf(second)}`);
		}
	}
}

/** The `<!-- source: … -->` markers present in one chunk, first-appearance
 *  order (used when a chunk's extraction fails and extractCandidates never
 *  returns). */
function markersInChunk(chunk: string): string[] {
	const markers: string[] = [];
	for (const line of chunk.split("\n")) {
		const match = /^<!-- source: (.+?) -->$/.exec(line.trim());
		if (match && !markers.includes(match[1]!)) markers.push(match[1]!);
	}
	return markers;
}

// ─── finding test items, shared ─────────────────────────────────────────────

/** What one file gave the extractor. */
interface FileExtraction {
	candidates: Candidate[];
	markers: string[];
	failures: string[];
}

type ExtractOptions = Parameters<typeof extractCandidates>[1];

/** Extractor calls in flight across every file being searched at once (the
 *  browse prefetch and the sweep share the bound). */
let extractsRunning = 0;
const extractWaiting: Array<() => void> = [];

async function inExtractTurn<T>(work: () => Promise<T>): Promise<T> {
	while (extractsRunning >= EXTRACT_CONCURRENCY) await new Promise<void>((resolve) => extractWaiting.push(resolve));
	extractsRunning++;
	try {
		return await work();
	} finally {
		extractsRunning--;
		extractWaiting.shift()?.();
	}
}

async function extractChunk(
	chunk: string,
	extract: typeof extractCandidates,
	options: ExtractOptions,
): Promise<{ candidates: Candidate[]; markersSeen: string[]; failures: string[] }> {
	throwIfAborted(options.signal);
	try {
		return { ...(await extract(chunk, options)), failures: [] };
	} catch (first) {
		if (isAbort(first, options.signal)) throw first;
		// One chunk's model call must never kill the whole sweep: retry
		// once, then record its markers as unreadable and move on (I7).
		try {
			return { ...(await extract(chunk, options)), failures: [] };
		} catch (second) {
			if (isAbort(second, options.signal)) throw second;
			const markers = markersInChunk(chunk);
			return { candidates: [], markersSeen: markers, failures: markers.map((marker) => `${marker} (extraction failed)`) };
		}
	}
}

async function extractFile(transcript: Transcript, extract: typeof extractCandidates, options: ExtractOptions): Promise<FileExtraction> {
	const chunks = chunkTranscripts([transcript], CHUNK_BUDGET);
	const results = await Promise.all(chunks.map((chunk) => inExtractTurn(() => extractChunk(chunk, extract, options))));
	const markers: string[] = [];
	for (const result of results) {
		for (const marker of result.markersSeen) {
			if (!markers.includes(marker)) markers.push(marker);
		}
	}
	return {
		candidates: results.flatMap((result) => result.candidates),
		markers,
		failures: results.flatMap((result) => result.failures),
	};
}

/**
 * Each file's search for test items, started as soon as the file is read
 * (while the browser is still saving, or as the sweep reads it) and taken by
 * the sweep that needs it. Keyed by extractor, content and file name: a file
 * is searched under its own name, so the same file named from another root
 * (pulled/<date>/x.pdf vs x.pdf) is the same search. A sweep drops the entry
 * it takes; a failed search is dropped; only the newest EXTRACTIONS_KEPT stay.
 */
const sharedExtractions = new WeakMap<typeof extractCandidates, Map<string, Promise<FileExtraction>>>();
const EXTRACTIONS_KEPT = 200;

function renameExtraction(found: FileExtraction, from: string, rel: string): FileExtraction {
	if (from === rel) return found;
	const rename = (source: string): string =>
		source === from ? rel : source.startsWith(`${from} `) ? `${rel}${source.slice(from.length)}` : source;
	return {
		candidates: found.candidates.map((candidate) => ({ ...candidate, source: rename(candidate.source) })),
		markers: found.markers.map(rename),
		failures: found.failures.map(rename),
	};
}

function extractShared(
	transcript: Transcript,
	hash: string,
	extract: typeof extractCandidates,
	options: ExtractOptions,
	take: boolean,
): Promise<FileExtraction> {
	let byKey = sharedExtractions.get(extract);
	if (!byKey) {
		byKey = new Map();
		sharedExtractions.set(extract, byKey);
	}
	const shelf = byKey;
	const name = path.posix.basename(transcript.rel);
	const engine = options.engine;
	const key = `${engine ? `${engine.model.provider}:${engine.model.id}:${engine.level ?? ""}` : ""}\0${hash}\0${name}`;
	let found = shelf.get(key);
	if (!found) {
		const started = extractFile(relabel(transcript, name), extract, options);
		found = started;
		shelf.set(key, started);
		started.catch(() => {
			if (shelf.get(key) === started) shelf.delete(key);
		});
		while (shelf.size > EXTRACTIONS_KEPT) shelf.delete(shelf.keys().next().value!);
	}
	if (take) shelf.delete(key);
	return found.then((result) => renameExtraction(result, name, transcript.rel));
}

// ─── the sweep ──────────────────────────────────────────────────────────────

export async function runSweep(
	testId: string,
	mode: "initial" | "resweep",
	deps: SweepDeps,
): Promise<SweepOutcome> {
	const record = deps.store.get(testId);
	if (!record) {
		return {
			ok: false,
			mode,
			points: 0,
			leftOut: 0,
			coverage: emptyCoverage(),
			error: `test not found: ${testId}`,
		};
	}
	if (!record.folder) {
		return {
			ok: false,
			mode,
			points: 0,
			leftOut: 0,
			coverage: emptyCoverage(),
			error: "no folder stored for this test",
		};
	}

	// Crash recovery (initial mode, 2026-11-20): the plan save landed and the
	// process died before the sweep closed. The record is the truth — saved
	// sections alone prove the plan was written (the sweep_materials tool gate
	// already prevents a genuine second initial sweep), so report what it
	// holds instead of re-reading the folder and re-proposing over it.
	if (mode === "initial" && record.sections.length > 0) {
		const coverage = record.sweep?.coverage ?? emptyCoverage();
		if (record.sweep?.status === "running") {
			deps.store.updateSweep(testId, { status: "done", finishedAt: nowIso(), coverage });
		}
		return {
			ok: true,
			mode,
			points: record.sections.reduce((total, section) => total + section.points.length, 0),
			leftOut: (record.leftOut ?? []).length,
			coverage,
		};
	}

	const startedAt = nowIso();
	const previousHashes = record.sweep?.fileHashes ?? {};
	const previousCoverage = record.sweep?.coverage;
	const previousStats: FileStats = record.sweep?.fileStats ?? {};

	let lastActivity = "";
	const activity = (line: string): void => {
		if (line === lastActivity) return;
		lastActivity = line;
		deps.store.updateSweep(testId, { activity: line });
	};

	const fail = (message: string, coverage?: SweepCoverage): SweepOutcome => {
		logTiming(testId, { event: "sweep", stage: "failed", mode });
		deps.store.updateSweep(testId, {
			status: "error",
			error: message,
			...(coverage === undefined ? {} : { coverage }),
		});
		return { ok: false, mode, points: 0, leftOut: 0, coverage: coverage ?? emptyCoverage(), error: message };
	};

	const aborted = (): SweepOutcome => {
		logTiming(testId, { event: "sweep", stage: "failed", mode });
		deps.store.updateSweep(testId, { status: "error", error: "Aborted" });
		return { ok: false, mode, points: 0, leftOut: 0, coverage: emptyCoverage(), error: "Aborted" };
	};

	logTiming(testId, { event: "sweep", stage: "reading", mode });
	deps.store.updateSweep(testId, {
		status: "running",
		startedAt,
		activity: "Reading your materials",
		// Explicit undefined clears a previous run's terminal fields (JSON
		// omits them on write), so a restarted sweep never carries the old
		// error or finish time into its "running" state.
		error: undefined,
		finishedAt: undefined,
	});

	try {
		const enumeration = await enumerateWithRetry(record.folder, deps.stages?.enumerate ?? enumerateFolder, deps.signal);
		throwIfAborted(deps.signal);

		const files = enumeration.files;
		const present = new Set(files.map((file) => file.rel));
		// A timed-out walk is not evidence of deletion: files it did not reach
		// are neither "removed" nor dropped from the hash baseline.
		const removed =
			mode === "resweep" && !enumeration.timedOut
				? Object.keys(previousHashes)
						.filter((rel) => !present.has(rel))
						.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
				: [];
		const changed =
			mode === "resweep"
				? files.filter(
						(file) =>
							previousHashes[file.rel] !== file.hash ||
							// I4: a file with an unreadable unit was never a
							// finished read — re-read it even when unchanged.
							unreadableCovers(file.rel, previousCoverage?.unreadable ?? []),
					)
				: files;
		const currentHashes = hashMap(files);
		const fileHashes =
			mode === "resweep" && enumeration.timedOut
				? { ...previousHashes, ...currentHashes }
				: currentHashes;

		// Nothing new on disk: finish without any model call and record the
		// zero-file re-sweep for the "last re-sweep: +0 files" note.
		if (mode === "resweep" && changed.length === 0) {
			const runCoverage: SweepCoverage = {
				files: 0,
				pages: 0,
				visionPages: 0,
				unsupported: [...enumeration.unsupported],
				unreadable: [
					...enumeration.unreadable,
					...(enumeration.timedOut ? [FOLDER_TIMEOUT_ENTRY] : []),
				],
				empty: [],
				removed,
			};
			const finishedAt = nowIso();
			const fileStats: FileStats = { ...previousStats };
			for (const rel of removed) delete fileStats[rel];
			// Nothing was read this run: the totals are the whole folder's
			// per-file stats, minus anything removed from disk.
			const coverage: SweepCoverage = {
				...mergeCoverage(previousCoverage, { ...runCoverage, readFiles: [] }, finishedAt),
				...coverageTotals(fileStats),
			};
			logTiming(testId, { event: "sweep", stage: "done", mode });
			deps.store.updateSweep(testId, { status: "done", finishedAt, coverage, fileHashes, fileStats });
			return { ok: true, mode, points: 0, leftOut: 0, coverage };
		}

		const extract = deps.stages?.extract ?? extractCandidates;
		const merge = deps.stages?.merge ?? mergeCandidates;
		if (!deps.stages?.extract && !deps.engines.extractor) return fail("models not configured: cheap");
		if (!deps.stages?.merge && !deps.engines.merger) return fail("models not configured: strong");

		const describe = deps.describe ?? readerDescribe(deps);
		// A reader exists only when one was injected or a reader engine is
		// configured; otherwise PDF vision pages are marked failed unrendered.
		const hasReader = deps.describe !== undefined || deps.engines.reader !== undefined;
		const cacheDir = cacheDirFor(testId);
		const extractOptions: ExtractOptions = {
			engine: deps.engines.extractor,
			signal: deps.signal,
			onUsage: (usage: Usage) => deps.onUsage?.("sweepExtractor", usage),
		};
		// A search joined from a stopped browse run is not this sweep's failure:
		// search again under the sweep's own signal.
		const takeExtraction = (transcript: Transcript, hash: string): Promise<FileExtraction> =>
			extractShared(transcript, hash, extract, extractOptions, true).catch((error: unknown) => {
				if (deps.signal?.aborted) throw error;
				return extractShared(transcript, hash, extract, extractOptions, true);
			});
		// Each file's search starts as soon as it is read, beside the reads still running.
		const extractions: Array<Promise<FileExtraction>> = [];
		const transcripts = await mapLimit(changed, TRANSCRIBE_FILE_CONCURRENCY, async (file, index) => {
			throwIfAborted(deps.signal);
			const started = Date.now();
			const transcript = await transcribeWithin(
				file,
				describe,
				deps.signal,
				activity,
				cacheDir,
				hasReader,
				deps.stages?.readLimitMs ?? FILE_READ_LIMIT_MS,
			);
			logTiming(testId, { event: "read", file: file.rel, during: "sweep", seconds: secondsSince(started) });
			const extraction = takeExtraction(transcript, file.hash);
			extraction.catch(() => {});
			extractions[index] = extraction;
			return transcript;
		});

		logTiming(testId, { event: "sweep", stage: "finding", mode });
		activity("Finding testable items");
		let searched = 0;
		const found = await Promise.all(
			extractions.map((extraction) =>
				extraction.then((result) => {
					searched++;
					activity(`Finding testable items — ${searched} of ${extractions.length} files`);
					return result;
				}),
			),
		);
		const markers: string[] = [];
		for (const result of found) {
			for (const marker of result.markers) {
				if (!markers.includes(marker)) markers.push(marker);
			}
		}
		const extracted = {
			candidates: found.flatMap((result) => result.candidates),
			markers,
			failures: found.flatMap((result) => result.failures),
		};
		throwIfAborted(deps.signal);

		const unreadable = [
			...transcripts.flatMap((transcript) => transcript.unreadable),
			...extracted.failures,
			...enumeration.unreadable,
			...(enumeration.timedOut ? [FOLDER_TIMEOUT_ENTRY] : []),
		];
		const cited = new Set(extracted.candidates.map((candidate) => candidate.source));
		const runCoverage: SweepCoverage = {
			files: changed.length,
			pages: transcripts.reduce((total, transcript) => total + transcript.pages, 0),
			visionPages: transcripts.reduce((total, transcript) => total + transcript.visionPages, 0),
			unsupported: [...enumeration.unsupported],
			unreadable,
			// Read but yielded nothing — never a unit that couldn't be read.
			empty: extracted.markers.filter(
				(marker) => !cited.has(marker) && !unreadableCovers(marker, unreadable),
			),
			removed,
		};

		const input: MergeInput = {
			candidates: extracted.candidates,
			// A re-sweep must slot additions into the plan the learner already
			// has; only a first sweep derives the outline from the material.
			outline:
				mode === "resweep"
					? record.sections.map((section) => section.title).join("\n")
					: outlineText(transcripts),
			request: deps.request ?? "",
			existingPoints: existingPointSizes(record),
			existingLeftOut: (record.leftOut ?? []).map((item) => item.text),
		};

		const runMerge = (): Promise<MergeOutput> =>
			merge(input, {
				engine: deps.engines.merger,
				signal: deps.signal,
				onUsage: (usage) => deps.onUsage?.("sweepMerger", usage),
				onProgress: (step) =>
					activity(
						step === "joining"
							? "Building the plan: joining the parts"
							: `Building the plan: part ${step.part} of ${step.total}`,
					),
			});

		activity("Building the plan");
		logTiming(testId, { event: "sweep", stage: "building", mode });
		let merged: MergeOutput;
		try {
			merged = await runMerge();
		} catch (first) {
			if (isAbort(first, deps.signal)) throw first;
			activity("Building the plan — retrying");
			try {
				merged = await runMerge();
			} catch (second) {
				if (isAbort(second, deps.signal)) throw second;
				const message = `${reasonOf(second)}. Read ${plural(runCoverage.files, "file", "files")} · ${plural(runCoverage.pages, "page", "pages")}.`;
				// Keep the cumulative audit baseline: a failed run must neither
				// shrink the report nor fold this run's counts (I3) — the totals
				// stay the previous run's while the lists may still describe
				// what was re-read.
				const failureCoverage: SweepCoverage = {
					...mergeCoverage(previousCoverage, {
						...runCoverage,
						readFiles: changed.map((file) => file.rel),
					}),
					...coverageTotals(previousStats),
				};
				return fail(message, failureCoverage);
			}
		}

		throwIfAborted(deps.signal);
		if (mode === "initial") {
			deps.store.saveSweepPlan(testId, merged.sections, merged.leftOut);
		} else if (merged.sections.length > 0 || merged.leftOut.length > 0) {
			// An addition-free re-sweep writes no empty review: nothing for the
			// learner to accept or drop.
			deps.store.setPendingAdditions(testId, { sections: merged.sections, leftOut: merged.leftOut });
		}

		const finishedAt = nowIso();
		const fileStats: FileStats = { ...previousStats };
		for (const transcript of transcripts) {
			fileStats[transcript.rel] = { pages: transcript.pages, visionPages: transcript.visionPages };
		}
		for (const rel of removed) delete fileStats[rel];
		const coverage: SweepCoverage = {
			...mergeCoverage(
				previousCoverage,
				{ ...runCoverage, readFiles: changed.map((file) => file.rel) },
				mode === "resweep" ? finishedAt : undefined,
			),
			...coverageTotals(fileStats),
		};
		logTiming(testId, { event: "sweep", stage: "done", mode });
		deps.store.updateSweep(testId, { status: "done", finishedAt, coverage, fileHashes, fileStats });

		return {
			ok: true,
			mode,
			points: merged.sections.reduce((total, section) => total + section.points.length, 0),
			leftOut: merged.leftOut.length,
			coverage,
		};
	} catch (error) {
		if (isAbort(error, deps.signal)) return aborted();
		return fail(reasonOf(error));
	}
}