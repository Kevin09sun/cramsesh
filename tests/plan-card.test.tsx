import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { lessonPlan, PlanCard, planCount } from "../components/plan-card.tsx";
import { blockLayout, edgePathD, type LayoutNode, type PopupMessage } from "../components/plan-block.tsx";
import type { PlanTree } from "../src/core/contracts.ts";
import { apSessionTopics, askedTopic, rollUpPoint, testSessionTopics, type PointStatus } from "../src/core/index.ts";

// The plan card: a lesson's live map, or a practice session's topics.

const CHAIN: PlanTree = {
	nodes: [
		{ id: "a", title: "Alpha" },
		{ id: "b", title: "Beta" },
		{ id: "c", title: "Gamma" },
	],
	edges: [
		{ from: "a", to: "b" },
		{ from: "b", to: "c" },
	],
	version: 1,
};

/** A transcript with a successful plan_init (carrying `tree`) and
 *  optionally a tagged quiz call. */
function transcript(tree: PlanTree, taggedNodeId?: string): PopupMessage[] {
	return [
		{ id: "m1", role: "user", parts: [] } as never,
		{
			id: "m2",
			role: "assistant",
			parts: [{ type: "tool-plan_init", state: "output-available", output: { ok: true, tree } }],
		} as never,
		...(taggedNodeId
			? [
					{
						id: "m3",
						role: "assistant",
						parts: [{ type: "tool-quiz", state: "input-available", input: { nodeId: taggedNodeId } }],
					} as never,
				]
			: []),
	];
}

const card = (messages: PopupMessage[]) => {
	const plan = lessonPlan(messages as never)!;
	return renderToStaticMarkup(<PlanCard plan={plan} onOpenPlan={() => {}} onShrink={() => {}} />);
};

describe("a lesson's plan card", () => {
	it("no plan yet: no card", () => {
		assert.equal(lessonPlan([]), null);
		assert.equal(lessonPlan(transcript({ nodes: [], edges: [], version: 0 }) as never), null);
	});

	it("before the first check it names the first idea and claims no progress", () => {
		const html = card(transcript(CHAIN));
		assert.ok(html.includes("3 ideas"));
		assert.ok(/First<\/span><span[^>]*>Alpha/.test(html));
	});

	it("shows the idea being worked on, its place in the plan, and the whole map", () => {
		const messages = [...transcript(CHAIN, "a"), { id: "m4", role: "assistant", parts: [{ type: "tool-quiz", state: "input-available", input: { nodeId: "b" } }] } as never];
		const html = card(messages);
		assert.ok(html.includes("Idea 2 of 3"));
		assert.ok(/Now<\/span><span[^>]*>Beta/.test(html));
		assert.ok(html.includes('data-testid="plan-node-b" data-status="current"'));
		assert.ok(html.includes('data-testid="plan-node-a" data-status="visited"'));
		assert.ok(!html.includes("<text"), "no unreadable titles in the small map");
		const layout = blockLayout(CHAIN.nodes, CHAIN.edges);
		const pad = 8;
		assert.ok(html.includes(`viewBox="${-pad} ${-pad} ${layout.width + 2 * pad} ${layout.height + 2 * pad}"`));
	});

	it("the last idea reads as the last, not as one short", () => {
		const messages = ["a", "b", "c"].map((nodeId, i) => ({ id: `q${i}`, role: "assistant", parts: [{ type: "tool-quiz", state: "output-available", input: { nodeId } }] }) as never);
		assert.equal(planCount(lessonPlan([...transcript(CHAIN), ...messages] as never)!), "Idea 3 of 3");
	});
});

describe("a practice session's plan card", () => {
	const item = (id: string, status: PointStatus, chatId?: string) => ({ id, text: id, status, history: chatId ? [{ chatId, result: "correct" as const, at: "2026-12-27T00:00:00Z" }] : [], ...(status === "fixed-recheck" ? { fixedIn: chatId } : {}) });
	const point = (id: string, status: PointStatus, chatId?: string) => rollUpPoint({ id, text: `Topic ${id}`, source: "s", items: [item(`${id}-i`, status, chatId)], status, history: [] });
	const record = { planConfirmed: true, sections: [
		{ id: "u1", title: "Unit 1", points: [point("a", "solid", "here"), point("b", "unchecked"), point("old", "solid", "another")] },
		{ id: "u2", title: "Unit 2", points: [point("c", "gap", "another")] },
	] };
	const asked = (tool: string, input: object, state = "input-available") => [{ parts: [{ type: `tool-${tool}`, state, input }] }];

	it("test prep: this session's topics, done and current, counted in questions", () => {
		const list = testSessionTopics(record, "here", askedTopic(asked("check_point", { pointId: "b" })))!;
		assert.deepEqual(list.topics.map((t) => [t.id, t.state]), [["a", "done"], ["b", "current"], ["c", "upcoming"]]);
		assert.deepEqual([list.done, list.total, list.unit], [1, 3, "questions"]);
	});

	it("a topic answered for good stops being the current one", () => {
		const list = testSessionTopics(record, "here", askedTopic(asked("check_point", { pointId: "a" }, "output-available")))!;
		assert.equal(list.topics[0]!.state, "done");
	});

	it("AP: only the sitting's scope", () => {
		const unit = apSessionTopics(record, { scope: { type: "unit", unitId: "u1" }, kind: "mcq" }, "here", askedTopic(asked("ap_mcq", { topicId: "b" })))!;
		assert.deepEqual(unit.topics.map((t) => [t.id, t.state]), [["a", "done"], ["b", "current"]]);
		assert.deepEqual([unit.done, unit.total, unit.unit], [1, 2, "topics"]);
	});

	it("no card for a single topic or before the plan is confirmed", () => {
		assert.equal(apSessionTopics(record, { scope: { type: "topic", topicId: "b" }, kind: "mcq" }, "here", null), null);
		assert.equal(testSessionTopics({ ...record, planConfirmed: false }, "here", null), null);
	});

	it("lists the topics under their units", () => {
		const html = renderToStaticMarkup(<PlanCard plan={{ kind: "topics", ...testSessionTopics(record, "here", null)! }} onOpenPlan={() => {}} onShrink={() => {}} />);
		for (const text of ["1 of 3 questions", "Unit 1", "Unit 2", "Topic b"]) assert.ok(html.includes(text), text);
	});
});

