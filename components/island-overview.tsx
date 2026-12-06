"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";

import { islandMeta, packIslands, type Island } from "./islands.ts";

/**
 * The home map's overview (owner, 2026-12-06): one soft bubble per island,
 * packed with the most recently studied in the middle. No dots or lines
 * here — clicking a bubble opens that island on the map. While searching,
 * islands with matches show their count and the rest fade back.
 */

/** Bubble tint and ink per theme, from the region hue (null = neutral). */
function bubbleColors(hue: number | null, mode: "dark" | "light") {
	if (hue === null) {
		return mode === "light"
			? { fill: "hsla(40, 10%, 50%, 0.08)", border: "hsla(40, 10%, 40%, 0.22)", ink: "hsla(40, 8%, 30%, 0.95)" }
			: { fill: "hsla(220, 10%, 70%, 0.07)", border: "hsla(220, 10%, 75%, 0.2)", ink: "hsla(220, 12%, 82%, 0.9)" };
	}
	return mode === "light"
		? { fill: `hsla(${hue}, 55%, 50%, 0.10)`, border: `hsla(${hue}, 45%, 40%, 0.28)`, ink: `hsla(${hue}, 60%, 26%, 0.95)` }
		: { fill: `hsla(${hue}, 50%, 60%, 0.12)`, border: `hsla(${hue}, 45%, 70%, 0.3)`, ink: `hsla(${hue}, 55%, 82%, 0.92)` };
}

export function IslandOverview({
	islands,
	matches,
	mode,
	onOpen,
}: {
	islands: Island[];
	/** Search matches per island id; null when not searching. */
	matches: ReadonlyMap<string, number> | null;
	mode: "dark" | "light";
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
				const colors = bubbleColors(island.hue, mode);
				const count = matches?.get(island.id) ?? 0;
				const faded = matches !== null && count === 0;
				// Text scales with the bubble but never below a readable size.
				const nameSize = Math.max(12, Math.min(16, r / 6.2));
				const metaSize = Math.max(10, Math.min(12, r / 6.5));
				return (
					<button
						key={island.id}
						type="button"
						data-testid={`island-${island.id}`}
						aria-label={`Open ${island.name}, ${islandMeta(island)}`}
						// A bubble with no matches would open onto an empty map.
						disabled={faded}
						onClick={() => onOpen(island.id)}
						className="lh-no-drag absolute flex cursor-pointer flex-col items-center justify-center rounded-full border text-center transition-[transform,opacity,background-color] duration-200 enabled:hover:scale-[1.04] disabled:cursor-default focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
						style={{
							left: x - r,
							top: y - r,
							width: 2 * r,
							height: 2 * r,
							backgroundColor: colors.fill,
							borderColor: colors.border,
							opacity: faded ? 0.35 : 1,
							padding: r * 0.16,
						}}
					>
						<span
							className="line-clamp-3 font-medium leading-snug"
							style={{ color: colors.ink, fontSize: nameSize }}
						>
							{island.name}
						</span>
						<span className="mt-1 tabular-nums text-muted-foreground" style={{ fontSize: metaSize }}>
							{islandMeta(island)}
						</span>
						{matches !== null && count > 0 && (
							<span
								data-testid="island-matches"
								className="mt-1.5 rounded-full bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground"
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
