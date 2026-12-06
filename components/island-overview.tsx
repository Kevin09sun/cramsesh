"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";

import { islandMeta, packIslands, type Island } from "./islands.ts";

/**
 * The home map's overview (owner, 2026-12-06): one disc per island,
 * packed with the most recently studied in the middle. No dots or lines
 * here — clicking a disc opens that island on the map. While searching,
 * islands with matches show their count and the rest fade back.
 *
 * Paper, not pastel (redesign 2026-12-06): the discs are plain card
 * surfaces with a hairline edge — the island's size and name carry its
 * identity, not a translucent hue wash.
 */

export function IslandOverview({
	islands,
	matches,
	onOpen,
}: {
	islands: Island[];
	/** Search matches per island id; null when not searching. */
	matches: ReadonlyMap<string, number> | null;
	onOpen: (id: string) => void;
}) {
	const boxRef = useRef<HTMLDivElement | null>(null);
	const [size, setSize] = useState({ width: 0, height: 0 });
	useLayoutEffect(() => {
		const box = boxRef.current;
		if (!box) return;
		const measure = () => setSize({ width: box.clientWidth, height: box.clientHeight });
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(box);
		return () => observer.disconnect();
	}, []);
	const placed = useMemo(() => packIslands(islands, size.width, size.height, 16), [islands, size]);

	return (
		<div ref={boxRef} data-testid="island-overview" className="absolute inset-x-0 top-14 bottom-36">
			{placed.map(({ island, x, y, r }) => {
				const count = matches?.get(island.id) ?? 0;
				const faded = matches !== null && count === 0;
				// Text scales with the disc but never below a readable size.
				const nameSize = Math.max(13, Math.min(17, r / 6.2));
				const metaSize = Math.max(11, Math.min(12.5, r / 6.5));
				return (
					<button
						key={island.id}
						type="button"
						data-testid={`island-${island.id}`}
						aria-label={`Open ${island.name}, ${islandMeta(island)}`}
						// A disc with no matches would open onto an empty map.
						disabled={faded}
						onClick={() => onOpen(island.id)}
						className="lh-no-drag absolute flex cursor-pointer flex-col items-center justify-center rounded-full border border-border bg-card text-center transition-[background-color,border-color,opacity] duration-150 enabled:hover:border-foreground/40 enabled:hover:bg-accent disabled:cursor-default focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
						style={{
							left: x - r,
							top: y - r,
							width: 2 * r,
							height: 2 * r,
							opacity: faded ? 0.4 : 1,
							padding: r * 0.16,
						}}
					>
						<span
							className="line-clamp-3 font-medium leading-snug text-foreground"
							style={{ fontSize: nameSize }}
						>
							{island.name}
						</span>
						<span className="mt-1 tabular-nums text-muted-foreground" style={{ fontSize: metaSize }}>
							{islandMeta(island)}
						</span>
						{matches !== null && count > 0 && (
							<span
								data-testid="island-matches"
								className="mt-1.5 rounded-sm bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground"
							>
								{count} {count === 1 ? "match" : "matches"}
							</span>
						)}
					</button>
				);
			})}
		</div>
	);
}
