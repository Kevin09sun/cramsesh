"use client";

import { Fragment, type PointerEvent, type ReactNode } from "react";
import type { LineEditor, Step } from "@/lib/calculator/editor";
import { show, type Grid, type Row, type Template } from "@/lib/calculator/parse";

/** A line as the calculator draws it: stacked fractions, raised exponents, and
 *  the cursor when it is being typed. */

export interface Typing { ed: LineEditor; /** What the cursor shows: ↑ after 2nd, A after ALPHA. */ mark: string; onPlace?: (path: Step[], i: number) => void }

const Cursor = ({ mark, insert }: { mark: string; insert: boolean }) => <span className={`ti-cursor end${insert ? " ins" : ""}`} data-cursor="">{mark}</span>;

export function RowView({ row, typing, path = [] }: { row: Row; typing?: Typing; path?: Step[] }): ReactNode {
	const ed = typing?.ed;
	const here = ed !== undefined && ed.path.length === path.length && ed.path.every((s, i) => s.at === path[i]!.at && s.slot === path[i]!.slot);
	const place = typing?.onPlace && ((event: PointerEvent, i: number) => {
		event.stopPropagation();
		const box = event.currentTarget.getBoundingClientRect();
		// The right half of a symbol means "after it".
		typing.onPlace!(path, event.clientX > box.left + box.width / 2 ? i + 1 : i);
	});
	if (row.length === 0) return here ? <Cursor mark={typing!.mark} insert={ed.insert} /> : path.length > 0 ? <span className="ti-slot" onPointerDown={place && ((e) => { e.stopPropagation(); typing!.onPlace!(path, 0); })} /> : null;
	return (
		<span className="ti-row">
			{row.map((node, i) => {
				const at = here && ed.i === i;
				if (typeof node === "string") {
					const text = show(node);
					if (at && !ed.insert) return <span key={i} className="ti-cursor" data-cursor="">{typing!.mark || text}</span>;
					return <span key={i} className={at ? "ti-cursor ins" : undefined} data-cursor={at ? "" : undefined} onPointerDown={place && ((e) => place(e, i))}>{text}</span>;
				}
				return <Fragment key={i}>{at && <Cursor mark={typing!.mark} insert />}<Stacked node={node} at={i} typing={typing} path={path} /></Fragment>;
			})}
			{here && ed.i >= row.length && <Cursor mark={typing!.mark} insert={ed.insert} />}
		</span>
	);
}

function Stacked({ node, at, typing, path }: { node: Template | Grid; at: number; typing?: Typing; path: Step[] }): ReactNode {
	if (node.t === "grid") return <span className="ti-grid" style={{ gridTemplateColumns: `repeat(${node.rows[0]!.length}, auto)` }}>{node.rows.flatMap((row, r) => row.map((cell, c) => <span key={`${r}-${c}`}><RowView row={cell} /></span>))}</span>;
	const slot = (i: number) => <RowView row={node.s[i]!} typing={typing} path={[...path, { at, slot: i }]} />;
	const frac = (a: number, b: number) => <span className="ti-frac"><span>{slot(a)}</span><span>{slot(b)}</span></span>;
	const radical = (i: number) => <span className="ti-root"><svg viewBox="0 0 10 20" preserveAspectRatio="none" aria-hidden><path d="M0 12 L3 11 L6 19 L10 0.8" fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" /></svg><span>{slot(i)}</span></span>;
	switch (node.t) {
		case "frac": return frac(0, 1);
		case "mixed": return <>{slot(0)}{frac(1, 2)}</>;
		case "pow": return <span className="ti-pow">{slot(0)}</span>;
		case "exp": return <>e<span className="ti-pow">{slot(0)}</span></>;
		case "ten": return <>10<span className="ti-pow">{slot(0)}</span></>;
		case "sqrt": return radical(0);
		case "root": return <><span className="ti-pow">{slot(0)}</span>{radical(1)}</>;
		case "abs": return <span className="ti-abs">{slot(0)}</span>;
		case "logb": return <>log<span className="ti-low">{slot(0)}</span>({slot(1)})</>;
		case "sum": return <><span className="ti-big"><span>{slot(2)}</span><b>Σ</b><span>{slot(0)}={slot(1)}</span></span>({slot(3)})</>;
		case "fnint": return <><span className="ti-big"><span>{slot(1)}</span><b>∫</b><span>{slot(0)}</span></span>({slot(2)})d{slot(3)}</>;
		case "nderiv": return <><span className="ti-frac"><span>d</span><span>d{slot(0)}</span></span>({slot(1)})|<span className="ti-low">{slot(0)}={slot(2)}</span></>;
	}
}