// ─── The canvas must cover the arrows (owner, 2026-10-10) ────────────────────
// The owner's REAL linear-algebra plan (chat_mv19m6xe, plan_init's mermaid
// parsed to nodes/edges — golden fixtures use real data, owner ruling
// 2026-10-10): a cross-column edge's bezier control points reached x=776
// while dagre's node-extent width was 754 — 14px of arrow clipped at the
// viewBox edge (the Hume plan cut 20px the same way).
const LINEAR_ALGEBRA_NODES: LayoutNode[] = [
{ id: "vector-space-axioms", title: "What a vector space is" },
	{ id: "span-basis-dimension", title: "Span, basis, dimension" },
	{ id: "matrix-as-map", title: "Matrices as maps" },
	{ id: "elimination-rank", title: "Elimination exposes rank" },
	{ id: "determinant-volume", title: "Det as volume scaling" },
	{ id: "orthogonality-complements", title: "Orthogonality and complements" },
	{ id: "projection-theorem", title: "The projection theorem" },
	{ id: "transpose-adjoint", title: "The transpose as bridge" },
	{ id: "normal-equations", title: "Least squares, normal equations" },
	{ id: "eigen-diagonalization", title: "Eigenvectors as coordinates" },
	{ id: "spectral-theorem", title: "The spectral theorem" },
	{ id: "pca-synthesis", title: "Goal: PCA and least-squares derivations" }
];
const LINEAR_ALGEBRA_EDGES: ReadonlyArray<{ from: string; to: string }> = [
{ from: "span-basis-dimension", to: "matrix-as-map" },
	{ from: "matrix-as-map", to: "elimination-rank" },
	{ from: "matrix-as-map", to: "determinant-volume" },
	{ from: "matrix-as-map", to: "orthogonality-complements" },
	{ from: "span-basis-dimension", to: "orthogonality-complements" },
	{ from: "orthogonality-complements", to: "projection-theorem" },
	{ from: "orthogonality-complements", to: "transpose-adjoint" },
	{ from: "matrix-as-map", to: "transpose-adjoint" },
	{ from: "projection-theorem", to: "normal-equations" },
	{ from: "transpose-adjoint", to: "normal-equations" },
	{ from: "matrix-as-map", to: "normal-equations" },
	{ from: "determinant-volume", to: "eigen-diagonalization" },
	{ from: "matrix-as-map", to: "eigen-diagonalization" },
	{ from: "span-basis-dimension", to: "eigen-diagonalization" },
	{ from: "eigen-diagonalization", to: "spectral-theorem" },
	{ from: "transpose-adjoint", to: "spectral-theorem" },
	{ from: "orthogonality-complements", to: "spectral-theorem" },
	{ from: "spectral-theorem", to: "pca-synthesis" },
	{ from: "normal-equations", to: "pca-synthesis" }
];

describe("blockLayout ink extent", () => {
	it("covers every edge path's control points — arrows never clip (owner, 2026-10-10)", () => {
		const L = blockLayout(LINEAR_ALGEBRA_NODES, LINEAR_ALGEBRA_EDGES);
		// The viewBox extent must reach the furthest control point of
		// every drawn edge (a bezier never leaves its control-point hull).
		let ctrlMaxX = -Infinity;
		for (const e of LINEAR_ALGEBRA_EDGES) {
			const pts = L.edgePts.get(`${e.from}->${e.to}`);
			if (!pts) continue;
			const target = {
				x: L.x.get(e.to)!,
				y: L.y.get(e.to)!,
				w: L.nodeW.get(e.to)!,
				h: L.nodeH.get(e.to)!,
			};
			const nums = edgePathD(pts, target).match(/-?\d+(?:\.\d+)?/g) ?? [];
			for (let i = 0; i + 1 < nums.length; i += 2)
				ctrlMaxX = Math.max(ctrlMaxX, parseFloat(nums[i]!));
		}
		assert.ok(ctrlMaxX > -Infinity, "the fixture has edges");
		assert.ok(
			ctrlMaxX <= (L.originX ?? 0) + L.width + 0.5,
			`control point ${ctrlMaxX} exceeds the canvas right edge ${(L.originX ?? 0) + L.width}`,
		);
	});

	it("the real plan's overhang actually EXTENDS the canvas past the node extent", () => {
		const L = blockLayout(LINEAR_ALGEBRA_NODES, LINEAR_ALGEBRA_EDGES);
		let nodeMaxX = -Infinity;
		for (const n of LINEAR_ALGEBRA_NODES)
			nodeMaxX = Math.max(nodeMaxX, (L.x.get(n.id) ?? 0) + (L.nodeW.get(n.id) ?? 0));
		// Pre-fix dagre width was 754 with ink at 776 — width must stay ≥
		// ink, which here strictly exceeds the node extent.
		assert.ok(L.width > nodeMaxX + 1, `layout width ${L.width} should exceed node extent ${nodeMaxX}`);
	});
});
