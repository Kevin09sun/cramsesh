/**
 * test-prep — the Test prep session type's pure core: point statuses, the
 * answer→status machine, readiness math, question order and plan merging.
 *
 * The learner works through a test's outline as sections of points. A point
 * is a kind of question; its `items` are the facts that question must cover,
 * and each item runs its own status machine. An item starts `unchecked`; a
 * right first answer makes it `solid`, a wrong one (or "don't know") makes it
 * a `gap`. Fixing a gap in this sitting only earns `fixed-recheck` — it
 * becomes `solid` when answered right in a LATER chat. A point's status is
 * derived from its items (see rollUpPoint), and readiness counts solid items
 * only, so it can never rise without a correct answer. No fs, no framework
 * imports: deterministic and unit-testable.
 */

import type { CheatSheet, CheatSheetBuild } from "./cheat-sheet.ts";

// ─── records ────────────────────────────────────────────────────────────────

export type PointStatus = "unchecked" | "solid" | "gap" | "fixed-recheck";

export type AnswerResult = "correct" | "wrong" | "dontKnow";

export interface PointAttempt {
	at: string;
	chatId: string;
	result: AnswerResult;
}

/** `record_result`'s saved details: what the learner is shown about an answer. */
export interface RecordedVerdict {
	/** The model-facing status lines. */
	text: string;
	result: AnswerResult;
	/** What was missed, with the right answer; only on a miss. */
	explanation?: string;
}

export interface TestItem {
	id: string;
	text: string;
	status: PointStatus;
	fixedIn?: string;
	history: PointAttempt[];
}

export interface TestPoint {
	id: string;
	text: string;
	/** The question type, e.g. "Match camp episodes to what they show". */
	source: string;
	items: TestItem[];
	/** Derived from items by rollUpPoint — never set anywhere else. */
	status: PointStatus;
	/** Derived: every item attempt, flattened and sorted by `at` (stable). */
	history: PointAttempt[];
}

/** A stored point from before checklists: the status lived on the point. */
export interface LegacyTestPoint {
	id: string;
	text: string;
	source: string;
	status: PointStatus;
	fixedIn?: string;
	history: PointAttempt[];
}

export interface TestSection {
	id: string;
	title: string;
	points: TestPoint[];
}

export interface TestRecord {
	id: string;
	title: string;
	folder?: string;
	createdAt: string;
	updatedAt: string;
	planConfirmed: boolean;
	sections: TestSection[];
	version: 1;
	/** Material the sweep set aside as noise; recoverable for the test's life. */
	leftOut?: LeftOutItem[];
	/** Progress of the most recent sweep. */
	sweep?: SweepState;
	/** Re-sweep additions awaiting the learner's accept/drop review. */
	pendingAdditions?: PendingAdditions;
	/** The revision sheet built from the confirmed plan and read materials. */
	cheatSheet?: CheatSheet;
	/** The latest sheet build; absent once a build succeeds (or was never
	 *  started). A build failure leaves the last good sheet in place. */
	cheatSheetBuild?: CheatSheetBuild;
}

/** The plan-review draft: ids are optional because they are minted on merge. */
export interface PlanDraftItem {
	id?: string;
	text: string;
}

export interface PlanDraftSection {
	id?: string;
	title: string;
	points: Array<{ id?: string; text: string; source: string; items: PlanDraftItem[] }>;
}

/** One item's graded outcome in a single question. */
export interface ItemResult {
	itemId: string;
	result: AnswerResult;
}

// ─── material sweep records ─────────────────────────────────────────────────

/** A candidate the merger judged to be noise, kept visible and promotable. */
export interface LeftOutItem {
	id: string;
	text: string;
	source: string;
	reason: string;
	suggestedSection?: string;
}

/**
 * Whole-folder coverage, cumulative across sweeps. `unsupported`, `unreadable`,
 * `empty` and `removed` name files or "file p. N" entries; "couldn't read" is
 * deliberately distinct from "read but found nothing".
 */
export interface SweepCoverage {
	files: number;
	pages: number;
	visionPages: number;
	unsupported: string[];
	unreadable: string[];
	empty: string[];
	removed: string[];
	lastResweep?: { at: string; files: number };
}

export interface SweepState {
	status: "running" | "done" | "error";
	activity?: string;
	startedAt: string;
	finishedAt?: string;
	error?: string;
	coverage?: SweepCoverage;
	fileHashes: Record<string, string>;
	/** Per-file read stats, keyed like fileHashes. Coverage counts are sums
	 *  over this map's currently-present files, so a re-read file replaces its
	 *  own counts instead of being counted twice. */
	fileStats?: Record<string, { pages: number; visionPages: number }>;
}

