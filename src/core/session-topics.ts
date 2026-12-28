/**
 * The topics a practice session (Test prep or AP) works through, for the plan
 * card: what is done, what is being asked now, what is still to come. Pure and
 * browser-safe; everything derives from the test or course record plus the
 * transcript's own question calls.
 */
import { scopedQueue, topicInScope, type ApCourseRecord, type ApSitting } from "./ap.ts";
import { nextQueue, sittingProgress, type TestPoint, type TestRecord, type TestSection } from "./test-prep.ts";

export interface SessionTopic {
	id: string;
	title: string;
	/** The section or unit it belongs to. */
	group: string;
	state: "done" | "current" | "upcoming";
}

export interface SessionTopics {
	topics: SessionTopic[];
	done: number;
	total: number;
	/** What `done` and `total` count. */
	unit: "questions" | "topics";
}

interface QuestionCarrier {
	parts: ReadonlyArray<{ type: string; state?: string; input?: unknown }>;
}

export interface AskedTopic {
	id: string;
	/** Still waiting for the learner's answer. */
	waiting: boolean;
}

/** The topic of the newest question asked, or null when it names none (a
 *  released free-response question can span several). */
export function askedTopic(messages: readonly QuestionCarrier[]): AskedTopic | null {
	const asked = (id: unknown, state: string | undefined) =>
		typeof id === "string" ? { id, waiting: state !== "output-available" } : null;
	for (let m = messages.length - 1; m >= 0; m--) {
		const parts = messages[m]!.parts;
		for (let p = parts.length - 1; p >= 0; p--) {
			const part = parts[p]!;
			if (part.state === "output-error" || part.state === "input-streaming") continue;
			const input = part.input as { pointId?: unknown; topicId?: unknown } | undefined;
			if (part.type === "tool-check_point") return asked(input?.pointId, part.state);
			if (part.type === "tool-ap_mcq") return asked(input?.topicId, part.state);
			if (part.type === "tool-ap_frq" || part.type === "tool-ap_frq_gen") return null;
		}
	}
	return null;
}

const answeredHere = (point: TestPoint, chatId: string) =>
	point.items.some((item) => item.history.some((attempt) => attempt.chatId === chatId));

function rows(
	sections: readonly TestSection[],
	inSession: (point: TestPoint) => boolean,
	isDone: (point: TestPoint) => boolean,
	asked: AskedTopic | null,
): SessionTopic[] {
	// An answered question stays the current one until its topic is done.
	const isCurrent = (point: TestPoint) => point.id === asked?.id && (asked.waiting || !isDone(point));
	return sections.flatMap((section) =>
		section.points.filter((point) => inSession(point) || isCurrent(point)).map((point) => ({
			id: point.id,
			title: point.text,
			group: section.title,
			state: isCurrent(point) ? "current" as const : isDone(point) ? "done" as const : "upcoming" as const,
		})),
	);
}

/** Null when there is no list worth showing: no confirmed plan yet, or a
 *  single topic. Counts questions, like the bar in the session's header. */
export function testSessionTopics(
	test: Pick<TestRecord, "sections" | "planConfirmed">,
	chatId: string,
	asked: AskedTopic | null,
): SessionTopics | null {
	if (!test.planConfirmed) return null;
	const open = new Set(nextQueue(test, chatId).map((entry) => entry.pointId));
	const topics = rows(
		test.sections,
		(point) => open.has(point.id) || answeredHere(point, chatId),
		(point) => !open.has(point.id),
		asked,
	);
	return topics.length < 2 ? null : { topics, ...sittingProgress(test, chatId), unit: "questions" };
}

/** Counts topics: an AP sitting has no fixed number of questions. */
export function apSessionTopics(
	course: Pick<ApCourseRecord, "sections" | "planConfirmed">,
	sitting: ApSitting,
	chatId: string,
	asked: AskedTopic | null,
): SessionTopics | null {
	if (!course.planConfirmed) return null;
	const open = new Set(scopedQueue(course, sitting.scope, chatId).map((entry) => entry.pointId));
	// A topic picked on its own is always in the queue, so its status decides.
	const settled = (point: TestPoint) =>
		answeredHere(point, chatId) && (point.status === "solid" || point.items.every((item) => item.status === "solid" || item.fixedIn === chatId));
	const topics = rows(
		course.sections,
		(point) => open.has(point.id) || (answeredHere(point, chatId) && topicInScope(course, sitting.scope, point.id)),
		settled,
		asked,
	);
	if (topics.length < 2) return null;
	const ids = new Set(topics.map((topic) => topic.id));
	const done = course.sections.flatMap((section) => section.points).filter((point) => ids.has(point.id) && settled(point)).length;
	return { topics, done, total: topics.length, unit: "topics" };
}
