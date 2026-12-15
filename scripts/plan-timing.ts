/**
 * How long a test took from your prompt to a finished plan, step by step:
 * the browsing agent, the readers that read each saved file while it works,
 * and the sweep's stages (reading files, finding testable items, building
 * the plan). Read-only: it reads the app's data folder.
 *
 *   npm run timing                  the most recent test that has a plan run
 *   npm run timing -- photosynthesis  a test whose title (or id) contains this
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../config.ts";

interface Job {
	id: string;
	kind: string;
	chatId: string;
	status: string;
	createdAt: string;
	updatedAt: string;
	input?: { testId?: string };
	error?: string;
	result?: {
		ok?: boolean;
		error?: string;
		steps?: number;
		saved?: unknown[];
		timing?: { seconds: number; browserSeconds: number; modelSeconds: number };
	};
}

interface Timing {
	at: string;
	event: "read" | "sweep";
	file?: string;
	during?: "browse" | "sweep";
	seconds?: number;
	stage?: "reading" | "finding" | "building" | "done" | "failed";
}

interface Test {
	id: string;
	title: string;
	updatedAt: string;
}

interface ChatMessage {
	role: string;
	content: unknown;
	timestamp?: number;
}

const readJson = <T>(file: string): T | null => {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch {
		return null;
	}
};

const jsonFiles = (dir: string): string[] =>
	fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => path.join(dir, name)) : [];

const ms = (iso: string): number => new Date(iso).getTime();

/** m:ss, or h:mm:ss past an hour. */
function span(milliseconds: number): string {
	const total = Math.max(0, Math.round(milliseconds / 1000));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = String(total % 60).padStart(2, "0");
	return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

const clock = (at: number): string =>
	new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : ""))
			.join(" ");
	}
	return "";
}

const oneLine = (text: string, max = 80): string => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

// ─── load ───────────────────────────────────────────────────────────────────

const jobs = jsonFiles(path.join(PATHS.data, "jobs"))
	.map((file) => readJson<Job>(file))
	.filter((job): job is Job => job !== null);
const sweepJobs = jobs.filter((job) => job.kind === "sweep" && job.input?.testId);
const tests = jsonFiles(PATHS.tests)
	.map((file) => readJson<Test>(file))
	.filter((test): test is Test => test !== null && sweepJobs.some((job) => job.input?.testId === test.id));

const query = process.argv.slice(2).join(" ").trim().toLowerCase();
const test = tests
	.filter((candidate) => !query || candidate.title.toLowerCase().includes(query) || candidate.id.includes(query))
	.sort((a, b) => {
		const last = (id: string) =>
			Math.max(...sweepJobs.filter((job) => job.input?.testId === id).map((job) => ms(job.createdAt)));
		return last(b.id) - last(a.id);
	})[0];

if (!test) {
	console.log(query ? `No test with a plan run matches "${query}".` : "No test has a plan run yet.");
	process.exit(1);
}

const sweep = sweepJobs
	.filter((job) => job.input?.testId === test.id)
	.sort((a, b) => ms(b.createdAt) - ms(a.createdAt))[0]!;
const chat = readJson<{ messages?: ChatMessage[] }>(path.join(PATHS.chats, `${sweep.chatId}.json`));
const userMessages = (chat?.messages ?? [])
	.filter((message) => message.role === "user" && typeof message.timestamp === "number")
	.map((message) => ({ at: message.timestamp!, text: messageText(message.content) }));

// This run's jobs: in the sweep's chat, after the chat's previous sweep ended.
const previousSweepEnd = Math.max(
	0,
	...jobs
		.filter((job) => job.kind === "sweep" && job.chatId === sweep.chatId && ms(job.createdAt) < ms(sweep.createdAt))
		.map((job) => ms(job.updatedAt)),
);
const browses = jobs
	.filter(
		(job) =>
			job.kind === "browse" &&
			job.chatId === sweep.chatId &&
			ms(job.createdAt) > previousSweepEnd &&
			ms(job.createdAt) < ms(sweep.createdAt),
	)
	.sort((a, b) => ms(a.createdAt) - ms(b.createdAt));
const firstJobAt = ms((browses[0] ?? sweep).createdAt);
const prompt = [...userMessages].reverse().find((message) => message.at <= firstJobAt);
const start = prompt?.at ?? firstJobAt;
const sweepEnd = ms(sweep.updatedAt);