/** A re-sweep's proposal, held until the learner accepts or drops it. */
export interface PendingAdditions {
	sections: PlanDraftSection[];
	leftOut: LeftOutItem[];
}

// ─── the status machine ─────────────────────────────────────────────────────

/**
 * Apply one answer to an item, returning a NEW item (the input is never
 * mutated). Every call appends exactly one history entry.
 *
 *   unchecked      + correct  → solid
 *   unchecked      + wrong/dk → gap
 *   gap            + correct  → fixed-recheck (fixedIn = this chat)
 *   gap            + wrong/dk → gap
 *   fixed-recheck  + correct  → solid only in a later chat; else unchanged
 *   fixed-recheck  + wrong/dk → gap
 *   solid          + wrong/dk → gap
 *   solid          + correct  → solid
 */
export function applyResult(
	item: TestItem,
	result: AnswerResult,
	chatId: string,
	at: string,
): TestItem {
	const history = [...item.history, { at, chatId, result }];
	let status = item.status;
	let fixedIn = item.fixedIn;

	if (result === "correct") {
		switch (item.status) {
			case "unchecked":
			case "solid":
				status = "solid";
				fixedIn = undefined;
				break;
			case "gap":
				status = "fixed-recheck";
				fixedIn = chatId;
				break;
			case "fixed-recheck":
				// A fix only counts once it is verified in a later sitting.
				if (item.fixedIn !== chatId) {
					status = "solid";
					fixedIn = undefined;
				}
				break;
		}
	} else {
		// Wrong or "don't know": a gap, never credited.
		status = "gap";
		fixedIn = undefined;
	}

	return { ...item, status, fixedIn, history };
}

/**
 * Derive a point's status and history from its items. Precedence: any gap →
 * gap; else any unchecked → unchecked; else any fixed-recheck → fixed-recheck;
 * else solid. History is every item attempt, flattened and sorted by `at`
 * (stable, so same-time attempts keep item and answer order).
 */
export function rollUpPoint(point: TestPoint): TestPoint {
	const status: PointStatus = point.items.some((item) => item.status === "gap")
		? "gap"
		: point.items.some((item) => item.status === "unchecked")
			? "unchecked"
			: point.items.some((item) => item.status === "fixed-recheck")
				? "fixed-recheck"
				: "solid";
	const history = point.items
		.flatMap((item) => item.history)
		.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
	return { ...point, status, history };
}

/**
 * Apply one result per item to a point, all stamped with the same sitting
 * time, then roll the point up. Refuses an item id that is not in the point
 * and a duplicated item id: either would make the recording ambiguous.
 */
export function applyItemResults(
	point: TestPoint,
	results: ItemResult[],
	chatId: string,
	at: string,
): TestPoint {
	const seen = new Set<string>();
	for (const entry of results) {
		if (seen.has(entry.itemId)) throw new Error(`duplicate item ${entry.itemId}`);
		seen.add(entry.itemId);
		if (!point.items.some((item) => item.id === entry.itemId)) {
			throw new Error(`unknown item ${entry.itemId}`);
		}
	}

	const items = point.items.map((item) => {
		const entry = results.find((candidate) => candidate.itemId === item.id);
		return entry === undefined ? item : applyResult(item, entry.result, chatId, at);
	});
	return rollUpPoint({ ...point, items });
}

/**
 * Apply one result to every item of a point (AP topics carry exactly one item,
 * so this is the shared point-level recording for AP).
 */
export function applyPointResult(
	point: TestPoint,
	result: AnswerResult,
	chatId: string,
	at: string,
): TestPoint {
	return rollUpPoint({
		...point,
		items: point.items.map((item) => applyResult(item, result, chatId, at)),
	});
}

// ─── migrations ─────────────────────────────────────────────────────────────

/**
 * Read a stored point in either shape: a checklist point is only rolled up; a
 * legacy point without `items` (or with an empty checklist) becomes one item
 * that carries its status,
 * fixedIn and history, after which the derived point no longer has fixedIn.
 * Idempotent.
 */
export function migratePoint(point: TestPoint | LegacyTestPoint): TestPoint {
	const modern = point as TestPoint;
	const legacyFixedIn = (point as LegacyTestPoint).fixedIn;
	const items: TestItem[] = Array.isArray(modern.items) && modern.items.length > 0
		? modern.items
		: [
				{
					id: `${point.id}-1`,
					text: point.text,
					status: point.status,
					...(legacyFixedIn === undefined ? {} : { fixedIn: legacyFixedIn }),
					history: [...point.history],
				},
			];
	const { fixedIn: _legacyFixedIn, ...rest } = point as LegacyTestPoint & { items?: TestItem[] };
	return rollUpPoint({ ...rest, items });
}

