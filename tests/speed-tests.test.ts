/**
 * Speed tests: the prompt-to-plan timeline (pure) and the run lifecycle —
 * register a fresh test prep session, keep it out of the learner's lists,
 * refuse a non-fresh session, delete it with its test and files.
 *
 * Runs under an isolated LH_DATA_DIR and LH_TEST_MATERIALS_DIR, set before
 * any config-loading import.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-speed-tests-"));
const TMP_MATERIALS = fs.mkdtempSync(path.join(os.tmpdir(), "lh-speed-materials-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_TEST_MATERIALS_DIR = TMP_MATERIALS;

const { buildPlanTimeline } = await import("../src/core/plan-timeline.ts");
const { stores, registerSpeedTestRun, speedTestIds, speedTestRuns, deleteSpeedTestRun, saveSpeedTestPrompt, speedTestPrompt } =
	await import("../src/server/index.ts");
const { createChat } = await import("../src/server/index.ts");

type JobRecord = import("../src/core/contracts/jobs.ts").JobRecord;

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
	fs.rmSync(TMP_MATERIALS, { recursive: true, force: true });
});

const T0 = Date.parse("2026-12-14T10:00:00.000Z");
const iso = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
const job = (over: Partial<JobRecord> & Pick<JobRecord, "id" | "kind">): JobRecord => ({
	chatId: "chat_x",
	toolCallId: "tc",
	status: "done",
	activity: "finished",
	createdAt: iso(0),
	updatedAt: iso(1),
	...over,
});

describe("buildPlanTimeline", () => {
	const base = {
		test: { id: "test_a", title: "Photosynthesis" },
		chatId: "chat_x",
		messages: [{ role: "user", text: "Go to schoology", at: T0 }],
	};

	it("times a finished run: browser agent, readers while browsing, the three sweep stages, plan ready", () => {
		const timeline = buildPlanTimeline({
			...base,
			jobs: [
				job({
					id: "b1",
					kind: "browse",
					createdAt: iso(10),
					updatedAt: iso(70),
					result: { ok: true, steps: 12, saved: [{}, {}], timing: { browserSeconds: 40, modelSeconds: 20 }, log: [] },
				}),
				job({ id: "s1", kind: "sweep", input: { testId: "test_a" }, createdAt: iso(80), updatedAt: iso(140) }),
			],
			timing: [
				{ at: iso(50), event: "read", file: "outline.pdf", during: "browse", seconds: 8 },
				{ at: iso(80), event: "sweep", stage: "reading", mode: "initial" },
				{ at: iso(81), event: "read", file: "outline.pdf", during: "sweep", seconds: 0 },
				{ at: iso(85), event: "read", file: "notes.docx", during: "sweep", seconds: 4 },
				{ at: iso(85), event: "sweep", stage: "finding", mode: "initial" },
				{ at: iso(100), event: "sweep", stage: "building", mode: "initial" },
				{ at: iso(140), event: "sweep", stage: "done", mode: "initial" },
			],
			active: false,
		});
		assert.equal(timeline.status, "done");
		assert.equal(timeline.endedAt! - timeline.startedAt, 140_000, "prompt → plan");
		assert.deepEqual(timeline.sweep?.stages, { readingMs: 5000, findingMs: 15000, buildingMs: 40000 });
		assert.equal(timeline.sweep?.readAhead, 1);
		assert.equal(timeline.sweep?.readNow, 1);
		assert.deepEqual(timeline.readers.map((reader) => reader.file), ["outline.pdf"]);
		assert.deepEqual(
			timeline.rows.map((row) => row.text),
			[
				"You sent the prompt",
				"Browser agent started",
				"Readers (run while browsing) done: 1 file, longest 0:08",
				"Browser agent finished in 1:00 (in the browser 0:40, thinking 0:20), 12 steps, 2 files saved",
				"Plan building started",
				"Plan ready (plan building took 1:00)",
			],
		);
		assert.deepEqual(timeline.errors, []);
	});

	it("is running while work goes on, and failed when the session stopped without a plan", () => {
		const browse = job({ id: "b1", kind: "browse", status: "running", createdAt: iso(5), updatedAt: iso(6) });
		assert.equal(buildPlanTimeline({ ...base, jobs: [browse], timing: [], active: true }).status, "running");
		const failedBrowse = job({ id: "b1", kind: "browse", status: "error", error: "Chrome did not start", createdAt: iso(5), updatedAt: iso(30) });
		const stopped = buildPlanTimeline({ ...base, jobs: [failedBrowse], timing: [], active: false });
		assert.equal(stopped.status, "failed");
		assert.equal(stopped.endedAt, T0 + 30_000);
		assert.deepEqual(stopped.errors, ["Browser agent: Chrome did not start", "The session ended without building a plan."]);
	});

	it("times only the latest plan building and the browse runs since the one before", () => {
		const timeline = buildPlanTimeline({
			...base,
			messages: [...base.messages, { role: "user", text: "Again", at: T0 + 500_000 }],
			jobs: [
				job({ id: "b0", kind: "browse", createdAt: iso(10), updatedAt: iso(20), result: { ok: true } }),
				job({ id: "s0", kind: "sweep", input: { testId: "test_a" }, createdAt: iso(30), updatedAt: iso(40) }),
				job({ id: "b1", kind: "browse", createdAt: iso(510), updatedAt: iso(520), result: { ok: true } }),
				job({ id: "s1", kind: "sweep", input: { testId: "test_a" }, createdAt: iso(530), updatedAt: iso(560) }),
			],
			timing: [],
			active: false,
		});
		assert.deepEqual(timeline.browses.map((entry) => entry.id), ["b1"]);
		assert.equal(timeline.sweep?.id, "s1");
		assert.equal(timeline.startedAt, T0 + 500_000, "the prompt before this run's first job");
	});
});

describe("speed test runs", () => {
	const freshSession = () => {
		const test = stores.testStore.create("Speed test");
		const chat = createChat("Go to schoology", "testprep", test.id);
		return { test, chat };
	};

	it("registers a fresh session: files go to local app data, and it stays off the learner's lists", async () => {
		const { test, chat } = freshSession();
		const outcome = await registerSpeedTestRun(chat.id);
		assert.equal(outcome.ok, true);
		assert.equal(stores.testStore.get(test.id)?.folder, path.join(TMP_MATERIALS, test.id));
		const ids = speedTestIds();
		assert.ok(ids.chatIds.has(chat.id) && ids.testIds.has(test.id));
		const [view] = speedTestRuns();
		assert.equal(view?.run.prompt.version, 1);
		assert.equal(view?.timeline?.status, "failed", "nothing ran: the session has no work going");
	});

	it("refuses a session that is not a fresh test prep session", async () => {
		const teach = createChat("Hello");
		const refused = await registerSpeedTestRun(teach.id);
		assert.deepEqual(refused, { ok: false, status: 400, error: "A speed test runs in a new test prep session." });
		assert.equal((await registerSpeedTestRun("chat_missing")).ok, false);
	});

	it("deletes a run with its session, test and downloaded files", async () => {
		const { test, chat } = freshSession();
		const outcome = await registerSpeedTestRun(chat.id);
		assert.ok(outcome.ok);
		const folder = path.join(TMP_MATERIALS, test.id, "pulled");
		fs.mkdirSync(folder, { recursive: true });
		fs.writeFileSync(path.join(folder, "outline.pdf"), "x");
		assert.deepEqual(await deleteSpeedTestRun(outcome.run.id), { ok: true });
		assert.equal(stores.chatStore.getChat(chat.id), null);
		assert.equal(stores.testStore.get(test.id), null);
		assert.equal(fs.existsSync(path.join(TMP_MATERIALS, test.id)), false);
		assert.equal(speedTestIds().chatIds.has(chat.id), false);
	});

	it("versions the prompt: an edit bumps it, the same text does not", () => {
		const first = speedTestPrompt();
		const edited = saveSpeedTestPrompt(`${first.text} please`);
		assert.equal(edited.version, first.version + 1);
		assert.equal(saveSpeedTestPrompt(edited.text).version, edited.version);
		assert.throws(() => saveSpeedTestPrompt("   "));
	});
});
