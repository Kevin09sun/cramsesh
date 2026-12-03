/**
 * Where a browsing run saves, and what happens after it (browser agent
 * stages 4–6). Owner decisions (2026-11-28/29):
 * - Teach/Practice: a private per-chat folder in local app data.
 * - AP: local app data ap-pulled/<course>/<unit or general>/ (stage 6).
 * - Tests: the test's own materials folder, under pulled/<date>/. A test with
 *   no folder first asks the learner for one (owner, 2026-12-03: the native
 *   folder picker); a cancelled pick falls back to one in local app data,
 *   which Change folder… can later move. When the test already has a plan,
 *   the re-sweep starts by itself (unless one is running or earlier
 *   additions still await the learner's review).
 * Never the synced data folder.
 */
import path from "node:path";
import { apPulledLocation, chatFilesLocation, testMaterialsLocation } from "../../config.ts";
import type { ApCourseRecord } from "../core/ap.ts";
import type { SaveTarget } from "../core/browse-agent.ts";
import type { BrowseResult } from "../core/contracts.ts";
import type { ChatStore } from "../core/ports.ts";
import type { TestRecord } from "../core/test-prep.ts";
import { resolveSweepFolder } from "../agent/tools/sweep-folder.ts";
import { pickNativePaths } from "./native-path-picker.ts";
import { stores } from "./stores.ts";
import { recoverInterruptedSweep, startResweep } from "./sweep-engines.ts";

export interface BrowseTargetDeps {
	chatStore: Pick<ChatStore, "getChat">;
	tests: {
		get(id: string): TestRecord | null;
		setFolder(id: string, folder: string): TestRecord;
	};
	/** AP courses (stage 6): a unit id is honoured only when the course has it. */
	courses: { get(id: string): ApCourseRecord | null };
	/** Starts a re-sweep when the test is free for one (stage 5). */
	resweep(testId: string): "started" | "busy";
	/** Ask the learner for a test's folder; null when they cancel or no
	 *  picker can open. The path is validated like any picked folder. */
	pickFolder(): Promise<string | null>;
	now?: () => Date;
}

/** Shown while the folder picker waits on the learner. */
export const PICK_FOLDER_ACTIVITY = "Choose a folder for this test's files";

// Tests the browsing agent is saving into right now (queued runs included):
// their folder must not change under a run. On globalThis because Next
// compiles routes as separate module instances.
const ACTIVE_KEY = Symbol.for("cramsesh.browseActiveTests");
function activeTests(): Map<string, number> {
	const global = globalThis as typeof globalThis & { [ACTIVE_KEY]?: Map<string, number> };
	return global[ACTIVE_KEY] ??= new Map();
}

/** Whether a browsing run is saving (or waiting to save) into this test. */
export function browseSavingInto(testId: string): boolean {
	return (activeTests().get(testId) ?? 0) > 0;
}

/** A run that saved into a test is over. */
export function browseRunEnded(save: SaveTarget | null): void {
	const testId = save?.sweep?.testId;
	if (!testId) return;
	const count = (activeTests().get(testId) ?? 0) - 1;
	if (count > 0) activeTests().set(testId, count);
	else activeTests().delete(testId);
}

function markSaving(testId: string): void {
	activeTests().set(testId, (activeTests().get(testId) ?? 0) + 1);
}

/** The live wiring: the app's stores and the real re-sweep starter. */
export function liveBrowseTargetDeps(): BrowseTargetDeps {
	return {
		chatStore: stores.chatStore,
		tests: stores.testStore,
		courses: stores.apCourseStore,
		resweep: (testId) => {
			const current = stores.testStore.get(testId);
			if (!current) return "busy";
			const record = recoverInterruptedSweep(testId, current);
			if (record.sweep?.status === "running" || record.pendingAdditions) return "busy";
			startResweep(testId);
			return "started";
		},
		pickFolder: async () => {
			const outcome = await pickNativePaths("folder", { title: "testFolder" });
			const picked = outcome.status === "picked" ? outcome.paths[0] : undefined;
			if (!picked) return null;
			const resolved = await resolveSweepFolder(picked);
			return resolved.ok ? resolved.folder : null;
		},
	};
}

/** yyyy-mm-dd in local time: one pulled/ folder per day. */
export function dayStamp(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export async function browseSaveTarget(
	chatId: string,
	deps: BrowseTargetDeps,
	unit?: string,
	onActivity?: (line: string) => void,
): Promise<SaveTarget> {
	const chat = deps.chatStore.getChat(chatId);
	// AP (stage 6): pulled practice per course and unit — never the official
	// papers; an unknown or absent unit files under "general".
	if (chat?.apCourseId) {
		const course = deps.courses.get(chat.apCourseId);
		if (course) {
			const unitId = unit && course.sections.some((section) => section.id === unit) ? unit : null;
			return { dir: apPulledLocation(course.id, unitId) };
		}
	}
	if (chat?.testId) {
		let test = deps.tests.get(chat.testId);
		if (test) {
			if (!test.folder) {
				onActivity?.(PICK_FOLDER_ACTIVITY);
				const picked = await deps.pickFolder().catch(() => null);
				// Re-read: the learner may have chosen one on the test page meanwhile.
				test = deps.tests.get(test.id) ?? test;
				if (picked && !test.folder) test = deps.tests.setFolder(test.id, picked);
			}
			markSaving(test.id);
			if (test.folder) {
				return {
					dir: path.join(test.folder, "pulled", dayStamp((deps.now ?? (() => new Date()))())),
					sweep: { testId: test.id, folder: test.folder },
				};
			}
			const materials = testMaterialsLocation(test.id);
			return { dir: materials, sweep: { testId: test.id, folder: materials } };
		}
	}
	return { dir: chatFilesLocation(chatId) };
}

/** After a finished run: a test that already has a plan re-sweeps by itself. */
export function afterBrowseRun(chatId: string, result: BrowseResult, deps: BrowseTargetDeps): void {
	if (!result.ok || !result.saved?.length) return;
	const chat = deps.chatStore.getChat(chatId);
	if (!chat?.testId) return;
	const test = deps.tests.get(chat.testId);
	if (!test || test.sections.length === 0) return; // no plan yet: the tutor sweeps the folder its report names
	if (!test.folder) deps.tests.setFolder(test.id, testMaterialsLocation(test.id));
	if (deps.resweep(test.id) === "busy") {
		console.info(`[browse] test ${test.id}: re-sweep skipped (one is running or additions await review)`);
	}
}