/**
 * Rebuild a point as if a chat never happened: per item, drop that chat's
 * attempts and fold the rest through applyResult in their original order;
 * then roll up. Status is a state-machine result, not derived from history,
 * so replaying from a clean slate is the only honest way to recompute it.
 * Returns the same object when the chat left no attempt on any item.
 */
export function forgetChatInPoint(point: TestPoint, chatId: string): TestPoint {
	if (!point.items.some((item) => item.history.some((attempt) => attempt.chatId === chatId))) {
		return point;
	}

	const items = point.items.map((item) => {
		if (!item.history.some((attempt) => attempt.chatId === chatId)) return item;
		const remaining = item.history.filter((attempt) => attempt.chatId !== chatId);
		let rebuilt: TestItem = { ...item, status: "unchecked", fixedIn: undefined, history: [] };
		for (const attempt of remaining) {
			rebuilt = applyResult(rebuilt, attempt.result, attempt.chatId, attempt.at);
		}
		return rebuilt;
	});
	return rollUpPoint({ ...point, items });
}

/** The learner's "Reset progress": every item back to unchecked with no
 *  answers on record. The plan itself (sections, points, item texts) is
 *  untouched. */
export function resetProgress(sections: TestSection[]): TestSection[] {
	return sections.map((section) => ({
		...section,
		points: section.points.map((point) =>
			rollUpPoint({
				...point,
				// Rebuilt from the plan fields only, so no progress field survives.
				items: point.items.map((item) => ({ id: item.id, text: item.text, status: "unchecked", history: [] })),
			}),
		),
	}));
}

/** Whether any answer is on record — the Reset progress button shows only then. */
export function hasProgress(sections: TestSection[]): boolean {
	return sections.some((section) => section.points.some((point) => point.items.some((item) => item.history.length > 0)));
}

// ─── readiness ──────────────────────────────────────────────────────────────

/** Readiness = solid items ÷ all items, overall and per section. */
export function readiness(test: Pick<TestRecord, "sections">): {
	overall: number;
	sections: Array<{ id: string; title: string; solid: number; total: number; ratio: number }>;
} {
	let solidTotal = 0;
	let itemsTotal = 0;

	const sections = test.sections.map((section) => {
		let solid = 0;
		let total = 0;
		for (const point of section.points) {
			for (const item of point.items) {
				total++;
				if (item.status === "solid") solid++;
			}
		}
		solidTotal += solid;
		itemsTotal += total;
		return { id: section.id, title: section.title, solid, total, ratio: total === 0 ? 0 : solid / total };
	});

	return { overall: itemsTotal === 0 ? 0 : solidTotal / itemsTotal, sections };
}

/** The ONE count-based percent rule for every displayed readiness figure
 *  (the agent's text and the UI's list/readiness views). Never rounds up
 *  into a perfect score — 100% is reserved for every point solid, so
 *  199/200 is 99% — and never undercounts an exact integer percentage
 *  through float error (57/100 is 57%, not 56%, because the multiplication
 *  happens before the floor). */
export function readinessPercent(solid: number, total: number): number {
	if (total === 0) return 0;
	return solid === total ? 100 : Math.floor((solid * 100) / total);
}

// ─── question order ─────────────────────────────────────────────────────────

/**
 * The order to work through a test: re-checks first (points with an item
 * fixed in an earlier sitting), then unchecked points interleaved across
 * sections (point 1 of each section, then point 2, …), then gaps. The reason
 * is decided from the point's items: recheck if any item is fixed-recheck
 * fixed in another chat; else unchecked if any item is unchecked; else gap if
 * any item is gap. A point whose only non-solid items are fixed-recheck fixed
 * in THIS chat never appears, and neither does a point with every item solid.
 */
