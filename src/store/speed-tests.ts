/**
 * Speed tests (owner, 2026-12-14): timed prompt-to-plan runs of the
 * test-prep flow with one saved prompt, so a change's effect on speed can be
 * measured. This store keeps only what no other record holds: the saved
 * prompt (with a version that moves on every edit, so runs are compared only
 * within one version) and one small record per run naming its session and
 * test, the prompt it ran and the app version. The timings themselves are
 * read from the session, its jobs and the test's timing log.
 *
 * data/speed-tests/prompt.json, data/speed-tests/runs/<run id>.json.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

export interface SpeedTestPrompt {
	text: string;
	version: number;
	updatedAt: string;
}

export interface SpeedTestRun {
	id: string;
	createdAt: string;
	chatId: string;
	testId: string;
	prompt: { text: string; version: number };
	/** The app version it ran on: commit and its subject, when known. */
	app?: { commit: string; subject?: string };
}

/** The prompt a fresh install starts with: the owner's Dec 7 photosynthesis run. */
export const DEFAULT_SPEED_TEST_PROMPT =
	"Go to schoology and get the stuff for the photosynthesis test, make sure to read the test outline first before getting the relevant stuff, do not get the ppt";

const RUN_ID = /^run_[a-z0-9]+_[a-f0-9]{8}$/;

const promptFile = () => path.join(PATHS.speedTests, "prompt.json");
const runsDir = () => path.join(PATHS.speedTests, "runs");
function runFile(id: string): string {
	if (!RUN_ID.test(id)) throw new Error(`Invalid speed test run id: ${id}`);
	return path.join(runsDir(), `${id}.json`);
}

function readJson<T>(file: string): T | null {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch {
		return null;
	}
}

function getPrompt(): SpeedTestPrompt {
	const stored = readJson<SpeedTestPrompt>(promptFile());
	if (stored && typeof stored.text === "string" && stored.text.trim() !== "" && Number.isInteger(stored.version)) {
		return stored;
	}
	return { text: DEFAULT_SPEED_TEST_PROMPT, version: 1, updatedAt: new Date(0).toISOString() };
}

/** Save the prompt; a changed text gets the next version. */
function setPrompt(text: string): SpeedTestPrompt {
	const trimmed = text.trim();
	if (trimmed === "") throw new Error("The speed test prompt can't be empty.");
	const current = getPrompt();
	if (trimmed === current.text) return current;
	const next: SpeedTestPrompt = { text: trimmed, version: current.version + 1, updatedAt: new Date().toISOString() };
	fs.mkdirSync(PATHS.speedTests, { recursive: true });
	writeFileAtomicSync(promptFile(), JSON.stringify(next, null, "\t"));
	return next;
}

function createRun(run: Omit<SpeedTestRun, "id" | "createdAt">): SpeedTestRun {
	const record: SpeedTestRun = {
		id: `run_${Date.now().toString(36)}_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`,
		createdAt: new Date().toISOString(),
		...run,
	};
	fs.mkdirSync(runsDir(), { recursive: true });
	writeFileAtomicSync(runFile(record.id), JSON.stringify(record, null, "\t"));
	return record;
}

function getRun(id: string): SpeedTestRun | null {
	if (!RUN_ID.test(id)) return null;
	return readJson<SpeedTestRun>(runFile(id));
}

/** Every run, newest first. */
function listRuns(): SpeedTestRun[] {
	if (!fs.existsSync(runsDir())) return [];
	return fs
		.readdirSync(runsDir())
		.filter((name) => name.endsWith(".json") && RUN_ID.test(name.slice(0, -5)))
		.map((name) => readJson<SpeedTestRun>(path.join(runsDir(), name)))
		.filter((run): run is SpeedTestRun => run !== null && typeof run.chatId === "string" && typeof run.testId === "string")
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function removeRun(id: string): boolean {
	if (!RUN_ID.test(id) || !fs.existsSync(runFile(id))) return false;
	fs.rmSync(runFile(id), { force: true });
	return true;
}

export const speedTestStore = { getPrompt, setPrompt, createRun, getRun, listRuns, removeRun };
