"use client";

import { useLayoutEffect, useRef, type PointerEvent } from "react";
import { COLORS, GRAPH_H, GRAPH_W } from "@/lib/calculator/env";
import { xToPx, yToPx, type Curve, type PlotShape, type Point } from "@/lib/calculator/graph";
import type { Calculator } from "@/lib/calculator/machine";

/** The graph screen, drawn sharp at the display's own resolution. Everything
 *  is in the calculator's dots (265 × 165); the canvas is scaled to fit. */

const hex = (i: number) => COLORS[i]?.[1] ?? "#111";
const SWEEP_MS = 1400;

function trace(ctx: CanvasRenderingContext2D, pts: readonly Point[]): void {
	ctx.beginPath();
	pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
}
function grid(ctx: CanvasRenderingContext2D, calc: Calculator): void {
	const { env } = calc, { sys, format } = env.s;
	// Marks closer than two dots would only smear.
	const ticks = (min: number, max: number, scale: number, dots: number) => {
		const step = Math.abs(scale);
		if (!(step > 0) || (max - min) / step > dots / 2) return [];
		const first = Math.ceil(min / step - 1e-9), last = Math.floor(max / step + 1e-9);
		return Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => (first + i) * step);
	};
	const xs = ticks(sys.Xmin!, sys.Xmax!, sys.Xscl!, GRAPH_W).map((x) => xToPx(env, x)), ys = ticks(sys.Ymin!, sys.Ymax!, sys.Yscl!, GRAPH_H).map((y) => yToPx(env, y));
	const x0 = xToPx(env, 0), y0 = yToPx(env, 0);
	if (format.grid === "Line") {
		ctx.strokeStyle = "#d5d9df"; ctx.lineWidth = 0.5;
		for (const x of xs) { trace(ctx, [[x, 0], [x, GRAPH_H]]); ctx.stroke(); }
		for (const y of ys) { trace(ctx, [[0, y], [GRAPH_W, y]]); ctx.stroke(); }
	} else if (format.grid === "Dot") {
		ctx.fillStyle = "#93979e";
		for (const x of xs) for (const y of ys) ctx.fillRect(x - 0.4, y - 0.4, 0.8, 0.8);
	}
	if (format.axes) {
		ctx.strokeStyle = "#111"; ctx.lineWidth = 0.8;
		if (y0 >= 0 && y0 <= GRAPH_H) { trace(ctx, [[0, y0], [GRAPH_W, y0]]); ctx.stroke(); for (const x of xs) { trace(ctx, [[x, y0 - 1.8], [x, y0 + 1.8]]); ctx.stroke(); } }
		if (x0 >= 0 && x0 <= GRAPH_W) { trace(ctx, [[x0, 0], [x0, GRAPH_H]]); ctx.stroke(); for (const y of ys) { trace(ctx, [[x0 - 1.8, y], [x0 + 1.8, y]]); ctx.stroke(); } }
	}
	if (format.labels) {
		ctx.fillStyle = "#111"; ctx.font = "8px Arial, sans-serif";
		ctx.fillText("x", GRAPH_W - 7, Math.min(GRAPH_H - 4, Math.max(9, y0 - 4)));
		ctx.fillText("y", Math.min(GRAPH_W - 8, Math.max(3, x0 + 4)), 8);
	}
}
/** `part` (0–1) is how much is drawn so far, for the two moving styles. */
function curve(ctx: CanvasRenderingContext2D, c: Curve, part: number): void {
	ctx.strokeStyle = ctx.fillStyle = c.color;
	const thin = c.style === "thin" || c.style === "dotThin";
	ctx.lineWidth = thin ? 0.8 : 1.8;
	if (c.style === "above" || c.style === "below") {
		const edge = c.style === "above" ? 0 : GRAPH_H;
		ctx.globalAlpha = 0.22;
		for (const run of c.runs) { trace(ctx, [[run[0]![0], edge], ...run, [run.at(-1)![0], edge]]); ctx.fill(); }
		ctx.globalAlpha = 1;
	}
	if (c.style === "dotThick" || c.style === "dotThin") {
		const r = thin ? 0.6 : 1.2;
		for (const run of c.runs) {
			let [px, py] = [-99, -99];
			for (const [x, y] of run) if (Math.hypot(x - px, y - py) >= 3) { ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill(); [px, py] = [x, y]; }
		}
		return;
	}
	const moving = c.style === "path" || c.style === "animate";
	let left = moving ? Math.ceil(c.runs.reduce((n, r) => n + r.length, 0) * part) : Infinity;
	let head: Point | undefined;
	for (const run of c.runs) {
		const shown = run.slice(0, Math.min(run.length, left));
		left -= shown.length;
		if (shown.length === 0) break;
		head = shown.at(-1);
		if (c.style === "animate") continue;
		if (shown.length === 1) { ctx.fillRect(shown[0]![0] - 0.8, shown[0]![1] - 0.8, 1.6, 1.6); continue; }
		trace(ctx, shown); ctx.stroke();
	}
	if (moving && part < 1 && head) { ctx.beginPath(); ctx.arc(head[0], head[1], 3, 0, 7); ctx.fill(); }
}
function mark(ctx: CanvasRenderingContext2D, kind: PlotShape["mark"], x: number, y: number): void {
	if (kind === "·") { ctx.beginPath(); ctx.arc(x, y, 1.3, 0, 7); ctx.fill(); }
	else if (kind === "+") { trace(ctx, [[x - 2.5, y], [x + 2.5, y]]); ctx.stroke(); trace(ctx, [[x, y - 2.5], [x, y + 2.5]]); ctx.stroke(); }
	else ctx.strokeRect(x - 2, y - 2, 4, 4);
}
function plot(ctx: CanvasRenderingContext2D, p: PlotShape, base: number): void {
	ctx.strokeStyle = ctx.fillStyle = p.color; ctx.lineWidth = 1.1;
	for (const { x0, x1, top } of p.bars) { ctx.globalAlpha = 0.25; ctx.fillRect(x0, top, x1 - x0, base - top); ctx.globalAlpha = 1; ctx.strokeRect(x0, top, x1 - x0, base - top); }
	for (const pts of p.lines) { trace(ctx, pts); ctx.stroke(); }
	for (const [x, y] of p.dots) mark(ctx, p.mark, x, y);
}

