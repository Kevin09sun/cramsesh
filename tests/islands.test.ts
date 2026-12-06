/**
 * Home-map islands (owner, 2026-12-06): the overview's bubbles. Pure
 * cluster → island mapping, the one-line summary, and the packing that
 * must never overlap.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildIslands, islandMeta, LOOSE_ISLAND_ID, packIslands } from "../components/islands.ts";
import type { Cluster } from "../src/core/index.ts";

const cluster = (id: string, label: string | null, members: string[], over: Partial<Cluster> = {}): Cluster => ({
	id,
	label,
	members,
	readiness: null,
	lastActive: null,
	...over,
});
const nodes = (...ids: string[]) => ids.map((id) => ({ id }));

describe("buildIslands", () => {
	it("one island per labelled region, most recently studied first, unknown dates last", () => {
		const islands = buildIslands({
			nodes: nodes("a1", "a2", "a3", "b1", "b2", "b3", "c1", "c2", "c3") as never,
			clusters: [
				cluster("old", "Old", ["a1", "a2", "a3"], { lastActive: "2026-11-01T00:00:00.000Z" }),
				cluster("none", "No date", ["c1", "c2", "c3"]),
				cluster("new", "New", ["b1", "b2", "b3"], { lastActive: "2026-12-01T00:00:00.000Z" }),
			],
		});
		assert.deepEqual(
			islands.map((island) => island.name),
			["New", "Old", "No date"],
		);
	});

	it("ideas count propositions only; implication junctions are not ideas", () => {
		const [island] = buildIslands({
			nodes: nodes("a", "b", "c", "arg_1") as never,
			clusters: [cluster("s", "Session", ["a", "b", "c", "arg_1"])],
		});
		assert.equal(island!.ideas, 3);
		assert.equal(island!.members.has("arg_1"), true, "junctions still draw on the island");
	});

	it("unclaimed ideas and unlabelled regions gather into one Other notes island, last", () => {
		const islands = buildIslands({
			nodes: nodes("a1", "a2", "a3", "x", "y", "g1", "g2", "g3") as never,
			clusters: [cluster("s", "Session", ["a1", "a2", "a3"]), cluster("gone", null, ["g1", "g2", "g3"])],
		});
		const loose = islands.at(-1)!;
		assert.equal(loose.id, LOOSE_ISLAND_ID);
		assert.equal(loose.name, "Other notes");
		assert.deepEqual([...loose.members].sort(), ["g1", "g2", "g3", "x", "y"]);
		assert.equal(loose.ideas, 5);
		assert.equal(loose.hue, null, "Other notes is neutral");
	});

	it("no Other notes island when every idea belongs to a region", () => {
		const islands = buildIslands({ nodes: nodes("a", "b", "c") as never, clusters: [cluster("s", "S", ["a", "b", "c"])] });
		assert.equal(islands.length, 1);
	});
});

describe("islandMeta", () => {
	it("shows ideas, and readiness only for tests and courses", () => {
		assert.equal(islandMeta({ ideas: 1, readiness: null }), "1 idea");
		assert.equal(islandMeta({ ideas: 12, readiness: { solid: 0, total: 140 } }), "12 ideas · 0% ready");
		assert.equal(islandMeta({ ideas: 4, readiness: { solid: 199, total: 200 } }), "4 ideas · 99% ready", "never rounds up to a perfect score");
		assert.equal(islandMeta({ ideas: 4, readiness: { solid: 9, total: 9 } }), "4 ideas · 100% ready");
		assert.equal(islandMeta({ ideas: 4, readiness: { solid: 0, total: 0 } }), "4 ideas", "an empty plan shows no percentage");
	});
});

describe("packIslands", () => {
	const islands = buildIslands({
		nodes: nodes(...Array.from({ length: 60 }, (_, i) => `n${i}`)) as never,
		clusters: Array.from({ length: 12 }, (_, i) =>
			cluster(`c${i}`, `Island ${i}`, Array.from({ length: 3 + (i % 4) }, (_, j) => `n${i * 5 + j}`), {
				lastActive: `2026-12-${String(12 - i).padStart(2, "0")}T00:00:00.000Z`,
			}),
		),
	});

	it("never overlaps and stays inside the box", () => {
		const width = 900;
		const height = 700;
		const placed = packIslands(islands, width, height, 16);
		assert.equal(placed.length, islands.length);
		for (const p of placed) {
			assert.ok(p.x - p.r >= 15.9 && p.x + p.r <= width - 15.9, `${p.island.name} fits horizontally`);
			assert.ok(p.y - p.r >= 15.9 && p.y + p.r <= height - 15.9, `${p.island.name} fits vertically`);
		}
		for (let i = 0; i < placed.length; i++) {
			for (let j = i + 1; j < placed.length; j++) {
				const a = placed[i]!;
				const b = placed[j]!;
				assert.ok(Math.hypot(a.x - b.x, a.y - b.y) >= a.r + b.r, `${a.island.name} and ${b.island.name} do not overlap`);
			}
		}
	});

	it("the most recently studied island is one of the two nearest the middle (packing starts with a pair)", () => {
		const placed = packIslands(islands, 900, 700, 16);
		const distance = (p: { x: number; y: number }) => Math.hypot(p.x - 450, p.y - 350);
		const nearest = [...placed].sort((a, b) => distance(a) - distance(b)).slice(0, 2).map((p) => p.island.name);
		assert.ok(nearest.includes("Island 0"), `nearest: ${nearest.join(", ")}`);
	});

	it("bigger islands get bigger bubbles", () => {
		const placed = packIslands(islands, 2000, 2000, 16);
		const small = placed.find((p) => p.island.ideas === 3)!;
		const big = placed.find((p) => p.island.ideas === 6)!;
		assert.ok(big.r > small.r);
	});

	it("an empty or unsized box places nothing", () => {
		assert.deepEqual(packIslands([], 800, 600, 16), []);
		assert.deepEqual(packIslands(islands, 0, 600, 16), []);
	});
});
