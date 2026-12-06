/**
 * Home-map ISLANDS (owner, 2026-12-06): the zoomed-out home is a calm set
 * of bubbles, one per study region (test, AP course, session or notes
 * file), instead of every idea drawn at once. Pure: the snapshot's
 * clusters in, islands out — the overview packs them, the map shows one
 * island's members at a time.
 *
 * A labelled cluster is an island. Everything else — sessions too small
 * for a region (< 3 ideas), regions whose session is gone (no label), and
 * stray notes — is gathered into ONE "Other notes" island so nothing is
 * scattered and nothing disappears.
 */

import { packEnclose, packSiblings } from "d3-hierarchy";
import type { GraphSnapshot } from "@/src/core";
import { clusterHue } from "./cluster-geometry.ts";
import { isImpNodeId } from "./graph-canvas.ts";

export const LOOSE_ISLAND_ID = "loose";

export interface Island {
	id: string;
	name: string;
	/** Propositions on the island (implication junctions are not ideas). */
	ideas: number;
	/** Test / AP course readiness (items); null for other regions. */
	readiness: { solid: number; total: number } | null;
	/** When it was last studied (ISO); null when unknown. */
	lastActive: string | null;
	/** Region hue; null for the neutral Other notes island. */
	hue: number | null;
	/** Every node id drawn on the island (propositions + junctions). */
	members: ReadonlySet<string>;
}

/** Islands in overview order: most recently studied first, unknown last,
 *  then by name; Other notes always last. */
export function buildIslands(snapshot: Pick<GraphSnapshot, "nodes" | "clusters">): Island[] {
	const islands: Island[] = [];
	const claimed = new Set<string>();
	for (const cluster of snapshot.clusters) {
		if (cluster.label === null) continue;
		const members = new Set(cluster.members);
		for (const id of members) claimed.add(id);
		islands.push({
			id: cluster.id,
			name: cluster.label,
			ideas: cluster.members.filter((id) => !isImpNodeId(id)).length,
			readiness: cluster.readiness,
			lastActive: cluster.lastActive,
			hue: clusterHue(cluster.id),
			members,
		});
	}
	islands.sort(
		(a, b) =>
			(b.lastActive ?? "").localeCompare(a.lastActive ?? "") || a.name.localeCompare(b.name),
	);

	const loose = new Set(snapshot.nodes.map((node) => node.id).filter((id) => !claimed.has(id)));
	const looseIdeas = [...loose].filter((id) => !isImpNodeId(id)).length;
	if (looseIdeas > 0) {
		islands.push({
			id: LOOSE_ISLAND_ID,
			name: "Other notes",
			ideas: looseIdeas,
			readiness: null,
			lastActive: null,
			hue: null,
			members: loose,
		});
	}
	return islands;
}

/** The overview's one-line summary under an island's name. */
export function islandMeta(island: Pick<Island, "ideas" | "readiness">): string {
	const ideas = `${island.ideas} ${island.ideas === 1 ? "idea" : "ideas"}`;
	if (!island.readiness || island.readiness.total === 0) return ideas;
	const { solid, total } = island.readiness;
	const percent = solid === total ? 100 : Math.floor((solid * 100) / total);
	return `${ideas} · ${percent}% ready`;
}

export interface PlacedIsland {
	island: Island;
	/** Centre and radius in container px. */
	x: number;
	y: number;
	r: number;
}

/** Smallest and largest bubble radius before fitting (px): the smallest
 *  still holds a two-line name; growth is by area (√ideas). */
const MIN_R = 66;
const MAX_R = 118;
/** Gap between bubbles (px, before fitting). */
const GAP = 14;

/**
 * Pack islands into the container: bubble area grows with ideas, the
 * first island (most recent) sits in the middle and the rest spiral out
 * around it, never overlapping. The whole pack is scaled to fit inside
 * `padding`, and never scaled up past its natural size.
 */
export function packIslands(islands: Island[], width: number, height: number, padding: number): PlacedIsland[] {
	if (islands.length === 0 || width <= 0 || height <= 0) return [];
	const maxIdeas = Math.max(...islands.map((island) => island.ideas), 1);
	const circles = islands.map((island) => ({
		island,
		x: 0,
		y: 0,
		r: MIN_R + (MAX_R - MIN_R) * Math.sqrt(island.ideas / maxIdeas) + GAP / 2,
	}));
	packSiblings(circles);
	const enclosing = packEnclose(circles);
	const available = Math.max(Math.min(width - 2 * padding, height - 2 * padding), 1);
	const scale = Math.min(1, available / (2 * enclosing.r));
	return circles.map((circle) => ({
		island: circle.island,
		x: width / 2 + (circle.x - enclosing.x) * scale,
		y: height / 2 + (circle.y - enclosing.y) * scale,
		r: (circle.r - GAP / 2) * scale,
	}));
}