export function nextQueue(
	test: Pick<TestRecord, "sections">,
	chatId: string,
): Array<{ pointId: string; reason: "recheck" | "unchecked" | "gap" }> {
	const rechecks: Array<{ pointId: string; reason: "recheck" }> = [];
	const gaps: Array<{ pointId: string; reason: "gap" }> = [];
	const uncheckedBySection: Array<Array<{ pointId: string; reason: "unchecked" }>> = [];

	for (const section of test.sections) {
		const unchecked = [];
		for (const point of section.points) {
			if (point.items.some((item) => item.status === "fixed-recheck" && item.fixedIn !== chatId)) {
				rechecks.push({ pointId: point.id, reason: "recheck" });
			} else if (point.items.some((item) => item.status === "unchecked")) {
				unchecked.push({ pointId: point.id, reason: "unchecked" as const });
			} else if (point.items.some((item) => item.status === "gap")) {
				gaps.push({ pointId: point.id, reason: "gap" });
			}
		}
		uncheckedBySection.push(unchecked);
	}

	// Interleave: point 1 of every section, then point 2 of every section, …
	const unchecked: Array<{ pointId: string; reason: "unchecked" }> = [];
	const longest = uncheckedBySection.reduce((max, points) => Math.max(max, points.length), 0);
	for (let index = 0; index < longest; index++) {
		for (const points of uncheckedBySection) {
			const entry = points[index];
			if (entry) unchecked.push(entry);
		}
	}

	return [...rechecks, ...unchecked, ...gaps];
}

/** The items still to ask this sitting: not solid, and not fixed-recheck
 *  fixed in this chat. */
export function openItems(point: TestPoint, chatId: string): TestItem[] {
	return point.items.filter(
		(item) => item.status !== "solid" && !(item.status === "fixed-recheck" && item.fixedIn === chatId),
	);
}

/**
 * This sitting's progress in questions (one chat = one sitting; one checklist
 * item = one question): `done` is every item answered in this chat that is no
 * longer open (right first time, or fixed after a miss); the rest of `total`
 * is every item still open this sitting. A missed item stays open until it is
 * answered right, so a full bar means every question of the run was answered
 * right.
 */
export function sittingProgress(
	test: Pick<TestRecord, "sections">,
	chatId: string,
): { done: number; total: number } {
	let done = 0;
	let open = 0;
	for (const section of test.sections) {
		for (const point of section.points) {
			const stillOpen = new Set(openItems(point, chatId));
			for (const item of point.items) {
				if (stillOpen.has(item)) open++;
				else if (item.history.some((attempt) => attempt.chatId === chatId)) done++;
			}
		}
	}
	return { done, total: done + open };
}

// ─── plan editing ───────────────────────────────────────────────────────────

/**
 * Merge an edited plan draft into the confirmed sections.
 *
 * - An explicit id (section or point) matching an existing record wins.
 * - A draft section without an id is matched to an existing section by exact
 *   (trimmed) title.
 * - A draft point without an id is matched to an existing, not-yet-claimed
 *   point by exact (trimmed) text — first in its matched section, then
 *   anywhere in the test — so a revision without ids keeps its progress.
 * - A matched point keeps its id and takes the draft's text/source. Its items
 *   match within that prior point by id, else by exact (trimmed) text; a
 *   matched item keeps id/status/fixedIn/history and takes the draft text.
 *   Unmatched draft items are new (`newId()`, unchecked); prior items absent
 *   from the draft are dropped. A new point's items are all new.
 * - Every point is rolled up from its items.
 * - Existing points absent from the draft are dropped (and stop counting
 *   toward readiness); matched sections keep their id, new ones get `newId()`.
 */
