/**
 * Stage 5 against the real stores and the real re-sweep starter: a grab in a
 * test chat whose test has a plan starts the re-sweep; a test that is busy
 * (pending additions) does not. Isolated LH_DATA_DIR set before any import.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-browse-live-"));
process.env.LH_DATA_DIR = path.join(TMP, "data");
process.env.LH_TEST_MATERIALS_DIR = path.join(TMP, "test-materials");
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const { stores } = await import("../src/server/stores.ts");
const sweepServer = await import("../src/server/sweep-engines.ts");
const { afterBrowseRun, browseSaveTarget, liveBrowseTargetDeps } = await import("../src/server/browse-targets.ts");
import type { BrowseResult } from "../src/core/contracts.ts";

const started: string[] = [];
sweepServer.resweepOverride.current = async (testId) => {
	started.push(testId);
	return undefined as never;
};
after(() => { sweepServer.resweepOverride.current = undefined; });

const saved: BrowseResult = { ok: true, goal: "g", report: "r", steps: 2, saved: [{ kind: "file", name: "a.pdf", path: "x", source: "https://c.example/a.pdf" }] };
const draft = [{ title: "Unit 4", points: [{ text: "Limiting reagent", source: "outline.md", items: [{ text: "Limiting reagent" }] }] }];

test("a grab in a planned test chat saves under the test's folder and starts the real re-sweep", async () => {
	const folder = path.join(TMP, "Chem");
	fs.mkdirSync(folder, { recursive: true });
	const record = stores.testStore.create("Chem unit 4", folder);
	stores.testStore.savePlan(record.id, draft, true);
	const chat = stores.chatStore.createChat("Grab chem", "testprep", record.id);
	const deps = liveBrowseTargetDeps();
	const target = await browseSaveTarget(chat.id, deps);
	assert.ok(target.dir.startsWith(path.join(folder, "pulled")), target.dir);
	afterBrowseRun(chat.id, saved, deps);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(started, [record.id]);
});

test("a test without a plan waits for the tutor; a cancelled folder pick sends its grab to the local test folder", async () => {
	started.length = 0;
	const record = stores.testStore.create("Bio unit 2");
	const chat = stores.chatStore.createChat("Grab bio", "testprep", record.id);
	// Never the real dialog in a test: the learner cancels.
	const deps = { ...liveBrowseTargetDeps(), pickFolder: async () => null };
	assert.deepEqual(await browseSaveTarget(chat.id, deps), { dir: path.join(TMP, "test-materials", record.id), sweep: { testId: record.id, folder: path.join(TMP, "test-materials", record.id) } });
	afterBrowseRun(chat.id, saved, deps);
	assert.deepEqual(started, []);
});
