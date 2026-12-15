/**
 * Speed tests (owner, 2026-12-14): a button that runs the saved prompt as a
 * real test-prep session and times prompt → plan. The session and its test
 * are created by the ordinary new-session flow (POST /api/chats), so a run
 * measures exactly what a learner's prompt does; registering it here sets the
 * test's materials folder to local app data (no folder picker, nothing in
 * class folders) and records the prompt version and app version. Runs stay
 * out of the Tests list, the sidebar and the graph (`speedTestIds`).
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS, testMaterialsLocation } from "../../config.ts";
import { buildPlanTimeline, type PlanTimeline, type TimelineMessage, type TimingEntry } from "../core/plan-timeline.ts";
import { speedTestStore, type SpeedTestPrompt, type SpeedTestRun } from "../store/speed-tests.ts";
import { deleteChatSession } from "./chats.ts";
import { jobCost, sessionCost } from "./pricing.ts";
import { stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";

export type { SpeedTestPrompt, SpeedTestRun };

export interface SpeedTestRunView {
	run: SpeedTestRun;
	/** Null when the run's session or test no longer exists. */
	timeline: PlanTimeline | null;
	/** The session's own model, e.g. "claude-code:opus". */
	tutorModel?: string;
	/** The tutor's own turns in dollars; null when they can't be priced
	 *  (a subscription model, or a model without prices). */
	tutorCost?: number | null;
}

function git(args: string[]): string | undefined {
	try {
		return execFileSync("git", args, { cwd: PATHS.root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim() || undefined;
	} catch {
		return undefined;
	}
}

/** The running build's commit (the update script writes it), else the checkout's. */
function appVersion(): SpeedTestRun["app"] {
	let commit: string | undefined;
	try {
		commit = fs.readFileSync(path.join(PATHS.root, ".next", "BUILT_COMMIT"), "utf8").trim() || undefined;
	} catch {
		commit = git(["rev-parse", "HEAD"]);
	}
	if (!commit) return undefined;
	const subject = git(["log", "-1", "--format=%s", commit]);
	return { commit, ...(subject ? { subject } : {}) };
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : ""))
			.join(" ");
	}
	return "";
}

function readTiming(testId: string): TimingEntry[] {
	try {
		return fs
			.readFileSync(path.join(PATHS.tests, testId, "timing.jsonl"), "utf8")
			.split("\n")
			.filter(Boolean)
			.flatMap((line) => {
				try {
					return [JSON.parse(line) as TimingEntry];
				} catch {
					return [];
				}
			});
	} catch {
		return [];
	}
}

function viewOf(run: SpeedTestRun): SpeedTestRunView {
	const chat = stores.chatStore.getChat(run.chatId);
	const test = stores.testStore.get(run.testId);
	if (!chat || !test) return { run, timeline: null };
	const jobs = stores.jobStore.listJobs(run.chatId);
	const messages: TimelineMessage[] = chat.messages.flatMap((message) => {
		const raw = message as { role?: string; content?: unknown; timestamp?: unknown };
		return typeof raw.role === "string" && typeof raw.timestamp === "number"
			? [{ role: raw.role, text: messageText(raw.content), at: raw.timestamp }]
			: [];
	});
	const timeline = buildPlanTimeline({
		test: { id: test.id, title: test.title },
		chatId: chat.id,
		messages,
		jobs,
		timing: readTiming(test.id),
		active: isTurnRunning(chat.id) || jobs.some((job) => job.status === "running"),
		costOf: jobCost,
	});
	const model = chat.settings?.model;
	const pricing = sessionCost(chat);
	const tutorCost = pricing.unpriced === 0 && !pricing.subscription ? pricing.cost : null;
	const level = chat.settings?.thinkingLevel;
	return { run, timeline, tutorCost, ...(model ? { tutorModel: `${model.provider}:${model.id}${level ? ` · thinking ${level}` : ""}` } : {}) };
}

export function speedTestPrompt(): SpeedTestPrompt {
	return speedTestStore.getPrompt();
}

export function saveSpeedTestPrompt(text: string): SpeedTestPrompt {
	return speedTestStore.setPrompt(text);
}

/** Every run with its timeline, newest first. */
export function speedTestRuns(): SpeedTestRunView[] {
	return speedTestStore.listRuns().map(viewOf);
}

export function speedTestRun(id: string): SpeedTestRunView | null {
	const run = speedTestStore.getRun(id);
	return run ? viewOf(run) : null;
}

/** The sessions and tests that belong to speed tests: kept out of the
 *  learner's own lists. */
export function speedTestIds(): { chatIds: Set<string>; testIds: Set<string> } {
	const runs = speedTestStore.listRuns();
	return { chatIds: new Set(runs.map((run) => run.chatId)), testIds: new Set(runs.map((run) => run.testId)) };
}

export type RegisterOutcome = { ok: true; run: SpeedTestRun } | { ok: false; status: 400 | 404 | 409; error: string };

/**
 * Register a just-created test-prep session as a speed-test run, before its
 * prompt is sent. Refused while another run is still going (two runs would
 * share the browser and spoil each other's times): the session and test
 * just made for it are removed again, so nothing stray lands in the
 * learner's lists. Refused for a session that is not a fresh test-prep
 * session.
 */
export async function registerSpeedTestRun(chatId: string): Promise<RegisterOutcome> {
	const chat = stores.chatStore.getChat(chatId);
	if (!chat) return { ok: false, status: 404, error: "No such session." };
	const test = chat.testId ? stores.testStore.get(chat.testId) : null;
	if (chat.kind !== "testprep" || !test) return { ok: false, status: 400, error: "A speed test runs in a new test prep session." };
	if (chat.messages.length > 0 || test.sections.length > 0 || test.sweep) {
		return { ok: false, status: 400, error: "A speed test needs a fresh session and test." };
	}
	if (speedTestRuns().some((view) => view.timeline?.status === "running" && view.run.chatId !== chatId)) {
		await deleteChatSession(chatId, "preserve-graph");
		stores.testStore.remove(test.id);
		return { ok: false, status: 409, error: "A speed test is already running. Wait for it to finish." };
	}
	stores.testStore.setFolder(test.id, testMaterialsLocation(test.id));
	const prompt = speedTestStore.getPrompt();
	const app = appVersion();
	const run = speedTestStore.createRun({
		chatId,
		testId: test.id,
		prompt: { text: prompt.text, version: prompt.version },
		...(app ? { app } : {}),
	});
	return { ok: true, run };
}

export type DeleteRunOutcome = { ok: true } | { ok: false; status: 404 | 409 | 503; error: string };

/** Delete a run with its session, test and downloaded files. */
export async function deleteSpeedTestRun(id: string): Promise<DeleteRunOutcome> {
	const run = speedTestStore.getRun(id);
	if (!run) return { ok: false, status: 404, error: "No such speed test." };
	if (stores.chatStore.getChat(run.chatId)) {
		const deleted = await deleteChatSession(run.chatId, "preserve-graph");
		if (!deleted.ok && deleted.status !== 404) return { ok: false, status: deleted.status === 409 ? 409 : 503, error: deleted.error };
	}
	stores.testStore.remove(run.testId);
	try {
		fs.rmSync(testMaterialsLocation(run.testId), { recursive: true, force: true });
	} catch (error) {
		console.error(`[speed test ${id}] could not remove its downloaded files:`, error);
	}
	speedTestStore.removeRun(id);
	return { ok: true };
}