export function mergePlan(
	existing: TestSection[],
	draft: PlanDraftSection[],
	newId: () => string,
): TestSection[] {
	const existingPoints = new Map<string, TestPoint>();
	for (const section of existing) {
		for (const point of section.points) existingPoints.set(point.id, point);
	}
	const existingSections = new Map(existing.map((section) => [section.id, section]));
	const existingSectionsByTitle = new Map<string, TestSection>();
	for (const section of existing) {
		const title = section.title.trim();
		if (!existingSectionsByTitle.has(title)) existingSectionsByTitle.set(title, section);
	}
	const claimedPoints = new Set<string>();
	const claimedSections = new Set<string>();

	const mergeItems = (
		prior: TestPoint | undefined,
		draftPoint: PlanDraftSection["points"][number],
	): TestItem[] => {
		if (!prior) {
			return draftPoint.items.map((item) => ({
				id: newId(),
				text: item.text,
				status: "unchecked",
				history: [],
			}));
		}
		const claimedItems = new Set<string>();
		return draftPoint.items.map((draftItem) => {
			let matched: TestItem | undefined;
			if (draftItem.id !== undefined) {
				const candidate = prior.items.find((item) => item.id === draftItem.id);
				if (candidate && !claimedItems.has(candidate.id)) matched = candidate;
			} else {
				const text = draftItem.text.trim();
				matched = prior.items.find(
					(item) => !claimedItems.has(item.id) && item.text.trim() === text,
				);
			}
			if (matched) {
				claimedItems.add(matched.id);
				return { ...matched, text: draftItem.text, history: [...matched.history] };
			}
			return { id: newId(), text: draftItem.text, status: "unchecked", history: [] };
		});
	};

	return draft.map((section) => {
		let matchedSection: TestSection | undefined;
		if (section.id !== undefined) {
			const candidate = existingSections.get(section.id);
			if (candidate && !claimedSections.has(candidate.id)) matchedSection = candidate;
		} else {
			const candidate = existingSectionsByTitle.get(section.title.trim());
			if (candidate && !claimedSections.has(candidate.id)) matchedSection = candidate;
		}
		const id = matchedSection ? matchedSection.id : newId();
		if (matchedSection) claimedSections.add(matchedSection.id);

		const points = section.points.map((draftPoint): TestPoint => {
			let prior: TestPoint | undefined;
			if (draftPoint.id !== undefined) {
				const candidate = existingPoints.get(draftPoint.id);
				if (candidate && !claimedPoints.has(candidate.id)) prior = candidate;
			} else {
				const text = draftPoint.text.trim();
				const sameText = (point: TestPoint) =>
					!claimedPoints.has(point.id) && point.text.trim() === text;
				prior = matchedSection?.points.find(sameText);
				if (!prior) {
					for (const candidate of existing) {
						prior = candidate.points.find(sameText);
						if (prior) break;
					}
				}
			}
			const items = mergeItems(prior, draftPoint);
			if (prior) {
				claimedPoints.add(prior.id);
				return rollUpPoint({
					...prior,
					text: draftPoint.text,
					source: draftPoint.source,
					items,
				});
			}
			return rollUpPoint({
				id: newId(),
				text: draftPoint.text,
				source: draftPoint.source,
				items,
				status: "unchecked",
				history: [],
			});
		});
		return { id, title: section.title, points };
	});
}

/**
 * Remove one point from the plan (the sitting's Skip action): returns new
 * sections with the point gone, a section left with no points dropped.
 * `null` when the point is not in the plan (nothing to remove — the caller
 * decides whether that is already-done or an error). Never mutates.
 */
export function removePoint(sections: TestSection[], pointId: string): TestSection[] | null {
	let found = false;
	const next: TestSection[] = [];
	for (const section of sections) {
		if (!section.points.some((point) => point.id === pointId)) {
			next.push(section);
			continue;
		}
		found = true;
		const points = section.points.filter((point) => point.id !== pointId);
		if (points.length > 0) next.push({ ...section, points });
	}
	return found ? next : null;
}

// ─── plan validation ────────────────────────────────────────────────────────

/** Human-readable problems with a proposed plan; empty means it is valid. */
export function planProblems(draft: PlanDraftSection[]): string[] {
	const problems: string[] = [];

	if (draft.length === 0) problems.push("The plan needs at least one section.");

	draft.forEach((section, index) => {
		const label = section.title.trim() || `(section ${index + 1})`;
		if (section.title.trim() === "") problems.push(`Section ${index + 1} needs a title.`);
		if (section.points.length === 0) problems.push(`Section "${label}" needs at least one point.`);
		section.points.forEach((point, pointIndex) => {
			if (point.text.trim() === "") {
				problems.push(`Section "${label}", point ${pointIndex + 1} needs text.`);
			}
			if (point.source.trim() === "") {
				problems.push(`Section "${label}", point ${pointIndex + 1} needs a source.`);
			}
			if (point.items.length === 0) {
				problems.push(`Section "${label}", point ${pointIndex + 1} needs at least one checklist item.`);
			}
			point.items.forEach((item, itemIndex) => {
				if (item.text.trim() === "") {
					problems.push(`Section "${label}", point ${pointIndex + 1}, item ${itemIndex + 1} needs text.`);
				}
			});
		});
	});

	return problems;
}

/** The owner's size rule for a generated plan: each checklist item is one
 *  single-part question, and a test is studied in about TARGET_PLAN_QUESTIONS
 *  of them (20 to 30), never more than MAX_PLAN_QUESTIONS. */
export const TARGET_PLAN_QUESTIONS = 30;
export const MAX_PLAN_QUESTIONS = 40;

/** A point already in the plan, as the size rule counts it. */
export interface ExistingPointSize {
	text: string;
	items: string[];
}

