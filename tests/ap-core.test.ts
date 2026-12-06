/**
 * Unit tests — AP core (pure logic, no fs, no server).
 *
 * The course record's document manifest, a sitting's scope and label, and the
 * scoped question queue live in src/core/ap.ts; later tasks (store, tools, UI)
 * import these.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	AP_ADDED_TOPIC_SOURCE,
	fillAddedTopicSources,
	isCollegeBoardUrl,
	parseApSitting,
	scopedQueue,
	sittingLabel,
	sittingScopeProblem,
	topicInScope,
	type ApCourseRecord,
} from "../src/core/ap.ts";
import { nextQueue, type PlanDraftSection, type PointStatus } from "../src/core/test-prep.ts";

const course: ApCourseRecord = {
	id: "apcalc",
	title: "AP Calculus BC",
	createdAt: "2026-11-13T00:00:00.000Z",
	updatedAt: "2026-11-13T00:00:00.000Z",
	planConfirmed: true,
	sections: [
		{
			id: "u1",
			title: "Unit 1 Limits",
			points: [
				{
					id: "t11",
					text: "1.1 Limits intro",
					source: "CED p. 1",
					items: [{ id: "t11-1", text: "1.1 Limits intro", status: "unchecked", history: [] }],
					status: "unchecked",
					history: [],
				},
				{
					id: "t12",
					text: "1.2 Limits at infinity",
					source: "CED p. 2",
					items: [{ id: "t12-1", text: "1.2 Limits at infinity", status: "unchecked", history: [] }],
					status: "unchecked",
					history: [],
				},
			],
		},
		{
			id: "u2",
			title: "Unit 2 Derivatives",
			points: [
				{
					id: "t21",
					text: "2.1 Definition of derivative",
					source: "CED p. 3",
					items: [{ id: "t21-1", text: "2.1 Definition of derivative", status: "unchecked", history: [] }],
					status: "unchecked",
					history: [],
				},
			],
		},
	],
	documents: [],
	version: 1,
};

/** A copy of the fixture with one topic's single item status (and fixedIn) set. */
function withStatus(
	fixture: ApCourseRecord,
	topicId: string,
	status: PointStatus,
	fixedIn?: string,
): ApCourseRecord {
	return {
		...fixture,
		sections: fixture.sections.map((section) => ({
			...section,
			points: section.points.map((point) =>
				point.id === topicId
					? {
							...point,
							items: point.items.map((entry) => ({
								...entry,
								status,
								...(fixedIn === undefined ? {} : { fixedIn }),
							})),
							status,
						}
					: point,
			),
		})),
	};
}

