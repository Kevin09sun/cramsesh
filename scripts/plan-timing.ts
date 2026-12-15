/**
 * How long a test took from your prompt to a finished plan, step by step
 * (the same timeline the speed test page shows). Read-only: it reads the
 * app's data folder.
 *
 *   npm run timing                    the most recent test that has a plan run
 *   npm run timing -- photosynthesis  a test whose title (or id) contains this
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../config.ts";
import { buildPlanTimeline, formatSpan, type TimingEntry } from "../src/core/plan-timeline.ts";
import type { JobRecord } from "../src/core/contracts/jobs.ts";

const readJson = <T>(file: string): T | null => {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch {
		return null;
	}
};
const jsonFiles = (dir: string): string[] =>
	fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => path.join(dir, name)) : [];

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : ""))
			.join(" ");
	}
	return "";
}

const jobs = jsonFiles(path.join(PATHS.data, "jobs"))
	.map((file) => readJson<JobRecord>(file))
	.filter((job): job is JobRecord => job !== null);
const sweepTestId = (job: JobRecord) => (job.input as { testId?: string } | undefined)?.testId;
const sweeps = jobs.filter((job) => job.kind === "sweep" && sweepTestId(job));
const lastSweep = (testId: string) =>
	Math.max(...sweeps.filter((job) => sweepTestId(job) === testId).map((job) => new Date(job.createdAt).getTime()));

const query = process.argv.slice(2).join(" ").trim().toLowerCase();
const test = jsonFiles(PATHS.tests)
	.map((file) => readJson<{ id: string; title: string }>(file))
	.filter((candidate): candidate is { id: string; title: string } => candidate !== null && sweeps.some((job) => sweepTestId(job) === candidate.id))
	.filter((candidate) => !query || candidate.title.toLowerCase().includes(query) || candidate.id.includes(query))
	.sort((a, b) => lastSweep(b.id) - lastSweep(a.id))[0];
if (!test) {
	console.log(query ? `No test with a plan run matches "${query}".` : "No test has a plan run yet.");
	process.exit(1);
}

const chatId = sweeps
	.filter((job) => sweepTestId(job) === test.id)
	.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]!.chatId;
const chat = readJson<{ messages?: Array<{ role: string; content: unknown; timestamp?: number }> }>(path.join(PATHS.chats, `${chatId}.json`));
const timingFile = path.join(PATHS.tests, test.id, "timing.jsonl");
const timing: TimingEntry[] = fs.existsSync(timingFile)
	? fs
			.readFileSync(timingFile, "utf8")
			.split("\n")
			.filter(Boolean)
			.flatMap((line) => {
				try {
					return [JSON.parse(line) as TimingEntry];
				} catch {
					return [];
				}
			})
	: [];

const timeline = buildPlanTimeline({
	test,
	chatId,
	messages: (chat?.messages ?? []).flatMap((message) =>
		typeof message.timestamp === "number" ? [{ role: message.role, text: messageText(message.content), at: message.timestamp }] : [],
	),
	jobs: jobs.filter((job) => job.chatId === chatId),
	timing,
	active: jobs.some((job) => job.chatId === chatId && job.status === "running"),
});

console.log(`\n${test.title}`);
if (timeline.prompt) console.log(`Prompt: "${timeline.prompt.text.replace(/\s+/g, " ").slice(0, 100)}"`);
console.log(
	`Started ${new Date(timeline.startedAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}\n`,
);
for (const row of timeline.rows) {
	console.log(`${formatSpan(row.at - timeline.startedAt).padStart(8)}  ${row.text}`);
	for (const detail of row.details) console.log(`${"".padStart(10)}${detail}`);
}
console.log(
	timeline.endedAt !== undefined
		? `\nPrompt → plan: ${formatSpan(timeline.endedAt - timeline.startedAt)}${timeline.status === "failed" ? " (stopped without a plan)" : ""}\n`
		: "\nStill running.\n",
);