/**
 * Size problems with a GENERATED plan (the sweep merger, the tutor's
 * propose_plan); a plan the learner edits by hand is never limited. The rule
 * counts questions: every checklist item is asked as its own question.
 *
 * - `existing` (a re-sweep): the draft is additions. A draft point whose
 *   text matches an existing point adds its new items to that point; any
 *   other point's items are new questions on top of the existing ones.
 * - `baseline` (a full revision): the draft replaces the plan. A plan that
 *   was already over the limit (built before the rule) may keep its number
 *   of questions but never grow; the same holds for `existing`.
 * - `skipTotal`: no check (one part of a merge done in parts; the joined
 *   plan is checked in full).
 *
 * Messages say how to fix the plan.
 */
export function planSizeProblems(
	draft: PlanDraftSection[],
	options: { existing?: ExistingPointSize[]; baseline?: ExistingPointSize[]; skipTotal?: boolean } = {},
): string[] {
	if (options.skipTotal) return [];
	const existing = options.existing ?? [];
	const baseline = options.baseline ?? [];
	const existingByText = new Map(existing.map((point) => [point.text.trim(), new Set(point.items.map((item) => item.trim()))]));
	const countItems = (points: ExistingPointSize[]) => points.reduce((total, point) => total + point.items.length, 0);
	let total = countItems(existing);
	for (const section of draft) {
		for (const point of section.points) {
			const known = existingByText.get(point.text.trim());
			const ideas = new Set(point.items.map((item) => item.text.trim()));
			for (const idea of ideas) if (!known?.has(idea)) total++;
		}
	}
	// A plan from before the rule may keep its size but never grow.
	const limit = Math.max(MAX_PLAN_QUESTIONS, countItems(baseline), countItems(existing));
	if (total <= limit) return [];
	return [
		`The plan would ask ${total} questions (one per checklist item); the limit is ${limit}, and the aim is 20 to ` +
			`${TARGET_PLAN_QUESTIONS}. Merge related facts into one idea, drop the ideas the test is least likely to ask, ` +
			"and leave material that is not on the test outline out with a reason.",
	];
}

// ─── one question, one part ─────────────────────────────────────────────────

/** Second-part labels: "(b)" or "(ii)" (lowercase, not a function call like
 *  f(b)), "b)" opening a line, or "Part 2" / "Part B". */
const PART_LABEL = /(?<![\w)])\(\s*(?:b|c|d|ii|iii|iv)\s*\)|^\s*[*_]*(?:b|c|d|ii|iii|iv)\)/m;
const PART_HEADING = /\bpart\s+(?:2|b|ii|two)\b/i;
/** A numbered list line: "1. …", "2) …". */
const NUMBERED_LINE = /^\s*[*_]*\d+[.)][*_]*\s/gm;

/**
 * A test-prep question asks ONE thing in one part (the owner's rule): no
 * (a)/(b) parts, no "Part 1 / Part 2", and no numbered list of cases to
 * answer each. Multiple-choice options are fine when lettered A, B, C, D.
 * Messages say how to fix the question.
 */
export function questionPartsProblems(question: string): string[] {
	const numbered = question.match(NUMBERED_LINE)?.length ?? 0;
	if (!PART_LABEL.test(question) && !PART_HEADING.test(question) && numbered < 2) return [];
	return [
		"a question asks ONE thing in one part: no (a)/(b) parts, no Part 1/Part 2, and no numbered list of cases " +
			"to answer each. Ask this checklist item's single question now and the other parts as later questions; " +
			"letter multiple-choice options A, B, C, D.",
	];
}

// ─── material sweep ─────────────────────────────────────────────────────────

/** Coverage before anything has been read. */
export function emptyCoverage(): SweepCoverage {
	return {
		files: 0,
		pages: 0,
		visionPages: 0,
		unsupported: [],
		unreadable: [],
		empty: [],
		removed: [],
	};
}

/** Does a coverage entry belong to this file ("a.pdf", "a.pdf p. 3", "a.pdf (encrypted)")? */
function belongsToFile(entry: string, rel: string): boolean {
	if (entry === rel) return true;
	if (!entry.startsWith(rel)) return false;
	const boundary = entry.charAt(rel.length);
	return (
		boundary === " " ||
		boundary === ":" ||
		boundary === "(" ||
		boundary === "·" ||
		boundary === "-" ||
		boundary === "–" ||
		boundary === "—"
	);
}

function unionLists(base: string[], addition: string[]): string[] {
	const seen = new Set(base);
	const union = [...base];
	for (const entry of addition) {
		if (!seen.has(entry)) {
			seen.add(entry);
			union.push(entry);
		}
	}
	return union;
}

