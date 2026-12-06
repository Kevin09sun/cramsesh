/**
 * The sweep API seam (test material sweep, 2026-11-20): POST re-sweep,
 * POST additions, POST left-out, and the sweep GET view.
 *
 * The HTTP contract these routes pin:
 *   - POST /api/tests/[id]/sweep: 404 unknown, 400 no folder, 409 while a
 *     sweep runs or additions await review, 202 { started: true } otherwise
 *     (the sweep itself is fire-and-forget through the resweepOverride seam)
 *   - POST additions: { accepted: string[] } → resolveAdditions → 200 record;
 *     a review already resolved is a 409
 *   - POST left-out: { itemId } → promoteLeftOut → 200 record; an unknown
 *     item is a 404
 *   - GET sweep: { sweep, pendingAdditions }
 *
 * Runs under an isolated LH_DATA_DIR, set before any config-loading import
 * (the test-prep-store discipline every route test shares).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";

// ── the seam, BEFORE any config-loading import ──────────────────────────────
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-sweep-api-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_TEST_MATERIALS_DIR = path.join(TMP_DATA, "test-materials");
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;

const { testStore } = await import("../src/store/tests.ts");
const { emptyCoverage } = await import("../src/core/test-prep.ts");
const sweepServer = await import("../src/server/sweep-engines.ts");
const { resolvePolicy } = await import("../src/agent/tools/file-access.ts");
const { resolveSourcePath } = await import("../src/agent/tools/fs-shared.ts");
const { testMaterialsLocation } = await import("../config.ts");
const browseTargets = await import("../src/server/browse-targets.ts");

type SweepRoute = typeof import("../app/api/tests/[id]/sweep/route.ts");
type AdditionsRoute = typeof import("../app/api/tests/[id]/additions/route.ts");
type LeftOutRoute = typeof import("../app/api/tests/[id]/left-out/route.ts");
let sweepRoute: SweepRoute;
let additionsRoute: AdditionsRoute;
let leftOutRoute: LeftOutRoute;
before(async () => {
	sweepRoute = await import("../app/api/tests/[id]/sweep/route.ts");
	additionsRoute = await import("../app/api/tests/[id]/additions/route.ts");
	leftOutRoute = await import("../app/api/tests/[id]/left-out/route.ts");
});
after(() => {
	sweepServer.resweepOverride.current = undefined;
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
	delete process.env.LH_DATA_DIR;
});

type PlanDraftSection = import("../src/core/test-prep.ts").PlanDraftSection;

const BASE = "http://localhost";
const FOLDER = path.join(TMP_DATA, "materials");
fs.mkdirSync(FOLDER, { recursive: true });
/** The spelling the route stores: resolveSweepFolder canonicalizes the path. */
const RESOLVED_FOLDER = resolveSourcePath(FOLDER, resolvePolicy());

function draft(): PlanDraftSection[] {
	return [
		{
			title: "Section A",
			points: [
				{ text: "Point one", source: "outline.md", items: [{ text: "Fact one" }] },
				{ text: "Point two", source: "outline.md", items: [{ text: "Fact two" }] },
			],
		},
	];
}

/** The resweepOverride seam: record each launch and answer success. */
interface ResweepCall {
	testId: string;
	mode: string;
	deps: unknown;
}
let resweepCalls: ResweepCall[] = [];
function stubResweep(): void {
	resweepCalls = [];
	sweepServer.resweepOverride.current = (testId, mode, deps) => {
		resweepCalls.push({ testId, mode, deps });
		return Promise.resolve({ ok: true, mode, points: 0, leftOut: 0, coverage: emptyCoverage() });
	};
}

function postSweep(id: string, origin = BASE): Promise<Response> {
	return sweepRoute.POST(
		new Request(`${BASE}/api/tests/${id}/sweep`, { method: "POST", headers: { origin } }),
		{ params: Promise.resolve({ id }) },
	);
}

function postSweepWithBody(id: string, body: unknown, origin = BASE): Promise<Response> {
	return postSweepRaw(id, JSON.stringify(body), origin);
}