const timingFile = path.join(PATHS.tests, test.id, "timing.jsonl");
const timings: Timing[] = fs.existsSync(timingFile)
	? fs
			.readFileSync(timingFile, "utf8")
			.split("\n")
			.filter(Boolean)
			.flatMap((line) => {
				try {
					return [JSON.parse(line) as Timing];
				} catch {
					return [];
				}
			})
			.filter((entry) => ms(entry.at) >= start && ms(entry.at) <= sweepEnd + 5000)
			.sort((a, b) => ms(a.at) - ms(b.at))
	: [];

// ─── report ─────────────────────────────────────────────────────────────────

// Rows print in time order; each row's detail lines follow it.
const rows: Array<{ at: number; lines: string[] }> = [];
const row = (at: number, text: string) => rows.push({ at, lines: [`${span(at - start).padStart(8)}  ${text}`] });
const detail = (text: string) => rows.at(-1)!.lines.push(`${"".padStart(10)}${text}`);

console.log(`\n${test.title}`);
if (prompt) console.log(`Prompt: "${oneLine(prompt.text)}"`);
console.log(`Started ${clock(start)}\n`);

if (prompt) row(prompt.at, "You sent the prompt");
for (const message of userMessages.filter((m) => m.at > start && m.at < sweepEnd)) {
	row(message.at, `You replied: "${oneLine(message.text, 60)}"`);
}

browses.forEach((browse, index) => {
	const label = browses.length > 1 ? `Browser agent (try ${index + 1})` : "Browser agent";
	const took = ms(browse.updatedAt) - ms(browse.createdAt);
	if (browse.status !== "done" || browse.result?.ok === false) {
		row(ms(browse.createdAt), `${label} started — stopped after ${span(took)}: ${oneLine(browse.result?.error ?? browse.error ?? browse.status, 70)}`);
		return;
	}
	const t = browse.result?.timing;
	const saved = browse.result?.saved?.length ?? 0;
	row(ms(browse.createdAt), `${label} started`);
	row(
		ms(browse.updatedAt),
		`${label} finished — took ${span(took)}` +
			(t ? ` (in the browser ${span(t.browserSeconds * 1000)}, thinking ${span(t.modelSeconds * 1000)})` : "") +
			`, ${browse.result?.steps ?? 0} steps, ${saved} ${saved === 1 ? "file" : "files"} saved`,
	);
});

const browseReads = timings.filter((entry) => entry.event === "read" && entry.during === "browse");
if (browseReads.length > 0) {
	const longest = browseReads.reduce((max, entry) => Math.max(max, entry.seconds ?? 0), 0);
	const lastDone = Math.max(...browseReads.map((entry) => ms(entry.at)));
	row(lastDone, `Readers (run while browsing) done — ${browseReads.length} files, longest ${span(longest * 1000)}`);
	for (const entry of browseReads) detail(`${span((entry.seconds ?? 0) * 1000).padStart(6)}  ${entry.file}`);
}

row(ms(sweep.createdAt), "Plan building started");
const stage = (name: Timing["stage"]) => timings.find((entry) => entry.event === "sweep" && entry.stage === name);
const reading = stage("reading");
const finding = stage("finding");
const building = stage("building");
const ended = stage("done") ?? stage("failed");
if (reading && finding && building && ended) {
	const sweepReads = timings.filter((entry) => entry.event === "read" && entry.during === "sweep");
	const stillToRead = sweepReads.filter((entry) => (entry.seconds ?? 0) >= 1);
	detail(
		`Reading files        ${span(ms(finding.at) - ms(reading.at))}` +
			(sweepReads.length > 0
				? `  (${sweepReads.length - stillToRead.length} already read while browsing, ${stillToRead.length} read now)`
				: ""),
	);
	detail(`Finding test items   ${span(ms(building.at) - ms(finding.at))}`);
	detail(`Building the plan    ${span(ms(ended.at) - ms(building.at))}`);
} else {
	detail("(no stage times for this run — runs from before the timing log show the total only)");
}
row(
	sweepEnd,
	sweep.status === "done" && sweep.result?.ok !== false
		? `Plan ready — plan building took ${span(sweepEnd - ms(sweep.createdAt))}`
		: `Plan building stopped: ${oneLine(sweep.result?.error ?? sweep.error ?? sweep.status, 70)}`,
);

console.log(rows.sort((a, b) => a.at - b.at).flatMap((entry) => entry.lines).join("\n"));
console.log(`\nPrompt → plan: ${span(sweepEnd - start)}\n`);