function paint(ctx: CanvasRenderingContext2D, calc: Calculator, part: number): void {
	const { env, tool } = calc, { curves, plots } = calc.picture(), { sys } = env.s;
	ctx.fillStyle = sys.background ? hex(sys.background - 10) : "#fff";
	ctx.fillRect(0, 0, GRAPH_W, GRAPH_H);
	ctx.lineJoin = "round";
	grid(ctx, calc);
	for (const c of curves) curve(ctx, c, part);
	const base = Math.min(GRAPH_H, Math.max(0, yToPx(env, 0)));
	for (const p of plots) plot(ctx, p, base);
	for (const d of env.drawings) {
		ctx.strokeStyle = ctx.fillStyle = hex(d.color); ctx.lineWidth = 1.2;
		if (d.d === "line") { trace(ctx, d.pts); ctx.stroke(); }
		else if (d.d === "area") { trace(ctx, d.pts); ctx.globalAlpha = 0.3; ctx.fill(); ctx.globalAlpha = 1; }
		else if (d.d === "dot") { if (d.mark === 2) mark(ctx, "□", d.x, d.y); else if (d.mark === 3) mark(ctx, "+", d.x, d.y); else ctx.fillRect(d.x - 0.6, d.y - 0.6, 1.4, 1.4); }
		else if (d.d === "circle") { ctx.beginPath(); ctx.ellipse(d.x, d.y, d.rx, d.ry, 0, 0, 7); ctx.stroke(); }
		else { ctx.font = "9px ui-monospace, Consolas, Menlo, monospace"; ctx.textBaseline = "top"; ctx.fillText(d.text, d.x, d.y); ctx.textBaseline = "alphabetic"; }
	}
	if (!calc.cursorShown) return;
	const c = calc.cursor, onCurve = tool.kind === "trace" || tool.kind === "calc";
	const x = onCurve || tool.result ? xToPx(env, c.x) : tool.px, y = onCurve || tool.result ? yToPx(env, c.y) : tool.py;
	ctx.strokeStyle = "#111"; ctx.lineWidth = 1;
	if (tool.kind === "calc") {
		// The bounds picked so far.
		const steps = tool.op === "intersect" ? [] : tool.picked;
		for (const v of steps) { const px = xToPx(env, v); ctx.setLineDash([3, 2]); trace(ctx, [[px, 0], [px, GRAPH_H]]); ctx.stroke(); ctx.setLineDash([]); }
	}
	if (tool.picked.length === 2 && (tool.kind === "box" || tool.kind === "draw")) {
		const ax = xToPx(env, tool.picked[0]!), ay = yToPx(env, tool.picked[1]!);
		if (tool.kind === "box") ctx.strokeRect(Math.min(ax, x), Math.min(ay, y), Math.abs(x - ax), Math.abs(y - ay));
		else mark(ctx, "+", ax, ay);
	}
	if (!Number.isFinite(x) || !Number.isFinite(y)) return;
	ctx.lineWidth = 3.4; ctx.strokeStyle = "#fff";
	for (const [w, color] of [[3.2, "#fff"], [1.2, "#d62828"]] as const) {
		ctx.lineWidth = w; ctx.strokeStyle = color;
		trace(ctx, [[x - 5, y], [x + 5, y]]); ctx.stroke(); trace(ctx, [[x, y - 5], [x, y + 5]]); ctx.stroke();
	}
}