function postSweepRaw(id: string, body: string, origin = BASE): Promise<Response> {
	return sweepRoute.POST(
		new Request(`${BASE}/api/tests/${id}/sweep`, {
			method: "POST",
			headers: { origin, "content-type": "application/json" },
			body,
		}),
		{ params: Promise.resolve({ id }) },
	);
}

function getSweep(id: string): Promise<Response> {
	return sweepRoute.GET(new Request(`${BASE}/api/tests/${id}/sweep`), { params: Promise.resolve({ id }) });
}

function postAdditions(id: string, body: unknown, origin = BASE): Promise<Response> {
	return additionsRoute.POST(
		new Request(`${BASE}/api/tests/${id}/additions`, {
			method: "POST",
			headers: { origin, "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
		{ params: Promise.resolve({ id }) },
	);
}

function postLeftOut(id: string, body: unknown, origin = BASE): Promise<Response> {
	return leftOutRoute.POST(
		new Request(`${BASE}/api/tests/${id}/left-out`, {
			method: "POST",
			headers: { origin, "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
		{ params: Promise.resolve({ id }) },
	);
}

describe("POST /api/tests/[id]/sweep", () => {
	it("is a 404 for an unknown test", async () => {
		stubResweep();
		const res = await postSweep("test_never_existed");
		assert.equal(res.status, 404);
		assert.equal(resweepCalls.length, 0);
	});

	it("is a 400 with 'no folder stored for this test' when the test has no folder", async () => {
		stubResweep();
		const test = testStore.create("No folder");
		const res = await postSweep(test.id);
		assert.equal(res.status, 400);
		const body = (await res.json()) as { error: string };
		assert.equal(body.error, "no folder stored for this test");
		assert.equal(resweepCalls.length, 0);
	});

	it("is a 409 while a sweep is running", async () => {
		stubResweep();
		const test = testStore.create("Running", FOLDER);
		// A run started by THIS process is genuinely live: fresh startedAt.
		testStore.updateSweep(test.id, { status: "running", startedAt: new Date().toISOString() });

		const res = await postSweep(test.id);
		assert.equal(res.status, 409);
		assert.equal(resweepCalls.length, 0);
	});

	it("closes a sweep left running by a dead process, then starts a new one (I2)", async () => {
		stubResweep();
		const test = testStore.create("Interrupted", FOLDER);
		testStore.updateSweep(test.id, { status: "running", startedAt: "2020-01-01T00:00:00.000Z" });

		const res = await postSweep(test.id);
		assert.equal(res.status, 202, "a stale running record no longer blocks a re-sweep");
		assert.equal(resweepCalls.length, 1);
		const sweep = res.status === 202 ? testStore.get(test.id)!.sweep! : null;
		// The route closed the stale record before launching; the stub sweep
		// leaves that terminal state in place.
		assert.equal(sweep?.status, "error");
		assert.match(sweep?.error ?? "", /Interrupted — run Re-sweep again/);
	});

	it("is a 409 while additions await the learner's review", async () => {
		stubResweep();
		const test = testStore.create("Pending review", FOLDER);
		testStore.setPendingAdditions(test.id, { sections: [], leftOut: [] });

		const res = await postSweep(test.id);
		assert.equal(res.status, 409);
		assert.equal(resweepCalls.length, 0);
	});

	it("starts a re-sweep fire-and-forget and answers 202 { started: true }", async () => {
		stubResweep();
		const test = testStore.create("Sweep me", FOLDER);

		const res = await postSweep(test.id);
		assert.equal(res.status, 202);
		assert.deepEqual(await res.json(), { started: true });
		assert.equal(resweepCalls.length, 1);
		assert.equal(resweepCalls[0]!.testId, test.id);
		assert.equal(resweepCalls[0]!.mode, "resweep");
		const deps = resweepCalls[0]!.deps as { store: unknown; engines: unknown };
		assert.equal(deps.store, testStore, "the route injects the real test store");
		assert.ok(deps.engines, "the route injects the settings-resolved engines");
	});

	it("refuses a cross-origin launch", async () => {
		stubResweep();
		const test = testStore.create("Cross origin sweep", FOLDER);

		const res = await postSweep(test.id, "https://evil.example");
		assert.equal(res.status, 403);
		assert.equal(resweepCalls.length, 0, "a refused request never launches a sweep");
	});

	it("stores the chosen folder and starts a re-sweep", async () => {
		stubResweep();
		const test = testStore.create("No folder picks one");

		const res = await postSweepWithBody(test.id, { folder: FOLDER });
		assert.equal(res.status, 202);
		assert.deepEqual(await res.json(), { started: true });
		assert.equal(testStore.get(test.id)!.folder, RESOLVED_FOLDER);
		assert.equal(resweepCalls.length, 1);
		assert.equal(resweepCalls[0]!.testId, test.id);
	});

	/** Write files (relative path → text) under a fresh folder. */
	function folderWith(name: string, files: Record<string, string>): string {
		const dir = path.join(TMP_DATA, name);
		for (const [rel, text] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
			fs.writeFileSync(path.join(dir, rel), text);
		}
		fs.mkdirSync(dir, { recursive: true });
		return dir;
	}
	const read = (file: string): string => fs.readFileSync(file, "utf8");

	it("changes the folder: everything the app saved moves over, nothing is overwritten", async () => {
		stubResweep();
		const test = testStore.create("App folder");
		const appFolder = testMaterialsLocation(test.id);
		folderWith(path.relative(TMP_DATA, appFolder), {
			"notes.pdf": "app notes",
			"same.pdf": "identical",
			"pulled/2026-12-01/deck.pptx": "deck",
		});
		testStore.setFolder(test.id, appFolder);
		const mine = folderWith("mine-1", { "notes.pdf": "my notes", "same.pdf": "identical" });

		const res = await postSweepWithBody(test.id, { folder: mine });
		assert.equal(res.status, 202);
		assert.equal(read(path.join(mine, "notes.pdf")), "my notes", "never overwritten");
		assert.equal(read(path.join(mine, "notes (2).pdf")), "app notes", "a clash arrives renamed");
		assert.equal(read(path.join(mine, "same.pdf")), "identical");
		assert.equal(fs.existsSync(path.join(mine, "same (2).pdf")), false, "an identical file is not duplicated");
		assert.equal(read(path.join(mine, "pulled", "2026-12-01", "deck.pptx")), "deck", "subfolders are kept");
		assert.equal(fs.existsSync(appFolder), false, "the emptied app folder is removed");
		assert.equal(testStore.get(test.id)!.folder, resolveSourcePath(mine, resolvePolicy()));
		assert.equal(resweepCalls.length, 1);
	});

	it("changes a folder the learner picked: only the browsing agent's pulled/ moves", async () => {
		stubResweep();
		const own = folderWith("own-1", { "my essay.docx": "mine", "pulled/2026-12-02/handout.pdf": "pulled" });
		const test = testStore.create("Own folder", own);
		const next = folderWith("next-1", {});

		const res = await postSweepWithBody(test.id, { folder: next });
		assert.equal(res.status, 202);
		assert.equal(read(path.join(own, "my essay.docx")), "mine", "the learner's own file stays");
		assert.equal(fs.existsSync(path.join(next, "my essay.docx")), false);
		assert.equal(read(path.join(next, "pulled", "2026-12-02", "handout.pdf")), "pulled");
		assert.equal(fs.existsSync(path.join(own, "pulled")), false);
	});

	it("choosing a folder for a test with none also brings the app folder's saves (a cancelled pick)", async () => {
		stubResweep();
		const test = testStore.create("Cancelled pick");
		folderWith(path.relative(TMP_DATA, testMaterialsLocation(test.id)), { "a.pdf": "a" });
		const chosen = folderWith("chosen-1", {});

		const res = await postSweepWithBody(test.id, { folder: chosen });
		assert.equal(res.status, 202);
		assert.equal(read(path.join(chosen, "a.pdf")), "a");
	});

	it("choosing the folder it already has moves nothing and just re-sweeps", async () => {
		stubResweep();
		const own = folderWith("own-same", { "pulled/d/x.pdf": "x" });
		const test = testStore.create("Same folder", own);

		const res = await postSweepWithBody(test.id, { folder: own });
		assert.equal(res.status, 202);
		assert.equal(read(path.join(own, "pulled", "d", "x.pdf")), "x");
		assert.equal(resweepCalls.length, 1);
	});

	it("refuses a folder inside the one being moved", async () => {
		stubResweep();
		const own = folderWith("own-nest", { "pulled/d/x.pdf": "x" });
		const test = testStore.create("Nested", own);

		const res = await postSweepWithBody(test.id, { folder: path.join(own, "pulled", "d") });
		assert.equal(res.status, 400);
		assert.equal(testStore.get(test.id)!.folder, own);
		assert.equal(resweepCalls.length, 0);
	});

	it("is a 409 while the browsing agent saves into the test", async () => {
		stubResweep();
		const own = folderWith("own-busy", {});
		const test = testStore.create("Busy", own);
		const record = testStore.get(test.id)!;
		const save = await browseTargets.browseSaveTarget("chat-busy", {
			chatStore: { getChat: () => ({ id: "chat-busy", messages: [], testId: test.id }) as never },
			tests: { get: () => record, setFolder: () => record },
			courses: { get: () => null },
			resweep: () => "busy",
			pickFolder: async () => null,
		});
		try {
			const res = await postSweepWithBody(test.id, { folder: folderWith("next-busy", {}) });
			assert.equal(res.status, 409);
			assert.equal(testStore.get(test.id)!.folder, own);
		} finally {
			browseTargets.browseRunEnded(save);
		}
	});

	it("is a 400 for a folder that does not exist", async () => {
		stubResweep();
		const test = testStore.create("Missing folder");
		const missing = path.join(TMP_DATA, "no-such-materials");

		const res = await postSweepWithBody(test.id, { folder: missing });
		assert.equal(res.status, 400);
		const body = (await res.json()) as { error: string };
		assert.match(body.error, /^folder not found or not a readable directory: /);
		assert.equal(testStore.get(test.id)!.folder, undefined, "a refused folder is never stored");
		assert.equal(resweepCalls.length, 0);
	});

	it("is a 400 when folder is not a string", async () => {
		stubResweep();
		const test = testStore.create("Bad folder type");

		const res = await postSweepWithBody(test.id, { folder: 5 });
		assert.equal(res.status, 400);
		const body = (await res.json()) as { error: string };
		assert.equal(body.error, "Body must be JSON { folder: string }.");
		assert.equal(testStore.get(test.id)!.folder, undefined);
		assert.equal(resweepCalls.length, 0);
	});

	it("is a 400 for an unparseable body", async () => {
		stubResweep();
		const test = testStore.create("Broken body");

		const res = await postSweepRaw(test.id, "{not json");
		assert.equal(res.status, 400);
		const body = (await res.json()) as { error: string };
		assert.equal(body.error, "Body must be JSON { folder: string }.");
		assert.equal(testStore.get(test.id)!.folder, undefined);
		assert.equal(resweepCalls.length, 0);
	});

	it("does not store the folder while additions await review", async () => {
		stubResweep();
		const test = testStore.create("Pending review picks folder");
		testStore.setPendingAdditions(test.id, { sections: [], leftOut: [] });

		const res = await postSweepWithBody(test.id, { folder: FOLDER });
		assert.equal(res.status, 409);
		assert.equal(testStore.get(test.id)!.folder, undefined, "a refused request never stores a folder");
		assert.equal(resweepCalls.length, 0);
	});
});

describe("GET /api/tests/[id]/sweep", () => {
	it("serves { sweep, pendingAdditions } — and nulls when absent", async () => {
		const test = testStore.create("Sweep view", FOLDER);
		testStore.updateSweep(test.id, {
			status: "done",
			startedAt: "2026-01-01T00:00:00.000Z",
			finishedAt: "2026-01-01T00:01:00.000Z",
		});
		testStore.setPendingAdditions(test.id, { sections: [], leftOut: [] });

		const res = await getSweep(test.id);
		assert.equal(res.status, 200);
		const body = (await res.json()) as Record<string, unknown>;
		assert.deepEqual(Object.keys(body).sort(), ["pendingAdditions", "sweep"]);
		assert.equal((body.sweep as { status: string }).status, "done");
		assert.ok(body.pendingAdditions, "the pending review rides along");

		const empty = testStore.create("Nothing yet", FOLDER);
		const emptyRes = await getSweep(empty.id);
		assert.equal(emptyRes.status, 200);
		assert.deepEqual(await emptyRes.json(), { sweep: null, pendingAdditions: null });
	});

	it("is a 404 for an unknown test", async () => {
		const res = await getSweep("test_never_existed");
		assert.equal(res.status, 404);
	});

	it("reports an interrupted sweep as error with a retry hint (I2)", async () => {
		const test = testStore.create("Interrupted view", FOLDER);
		testStore.updateSweep(test.id, { status: "running", startedAt: "2020-01-01T00:00:00.000Z" });

		const res = await getSweep(test.id);
		assert.equal(res.status, 200);
		const body = (await res.json()) as { sweep: { status: string; error: string } };
		assert.equal(body.sweep.status, "error");
		assert.match(body.sweep.error, /Interrupted — run Re-sweep again/);
		assert.equal(testStore.get(test.id)!.sweep!.status, "error", "the stale record is closed, not just reported");
	});

	it("leaves a sweep started after this process began alone (process-start liveness)", async () => {
		const test = testStore.create("Live view", FOLDER);
		// Started by THIS process but held in no live set here — one route
		// module instance cannot see the entry another recorded (the reason
		// liveness lives on globalThis). A start after process start is still
		// this process's run, never a previous process's corpse.
		testStore.updateSweep(test.id, { status: "running", startedAt: new Date().toISOString() });

		const res = await getSweep(test.id);
		assert.equal(res.status, 200);
		const body = (await res.json()) as { sweep: { status: string; error?: string } };
		assert.equal(body.sweep.status, "running", "a sweep started after process start must not be called interrupted");
		assert.equal(body.sweep.error, undefined);
		assert.equal(testStore.get(test.id)!.sweep!.status, "running");
	});
});

describe("POST /api/tests/[id]/additions", () => {
	it("resolves accepted keys and returns the updated record", async () => {
		const test = testStore.create("Additions", FOLDER);
		testStore.savePlan(test.id, draft(), true);
		testStore.setPendingAdditions(test.id, {
			sections: [{ title: "Section A", points: [{ text: "New point", source: "new.pdf", items: [{ text: "New fact" }] }] }],
			leftOut: [],
		});

		const res = await postAdditions(test.id, { accepted: ["0:0"] });
		assert.equal(res.status, 200);
		const record = (await res.json()) as {
			pendingAdditions?: unknown;
			sections: Array<{ points: Array<{ text: string }> }>;
		};
		assert.equal(record.pendingAdditions, undefined, "the review is cleared");
		assert.equal(record.sections[0]?.points.length, 3);
		assert.ok(record.sections[0]?.points.some((point) => point.text === "New point"));
		assert.equal(testStore.get(test.id)?.pendingAdditions, undefined);
	});

	it("refuses a cross-origin review", async () => {
		const test = testStore.create("Cross origin additions", FOLDER);
		testStore.setPendingAdditions(test.id, {
			sections: [{ title: "Section A", points: [{ text: "New point", source: "new.pdf", items: [{ text: "New fact" }] }] }],
			leftOut: [],
		});

		const res = await postAdditions(test.id, { accepted: ["0:0"] }, "https://evil.example");
		assert.equal(res.status, 403);
		assert.ok(testStore.get(test.id)?.pendingAdditions, "a refused request never writes");
	});

	it("is a 400 when accepted is not an array of strings", async () => {
		const test = testStore.create("Bad accepted", FOLDER);
		const notArray = await postAdditions(test.id, { accepted: "0:0" });
		assert.equal(notArray.status, 400);
		const notStrings = await postAdditions(test.id, { accepted: [1] });
		assert.equal(notStrings.status, 400);
	});

	it("is a 409 when no review is pending", async () => {
		const test = testStore.create("No review", FOLDER);
		const res = await postAdditions(test.id, { accepted: [] });
		assert.equal(res.status, 409);
	});

	it("is a 404 for an unknown test", async () => {
		const res = await postAdditions("test_never_existed", { accepted: [] });
		assert.equal(res.status, 404);
	});
});

describe("POST /api/tests/[id]/left-out", () => {
	it("promotes an item into the plan and returns the updated record", async () => {
		const test = testStore.create("Promote", FOLDER);
		const saved = testStore.saveSweepPlan(test.id, draft(), [
			{ text: "Deep fact", source: "notes.pdf", reason: "detail", suggestedSection: "Section A" },
		]);
		const item = saved.leftOut?.[0];
		assert.ok(item, "the sweep minted a left-out item");

		const res = await postLeftOut(test.id, { itemId: item.id });
		assert.equal(res.status, 200);
		const record = (await res.json()) as {
			leftOut: unknown[];
			sections: Array<{ points: Array<{ text: string }> }>;
		};
		assert.equal(record.leftOut.length, 0, "the item leaves leftOut");
		assert.equal(record.sections[0]?.points.length, 3);
		assert.ok(record.sections[0]?.points.some((point) => point.text === "Deep fact"));
	});

	it("refuses a cross-origin promotion", async () => {
		const test = testStore.create("Cross origin left-out", FOLDER);
		const saved = testStore.saveSweepPlan(test.id, draft(), [
			{ text: "Deep fact", source: "notes.pdf", reason: "detail" },
		]);
		const item = saved.leftOut?.[0];
		assert.ok(item, "the sweep minted a left-out item");

		const res = await postLeftOut(test.id, { itemId: item.id }, "https://evil.example");
		assert.equal(res.status, 403);
		assert.equal(testStore.get(test.id)?.leftOut?.length, 1, "a refused request never writes");
	});

	it("is a 404 for an unknown left-out item", async () => {
		const test = testStore.create("Unknown item", FOLDER);
		testStore.saveSweepPlan(test.id, draft(), []);
		const res = await postLeftOut(test.id, { itemId: "test_missing_item" });
		assert.equal(res.status, 404);
	});

	it("is a 400 when itemId is not a string", async () => {
		const test = testStore.create("Bad item id", FOLDER);
		const res = await postLeftOut(test.id, { itemId: 42 });
		assert.equal(res.status, 400);
	});

	it("is a 409 when there is no plan section to promote into", async () => {
		const test = testStore.create("No sections", FOLDER);
		testStore.setPendingAdditions(test.id, {
			sections: [],
			leftOut: [{ id: "test_orphan", text: "Orphan", source: "x.pdf", reason: "detail" }],
		});
		const resolved = testStore.resolveAdditions(test.id, []);
		const item = resolved.leftOut?.[0];
		assert.ok(item, "the orphan rode through the review");

		const res = await postLeftOut(test.id, { itemId: item.id });
		assert.equal(res.status, 409);
	});

	it("is a 404 for an unknown test", async () => {
		const res = await postLeftOut("test_never_existed", { itemId: "x" });
		assert.equal(res.status, 404);
	});
});

describe("sweepEngines", () => {
	it("drops an engine whose construction throws", () => {
		const engines = sweepServer.sweepEngines(() => {
			throw new Error("model not in catalog");
		});
		assert.deepEqual(engines, {});
	});
});