/**
 * Fold one run's coverage into the whole-folder cumulative coverage. Counts
 * add; lists union and dedupe. A file transcribed in this run has its old
 * `unreadable`/`empty` entries cleared first (a page that failed last time and
 * read now must stop saying "couldn't read"). `removed` is replaced by the
 * run's list: it describes the folder as it is now. `readFiles` is a
 * run-only hint and is never stored.
 */
export function mergeCoverage(
	prev: SweepCoverage | undefined,
	run: SweepCoverage & { readFiles?: string[] },
	resweepAt?: string,
): SweepCoverage {
	const base = prev ?? emptyCoverage();
	const readFiles = run.readFiles ?? [];
	const keepEntry = (entry: string) => !readFiles.some((rel) => belongsToFile(entry, rel));

	const merged: SweepCoverage = {
		files: base.files + run.files,
		pages: base.pages + run.pages,
		visionPages: base.visionPages + run.visionPages,
		unsupported: unionLists(base.unsupported, run.unsupported),
		unreadable: unionLists(base.unreadable.filter(keepEntry), run.unreadable),
		empty: unionLists(base.empty.filter(keepEntry), run.empty),
		removed: [...run.removed],
	};

	const lastResweep = resweepAt !== undefined ? { at: resweepAt, files: run.files } : base.lastResweep;
	if (lastResweep !== undefined) merged.lastResweep = lastResweep;

	return merged;
}

const PAGE_ENTRY = /^(.*?) p\. (\d+)(?: \((.+)\))?$/;

/** "ch4.pdf p. 88", "p. 89", "p. 90" → "ch4.pdf p. 88–90"; entries carrying a
 *  reason collapse only when the reason is identical across the run
 *  ("book.pdf p. 1 (vision failed)", "p. 2 (vision failed)" → "…p. 1–2 (…)");
 *  anything else passes through. */
function collapsePages(entries: string[]): string {
	type Range = { file: string; start: number; end: number; reason?: string };
	const groups: Array<Range | { literal: string }> = [];

	for (const entry of entries) {
		const match = PAGE_ENTRY.exec(entry);
		if (!match) {
			groups.push({ literal: entry });
			continue;
		}
		const file = match[1]!;
		const page = Number(match[2]);
		const reason = match[3];
		const last = groups[groups.length - 1];
		if (
			last &&
			"file" in last &&
			last.file === file &&
			last.reason === reason &&
			page === last.end + 1
		) {
			last.end = page;
		} else {
			groups.push({ file, start: page, end: page, ...(reason === undefined ? {} : { reason }) });
		}
	}

	return groups
		.map((group) => {
			if ("literal" in group) return group.literal;
			const base = group.start === group.end ? `${group.file} p. ${group.start}` : `${group.file} p. ${group.start}–${group.end}`;
			return group.reason === undefined ? base : `${base} (${group.reason})`;
		})
		.join(", ");
}

/** One coverage entry as a learner should read it (issue #83): the file's
 *  name, never its folder path. A page entry keeps its page and reason.
 *  "pulled/2026-12-16/notes.doc" → "notes.doc";
 *  "pulled/ch4.pdf p. 3 (encrypted)" → "ch4.pdf p. 3 (encrypted)". */
export function coverageEntryName(entry: string): string {
	const match = /^(.*?)( p\. \d+.*)$/.exec(entry);
	const rel = match ? match[1]! : entry;
	const rest = match ? match[2]! : "";
	return `${rel.split(/[\\/]/).pop() ?? rel}${rest}`;
}

/**
 * The plain warning about files the sweep has no reader for (issue #83):
 * which files, what that means for the plan, and what to do about it. Null
 * when every file in the folder was of a kind the sweep reads.
 *
 * A file it cannot read is not merely an audit note: the plan built from the
 * folder may be missing whole topics from it, so the learner has to be told
 * in those words and given the re-save-then-re-sweep route.
 */
export function unreadWarning(c: SweepCoverage): string | null {
	if (c.unsupported.length === 0) return null;
	const names = c.unsupported.map(coverageEntryName).join(", ");
	if (c.unsupported.length === 1) {
		return `1 file wasn't read: ${names}. Cramsesh can't read that kind of file, so the plan may be missing topics from it. Save it as .docx or PDF in the same folder, then re-sweep.`;
	}
	return `${c.unsupported.length} files weren't read: ${names}. Cramsesh can't read those kinds of files, so the plan may be missing topics from them. Save them as .docx or PDF in the same folder, then re-sweep.`;
}