export function GraphCanvas({ calc }: { calc: Calculator }) {
	const ref = useRef<HTMLCanvasElement>(null);
	const swept = useRef("");
	const { version } = calc;
	useLayoutEffect(() => {
		const canvas = ref.current;
		const ctx = canvas?.getContext("2d");
		if (!canvas || !ctx) return;
		let frame = 0;
		const draw = (part: number) => {
			const box = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
			const w = Math.max(1, Math.round(box.width * dpr)), h = Math.max(1, Math.round(box.height * dpr));
			if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
			ctx.setTransform(w / GRAPH_W, 0, 0, h / GRAPH_H, 0, 0);
			paint(ctx, calc, part);
		};
		const moving = calc.picture().curves.some((c) => c.style === "path" || c.style === "animate");
		const stamp = String(calc.env.graphStamp);
		if (moving && swept.current !== stamp && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
			const from = performance.now();
			const step = (now: number) => {
				const part = Math.min(1, (now - from) / SWEEP_MS);
				draw(part);
				if (part < 1) frame = requestAnimationFrame(step); else swept.current = stamp;
			};
			frame = requestAnimationFrame(step);
		} else draw(1);
		const resized = new ResizeObserver(() => { if (!frame) draw(1); });
		resized.observe(canvas);
		return () => { cancelAnimationFrame(frame); resized.disconnect(); };
	}, [calc, version]);
	const at = (event: PointerEvent<HTMLCanvasElement>) => {
		const box = event.currentTarget.getBoundingClientRect();
		calc.tapGraph(((event.clientX - box.left) / box.width) * GRAPH_W, ((event.clientY - box.top) / box.height) * GRAPH_H);
	};
	return (
		<canvas
			ref={ref}
			role="img"
			aria-label="Graph"
			onPointerDown={(e) => { if (e.button === 0) { e.currentTarget.setPointerCapture(e.pointerId); at(e); } }}
			onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) at(e); }}
		/>
	);
}
