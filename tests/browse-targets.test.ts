import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";

// An absolute folder on every OS ("X:/…" is relative on Linux).
const LOCAL = resolve("/", "local");
process.env.LH_CHAT_FILES_DIR = join(LOCAL, "chat-files");
process.env.LH_TEST_MATERIALS_DIR = join(LOCAL, "test-materials");
process.env.LH_AP_PULLED_DIR = join(LOCAL, "ap-pulled");
const { afterBrowseRun, browseRunEnded, browseSaveTarget, browseSavingInto, dayStamp, PICK_FOLDER_ACTIVITY } = await import("../src/server/browse-targets.ts");
import type { BrowseTargetDeps } from "../src/server/browse-targets.ts";
import type { BrowseResult } from "../src/core/contracts.ts";
import type { TestRecord } from "../src/core/test-prep.ts";

const NOW = new Date(2026, 10, 29, 9, 30);

function deps(
	chats: Record<string, { testId?: string; apCourseId?: string }>,
	tests: Record<string, Partial<TestRecord>>,
	picked: string | null = null,
) {
	const calls: string[] = [];
	const d: BrowseTargetDeps = {
		chatStore: { getChat: (id) => (chats[id] ? ({ id, messages: [], ...chats[id] } as never) : null) },
		tests: {
			get: (id) => (tests[id] ? ({ id, sections: [], ...tests[id] } as TestRecord) : null),
			setFolder: (id, folder) => { calls.push(`setFolder ${id} ${folder}`); tests[id] = { ...tests[id], folder }; return { id, sections: [], ...tests[id] } as TestRecord; },
		},
		courses: { get: (id) => (id === "ap1" ? ({ id, sections: [{ id: "u2", title: "Unit 2", points: [] }] } as never) : null) },
		resweep: (id) => { calls.push(`resweep ${id}`); return "started"; },
		pickFolder: async () => { calls.push("pickFolder"); return picked; },
		now: () => NOW,
	};
	return { d, calls };
}

const saved: BrowseResult = { ok: true, goal: "g", report: "r", steps: 3, saved: [{ kind: "file", name: "a.pdf", path: "X:/a.pdf", source: "https://c.example/a.pdf" }] };
const plan = { sections: [{ id: "s1", title: "Unit 4", points: [] }] } as unknown as Partial<TestRecord>;

test("where a run saves: test folder/pulled/<day>, a local folder for tests without one, else the chat's own folder; a test's saves name the folder its sweep reads", async () => {
	assert.equal(dayStamp(NOW), "2026-11-29");
	const { d } = deps(
		{ c1: { testId: "t1" }, c2: { testId: "t2" }, c3: {} },
		{ t1: { folder: join("D:", "School", "Chem") }, t2: {} },
	);
	assert.deepEqual(await browseSaveTarget("c1", d), { dir: join("D:", "School", "Chem", "pulled", "2026-11-29"), sweep: { testId: "t1", folder: join("D:", "School", "Chem") } });
	assert.deepEqual(await browseSaveTarget("c2", d), { dir: join(LOCAL, "test-materials", "t2"), sweep: { testId: "t2", folder: join(LOCAL, "test-materials", "t2") } });
	assert.deepEqual(await browseSaveTarget("c3", d), { dir: join(LOCAL, "chat-files", "c3") });
	assert.deepEqual(await browseSaveTarget("unknown-chat", d), { dir: join(LOCAL, "chat-files", "unknown-chat") });
});

test("after a run: a test with a plan re-sweeps by itself; one without a plan waits for the tutor", () => {
	const { d, calls } = deps({ c1: { testId: "t1" }, c2: { testId: "t2" }, c3: {} }, { t1: { folder: "D:/Chem", ...plan }, t2: { folder: "D:/Bio" } });
	afterBrowseRun("c1", saved, d);
	afterBrowseRun("c2", saved, d);
	afterBrowseRun("c3", saved, d);
	assert.deepEqual(calls, ["resweep t1"]);
});

test("after a run: nothing saved, a failed run, or a plan without a folder (gets the local one first)", () => {
	const { d, calls } = deps({ c1: { testId: "t1" } }, { t1: { ...plan } });
	afterBrowseRun("c1", { ...saved, saved: [] }, d);
	afterBrowseRun("c1", { ...saved, ok: false }, d);
	assert.deepEqual(calls, []);
	afterBrowseRun("c1", saved, d);
	assert.deepEqual(calls, [`setFolder t1 ${join(LOCAL, "test-materials", "t1")}`, "resweep t1"]);
});

test("AP chats save per course and unit; an unknown or missing unit files under general", async () => {
	const { d } = deps({ a1: { apCourseId: "ap1" } }, {});
	assert.deepEqual(await browseSaveTarget("a1", d, "u2"), { dir: join(LOCAL, "ap-pulled", "ap1", "u2") });
	assert.deepEqual(await browseSaveTarget("a1", d, "u9"), { dir: join(LOCAL, "ap-pulled", "ap1", "general") });
	assert.deepEqual(await browseSaveTarget("a1", d), { dir: join(LOCAL, "ap-pulled", "ap1", "general") });
});

test("a test with no folder asks for one first; the picked folder is stored and the run saves into it", async () => {
	const picked = join("D:", "School", "Philosophy");
	const { d, calls } = deps({ c1: { testId: "t1" } }, { t1: {} }, picked);
	const activity: string[] = [];
	const target = await browseSaveTarget("c1", d, undefined, (line) => activity.push(line));
	assert.deepEqual(target, { dir: join(picked, "pulled", "2026-11-29"), sweep: { testId: "t1", folder: picked } });
	assert.deepEqual(calls, ["pickFolder", `setFolder t1 ${picked}`]);
	assert.deepEqual(activity, [PICK_FOLDER_ACTIVITY]);
});

test("a test that has a folder is never asked", async () => {
	const { d, calls } = deps({ c1: { testId: "t1" } }, { t1: { folder: join("D:", "Chem") } }, join("D:", "Other"));
	await browseSaveTarget("c1", d);
	assert.deepEqual(calls, []);
});

test("a test is marked as being saved into until every run for it ends", async () => {
	const { d } = deps({ c1: { testId: "tm" }, c2: {} }, { tm: { folder: join("D:", "Chem") } });
	const first = await browseSaveTarget("c1", d);
	const second = await browseSaveTarget("c1", d);
	const other = await browseSaveTarget("c2", d);
	assert.equal(browseSavingInto("tm"), true);
	browseRunEnded(other);
	browseRunEnded(first);
	assert.equal(browseSavingInto("tm"), true, "the queued second run still saves here");
	browseRunEnded(second);
	assert.equal(browseSavingInto("tm"), false);
});
