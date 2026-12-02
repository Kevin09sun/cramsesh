/**
 * Where a browsing run saves, and what happens after it (browser agent
 * stages 4–6). Owner decisions (2026-11-28/29):
 * - Teach/Practice: a private per-chat folder in local app data.
 * - AP: local app data ap-pulled/<course>/<unit or general>/ (stage 6).
 * - Tests: the test's own materials folder, under pulled/<date>/; a test with
 *   no folder gets one in local app data. When the test already has a plan,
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
	now?: () => Date;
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
	};
}

/** yyyy-mm-dd in local time: one pulled/ folder per day. */
export function dayStamp(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function browseSaveTarget(chatId: string, deps: BrowseTargetDeps, unit?: string): SaveTarget {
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
		const test = deps.tests.get(chat.testId);
		if (test) {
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