describe("AP core", () => {
	it("isCollegeBoardUrl accepts https College Board hosts only", () => {
		assert.equal(isCollegeBoardUrl("https://apcentral.collegeboard.org/media/pdf/ap-calculus-ab-and-bc-course-and-exam-description.pdf"), true);
		assert.equal(isCollegeBoardUrl("https://collegeboard.org/x.pdf"), true);
		assert.equal(isCollegeBoardUrl("http://apcentral.collegeboard.org/x.pdf"), false);
		assert.equal(isCollegeBoardUrl("https://collegeboard.org.evil.com/x.pdf"), false);
		assert.equal(isCollegeBoardUrl("https://evilcollegeboard.org/x.pdf"), false);
		assert.equal(isCollegeBoardUrl("not a url"), false);
	});

	it("parseApSitting accepts the three scopes and three kinds, rejects the rest", () => {
		assert.deepEqual(parseApSitting({ scope: { type: "weak" }, kind: "mcq" }), { scope: { type: "weak" }, kind: "mcq" });
		assert.deepEqual(parseApSitting({ scope: { type: "unit", unitId: "u1" }, kind: "mixed" }), { scope: { type: "unit", unitId: "u1" }, kind: "mixed" });
		assert.deepEqual(parseApSitting({ scope: { type: "topic", topicId: "t11" }, kind: "frq" }), { scope: { type: "topic", topicId: "t11" }, kind: "frq" });
		for (const bad of [null, {}, { scope: { type: "unit" }, kind: "mcq" }, { scope: { type: "weak" }, kind: "essay" }, { scope: { type: "topic", topicId: "" }, kind: "mcq" }]) {
			assert.equal(parseApSitting(bad), null);
		}
	});

	it("sittingScopeProblem names a missing unit or topic", () => {
		assert.equal(sittingScopeProblem(course, { type: "weak" }), null);
		assert.equal(sittingScopeProblem(course, { type: "unit", unitId: "u1" }), null);
		assert.match(sittingScopeProblem(course, { type: "unit", unitId: "gone" })!, /unit .* no longer in the course/);
		assert.match(sittingScopeProblem(course, { type: "topic", topicId: "gone" })!, /topic .* no longer in the course/);
	});

	it("scopedQueue: weak = the shared queue; unit = that unit's entries in the same order", () => {
		assert.deepEqual(scopedQueue(course, { type: "weak" }, "c1"), nextQueue(course, "c1"));
		const unit = scopedQueue(course, { type: "unit", unitId: "u1" }, "c1");
		assert.deepEqual(unit.map((e) => e.pointId), nextQueue(course, "c1").map((e) => e.pointId).filter((id) => id === "t11" || id === "t12"));
	});

	it("scopedQueue: a single topic is always asked, solid or not", () => {
		const solid = withStatus(course, "t11", "solid");
		assert.deepEqual(scopedQueue(solid, { type: "topic", topicId: "t11" }, "c1"), [{ pointId: "t11", reason: "review" }]);
		const gap = withStatus(course, "t11", "gap");
		assert.deepEqual(scopedQueue(gap, { type: "topic", topicId: "t11" }, "c1"), [{ pointId: "t11", reason: "gap" }]);
	});

	it("scopedQueue: a topic re-checked in this same chat is still offered in a single-topic sitting", () => {
		const fixedHere = withStatus(course, "t11", "fixed-recheck", "c1");
		assert.deepEqual(scopedQueue(fixedHere, { type: "topic", topicId: "t11" }, "c1"), [{ pointId: "t11", reason: "review" }]);
	});

	it("scopedQueue: a scope that no longer exists yields an empty queue", () => {
		assert.deepEqual(scopedQueue(course, { type: "topic", topicId: "gone" }, "c1"), []);
		assert.deepEqual(scopedQueue(course, { type: "unit", unitId: "gone" }, "c1"), []);
	});

	it("topicInScope follows the scope", () => {
		assert.equal(topicInScope(course, { type: "weak" }, "t21"), true);
		assert.equal(topicInScope(course, { type: "unit", unitId: "u1" }, "t21"), false);
		assert.equal(topicInScope(course, { type: "topic", topicId: "t11" }, "t12"), false);
		assert.equal(topicInScope(course, { type: "weak" }, "gone"), false);
	});

	it("sittingLabel reads as a session title", () => {
		assert.equal(sittingLabel(course, { scope: { type: "unit", unitId: "u1" }, kind: "mcq" }), "AP Calculus BC · Unit 1 Limits · multiple-choice");
		assert.equal(sittingLabel(course, { scope: { type: "weak" }, kind: "mixed" }), "AP Calculus BC · weak topics · mixed");
		assert.equal(sittingLabel(course, { scope: { type: "topic", topicId: "t11" }, kind: "frq" }), "AP Calculus BC · 1.1 Limits intro · free-response");
	});
});

describe("fillAddedTopicSources — a learner-added topic gets a fixed source", () => {
	it("fills a new topic's blank source, keeps a supplied source, and never alters a topic with an id", () => {
		const draft: PlanDraftSection[] = [
			{
				id: "u1",
				title: "Unit 1 Limits",
				points: [
					{ id: "t1", text: "Existing topic", source: "p. 5", items: [{ text: "Existing topic" }] },
					{ id: "t2", text: "Existing topic with a blank source", source: "", items: [{ text: "Existing topic with a blank source" }] },
					{ text: "Added topic", source: "", items: [{ text: "Added topic" }] },
					{ text: "Added topic with whitespace", source: "   ", items: [{ text: "Added topic with whitespace" }] },
					{ text: "Added topic with a source", source: "p. 9", items: [{ text: "Added topic with a source" }] },
				],
			},
		];

		const filled = fillAddedTopicSources(draft);
		const points = filled[0]!.points;

		assert.equal(points[0]!.source, "p. 5", "an existing topic keeps its source");
		assert.equal(points[1]!.source, "", "an existing topic is never altered, even with a blank source");
		assert.equal(points[2]!.source, AP_ADDED_TOPIC_SOURCE, "a new topic with no source gets the fixed source");
		assert.equal(points[3]!.source, AP_ADDED_TOPIC_SOURCE, "whitespace counts as no source");
		assert.equal(points[4]!.source, "p. 9", "a new topic with a source keeps it");
		assert.deepEqual(points[0], {
			id: "t1",
			text: "Existing topic",
			source: "p. 5",
			items: [{ text: "Existing topic" }],
		});
		assert.equal(points[2]!.id, undefined, "a new topic stays new");

		assert.deepEqual(
			draft[0]!.points[2],
			{ text: "Added topic", source: "", items: [{ text: "Added topic" }] },
			"the input draft is not mutated",
		);
		assert.notEqual(filled, draft, "the result is a copy");
	});
});