/**
 * The audit line under the plan, e.g.
 * "Read 14 files · 312 pages (41 looked at by vision) · nothing found: ch4.pdf p. 88–90 · couldn't read: old.pdf (encrypted) · not read: notes.key".
 * Sections with empty lists are omitted. Entries name files, not paths.
 *
 * `includeUnread: false` drops the "not read" tail: an on-screen
 * CoverageLine shows unreadWarning() instead, so the same names are not said
 * twice in one place.
 */
export function coverageLine(c: SweepCoverage, options: { includeUnread?: boolean } = {}): string {
	const files = `${c.files} ${c.files === 1 ? "file" : "files"}`;
	const pages = `${c.pages} ${c.pages === 1 ? "page" : "pages"}`;
	const vision = c.visionPages > 0 ? ` (${c.visionPages} looked at by vision)` : "";

	const parts = [`Read ${files} · ${pages}${vision}`];
	if (c.empty.length > 0) parts.push(`nothing found: ${collapsePages(c.empty.map(coverageEntryName))}`);
	if (c.unreadable.length > 0) parts.push(`couldn't read: ${collapsePages(c.unreadable.map(coverageEntryName))}`);
	if (options.includeUnread !== false && c.unsupported.length > 0) {
		parts.push(`not read: ${c.unsupported.map(coverageEntryName).join(", ")}`);
	}
	if (c.removed.length > 0) parts.push(`removed: ${c.removed.map(coverageEntryName).join(", ")}`);

	return parts.join(" · ");
}

/**
 * Insert a promoted left-out item as a point into the section whose trimmed
 * title matches `suggestedSection`, else the first section. Returns new
 * drafts; the item's new point has no id (mint on merge) and never mutates the
 * input.
 */
export function promoteIntoDraft(draft: PlanDraftSection[], item: LeftOutItem): PlanDraftSection[] {
	const wanted = item.suggestedSection?.trim();
	const matchIndex = wanted === undefined ? -1 : draft.findIndex((section) => section.title.trim() === wanted);
	const target = matchIndex === -1 ? 0 : matchIndex;

	return draft.map((section, index) =>
		index === target
			? {
					...section,
					points: [
						...section.points,
						{ text: item.text, source: item.source, items: [{ text: item.text }] },
					],
				}
			: { ...section, points: [...section.points] },
	);
}

/**
 * Merge accepted re-sweep additions into the confirmed sections: matched by
 * trimmed section title, otherwise a new section is appended. An addition
 * whose point text matches an existing point in that section appends only
 * its new facts (and source) to that point, so a question type stays one
 * point; otherwise a new point is minted. Existing items keep their status
 * and history.
 */
export function applyAdditions(
	sections: TestSection[],
	accepted: PlanDraftSection[],
	newId: () => string,
): TestSection[] {
	const next: TestSection[] = sections.map((section) => ({ ...section, points: [...section.points] }));

	for (const addition of accepted) {
		const title = addition.title.trim();
		let matched = next.find((section) => section.title.trim() === title);

		for (const point of addition.points) {
			// A re-sweep proposes an existing question type again with only its
			// new ideas; they join that point instead of duplicating it — in
			// whichever section holds it (a plan from before the single
			// "Question types" section keeps its topic sections).
			const home = next.find((section) => section.points.some((candidate) => candidate.text.trim() === point.text.trim()));
			const existing = home?.points.find((candidate) => candidate.text.trim() === point.text.trim());
			// Mint the point id before its items, the order tests and the
			// store's id sequence have always used for a new point.
			const id = existing === undefined ? newId() : undefined;
			const items = point.items.map((item) => ({
				id: newId(),
				text: item.text,
				status: "unchecked" as const,
				history: [],
			}));

			if (existing) {
				const known = new Set(existing.items.map((item) => item.text.trim()));
				const fresh = items.filter((item) => !known.has(item.text.trim()));
				if (fresh.length === 0) continue;
				const source =
					existing.source.includes(point.source.trim()) || point.source.trim() === ""
						? existing.source
						: `${existing.source} · ${point.source.trim()}`;
				const merged = rollUpPoint({ ...existing, source, items: [...existing.items, ...fresh] });
				home!.points = home!.points.map((candidate) => (candidate.id === existing.id ? merged : candidate));
				continue;
			}

			const added = rollUpPoint({
				id: id!,
				text: point.text,
				source: point.source,
				items,
				status: "unchecked",
				history: [],
			});
			if (matched) {
				matched.points.push(added);
			} else {
				next.push({ id: newId(), title: addition.title, points: [added] });
				matched = next[next.length - 1];
			}
		}
	}

	return next;
}