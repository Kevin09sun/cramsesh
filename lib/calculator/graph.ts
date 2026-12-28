/** What a graph looks like: curves, stat plots, windows, zooms. Positions are
 *  in the graph's own dots: 0–264 across, 0–164 down. */

import { COLORS, GRAPH_H, GRAPH_W, NAMES_OF, STANDARD_WINDOW, type Env, type LineStyle, type Plot } from "./env.ts";
import { graphValue } from "./eval.ts";
import { fail, r14, re } from "./num.ts";
import { invNorm } from "./dist.ts";
import { oneVar } from "./stats.ts";

export type Point = [x: number, y: number];
export interface Curve { name: string; color: string; style: LineStyle; runs: Point[][] }

const W = GRAPH_W - 1, H = GRAPH_H - 1;
export const xToPx = (env: Env, x: number) => (x - env.s.sys.Xmin!) / env.sys("ΔX");
export const yToPx = (env: Env, y: number) => (env.s.sys.Ymax! - y) / env.sys("ΔY");
export const pxToX = (env: Env, px: number) => env.s.sys.Xmin! + px * env.sys("ΔX");
export const pxToY = (env: Env, py: number) => env.s.sys.Ymax! - py * env.sys("ΔY");
/** Far outside is as good as infinitely far, and safe to draw. */
const clampY = (py: number) => Math.max(-4000, Math.min(4000, py));

export function checkWindow(env: Env): void {
	const { Xmin, Xmax, Ymin, Ymax } = env.s.sys as Record<string, number>;
	if (!(Xmin! < Xmax!) || !(Ymin! < Ymax!)) fail("WINDOW RANGE");
}

/** Curves turned on in the current graph type. For parametric, the X half. */
export function activeNames(env: Env): string[] {
	const names = NAMES_OF[env.s.mode.graph];
	if (env.s.mode.graph === "Parametric") return names.filter((n, i) => i % 2 === 0 && env.s.eqs[n]!.on && env.s.eqs[n]!.row.length > 0 && env.s.eqs[names[i + 1]!]!.row.length > 0);
	return names.filter((n) => env.s.eqs[n]!.on && env.s.eqs[n]!.row.length > 0);
}
/** Where a curve is at one value of its variable, in graph units. */
export function pointAt(env: Env, name: string, t: number): Point {
	switch (env.s.mode.graph) {
		case "Function": return [t, graphValue(env, name, t)];
		case "Parametric": return [graphValue(env, name, t), graphValue(env, name.replace("X", "Y"), t)];
		case "Polar": { const r = graphValue(env, name, t), a = env.degrees ? (t * Math.PI) / 180 : t; return [r * Math.cos(a), r * Math.sin(a)]; }
		case "Seq": return [t, graphValue(env, name, t)];
	}
}
/** From, to and step of the variable a graph type runs along. */
export function sweep(env: Env): [from: number, to: number, step: number] {
	const { sys, mode } = env.s;
	if (mode.graph === "Function") return [sys.Xmin!, sys.Xmax!, env.sys("TraceStep")];
	if (mode.graph === "Parametric") return [sys.Tmin!, sys.Tmax!, sys.Tstep!];
	if (mode.graph === "Polar") return [sys["θmin"]!, sys["θmax"]!, sys["θstep"]!];
	return [sys.PlotStart! + sys.nMin! - 1, sys.nMax!, Math.max(1, sys.PlotStep!)];
}

/** Join sampled points, leaving a gap where a curve jumps to infinity. */
export function functionRuns(env: Env, f: (x: number) => number, from = 0, to = W): Point[][] {
	const runs: Point[][] = [[]];
	const step = 0.5 * Math.max(1, Math.round(env.s.sys.Xres ?? 1));
	const y = (px: number) => { const v = f(r14(pxToX(env, px))); return Number.isFinite(v) ? yToPx(env, v) : NaN; };
	let lastX = NaN, last = NaN;
	for (let px = from; px <= to + 1e-9; px += step) {
		const now = y(px);
		if (Number.isNaN(now) !== Number.isNaN(last) && px > from) {
			// The curve starts or stops between two samples: find the edge.
			let a = lastX, b = px;
			for (let i = 0; i < 12; i++) { const m = (a + b) / 2; if (Number.isNaN(y(m)) === Number.isNaN(last)) a = m; else b = m; }
			const edge = Number.isNaN(now) ? a : b, v = y(edge);
			if (Number.isNaN(now)) { runs.at(-1)!.push([edge, clampY(v)]); runs.push([]); }
			else runs.push([[edge, clampY(v)]]);
		} else if (Math.abs(now - last) > H / 2) {
			// A steep stretch passes through its middle; a jump doesn't.
			let a = lastX, b = px, ya = last, yb = now;
			for (let i = 0; i < 14; i++) { const m = (a + b) / 2, v = y(m); if (Math.abs(v - ya) > Math.abs(v - yb)) { b = m; yb = v; } else { a = m; ya = v; } }
			if (!(Math.abs(yb - ya) < Math.abs(now - last) / 4)) runs.push([]);
		}
		if (!Number.isNaN(now)) runs.at(-1)!.push([px, clampY(now)]);
		last = now; lastX = px;
	}
	return runs.filter((run) => run.length > 0);
}

export function curves(env: Env): Curve[] {
	return activeNames(env).map((name) => {
		const eq = env.s.eqs[name]!;
		let runs: Point[][];
		if (env.s.mode.graph === "Function") runs = functionRuns(env, (x) => graphValue(env, name, x));
		else {
			const [from, to, step] = sweep(env);
			if (step === 0 || (to - from) / step < 0) return fail("WINDOW RANGE");
			runs = [[]];
			for (let i = 0; i <= Math.min(20_000, (to - from) / step + 1e-9); i++) {
				const [x, y] = pointAt(env, name, from + i * step);
				if (Number.isFinite(x) && Number.isFinite(y)) runs.at(-1)!.push([Math.max(-4000, Math.min(4000, xToPx(env, x))), clampY(yToPx(env, y))]);
				else if (runs.at(-1)!.length) runs.push([]);
			}
		}
		return { name, color: COLORS[eq.color]![1], style: eq.style, runs: runs.filter((r) => r.length) };
	});
}

// ─── stat plots ─────────────────────────────────────────────────────────────

const listFor = (env: Env, name: string) => (env.s.lists[name] ?? []).map(re);
const weights = (env: Env, plot: Plot, n: number) => { const constant = Number(plot.freq); return Number.isNaN(constant) ? listFor(env, plot.freq) : Array.from({ length: n }, () => constant); };
export interface PlotShape {
	name: string;
	color: string;
	mark: Plot["mark"];
	/** Marked points. */
	dots: Point[];
	lines: Point[][];
	bars: { x0: number; x1: number; top: number }[];
	/** What TRACE says at each stop, and where it is, in graph units. */
	stops: { x: number; y: number; label: string }[];
}
export function bins(env: Env, plot: Plot): { lo: number; hi: number; n: number }[] {
	const xs = listFor(env, plot.x), f = weights(env, plot, xs.length);
	const { Xmin, Xmax, Xscl } = env.s.sys as Record<string, number>;
	if (!(Xscl! > 0) || (Xmax! - Xmin!) / Xscl! > 265) return fail("STAT");
	return Array.from({ length: Math.ceil((Xmax! - Xmin!) / Xscl! - 1e-9) }, (_, i) => {
		const lo = r14(Xmin! + i * Xscl!), hi = r14(lo + Xscl!);
		return { lo, hi, n: xs.reduce((s, x, j) => (x >= lo && x < hi ? s + f[j]! : s), 0) };
	});
}
export function plotShape(env: Env, index: number): PlotShape {
	const plot = env.s.plots[index]!;
	const xs = listFor(env, plot.x), ys = listFor(env, plot.y);
	const shape: PlotShape = { name: `Plot${index + 1}`, color: COLORS[plot.color]![1], mark: plot.mark, dots: [], lines: [], bars: [], stops: [] };
	const at = (x: number, y: number): Point => [xToPx(env, x), yToPx(env, y)];
	if (xs.length === 0) return fail("STAT PLOT");
	switch (plot.type) {
		case "scatter": case "line":
			if (xs.length !== ys.length) return fail("STAT PLOT");
			shape.dots = xs.map((x, i) => at(x, ys[i]!));
			shape.stops = xs.map((x, i) => ({ x, y: ys[i]!, label: "" }));
			if (plot.type === "line") shape.lines = [shape.dots];
			return shape;
		case "histogram":
			for (const { lo, hi, n } of bins(env, plot)) {
				if (n > 0) shape.bars.push({ x0: xToPx(env, lo), x1: xToPx(env, hi), top: yToPx(env, n) });
				shape.stops.push({ x: (lo + hi) / 2, y: n, label: `min=${lo}  max<${hi}  n=${n}` });
			}
			return shape;
		case "normal": {
			const sorted = [...xs].sort((a, b) => a - b), n = xs.length;
			sorted.forEach((x, i) => { const z = invNorm((2 * i + 1) / (2 * n)); shape.dots.push(at(x, z)); shape.stops.push({ x, y: z, label: "" }); });
			return shape;
		}
		case "box": case "boxOutliers": {
			const five = oneVar(xs, weights(env, plot, xs.length)).five ?? fail("STAT");
			let [lo, q1, med, q3, hi] = five;
			const out = plot.type === "boxOutliers" ? xs.filter((x) => x < q1 - 1.5 * (q3 - q1) || x > q3 + 1.5 * (q3 - q1)) : [];
			if (out.length) { const inside = xs.filter((x) => !out.includes(x)); lo = Math.min(...inside); hi = Math.max(...inside); }
			// Box plots stack from the top, whatever the y window is.
			const row = env.s.plots.slice(0, index).filter((p) => p.on && p.type.startsWith("box")).length;
			const mid = H * (0.2 + 0.3 * row), half = H * 0.08;
			const [a, b, c, d, e] = [lo, q1, med, q3, hi].map((x) => xToPx(env, x)) as [number, number, number, number, number];
			shape.lines = [[[a, mid], [b, mid]], [[b, mid - half], [d, mid - half], [d, mid + half], [b, mid + half], [b, mid - half]], [[c, mid - half], [c, mid + half]], [[d, mid], [e, mid]], [[a, mid - half / 2], [a, mid + half / 2]], [[e, mid - half / 2], [e, mid + half / 2]]];
			shape.dots = out.map((x) => [xToPx(env, x), mid]);
			const y = pxToY(env, mid);
			const names = ["minX", "Q₁", "Med", "Q₃", "maxX"];
			shape.stops = five.map((x, i) => ({ x, y, label: `${names[i]}=${x}` }));
			return shape;
		}
	}
}
export const plotShapes = (env: Env): PlotShape[] => env.s.plots.flatMap((plot, i) => (plot.on ? [plotShape(env, i)] : []));

// ─── zoom ───────────────────────────────────────────────────────────────────

const WINDOW_KEYS = Object.keys(STANDARD_WINDOW).filter((k) => !k.includes("Tbl") && !k.startsWith("TblStart") && !k.endsWith("FACT"));
type Window = Record<string, number>;
const windowNow = (env: Env): Window => Object.fromEntries(WINDOW_KEYS.map((k) => [k, env.s.sys[k]!]));
export function setWindow(env: Env, next: Window): void {
	env.s.databases.previousWindow = windowNow(env);
	Object.assign(env.s.sys, next);
	env.redraw();
}
const spanFor = (env: Env, dx: number, dy: number, cx = 0, cy = 0): Window => ({ Xmin: r14(cx - (dx * W) / 2), Xmax: r14(cx + (dx * W) / 2), Ymin: r14(cy - (dy * H) / 2), Ymax: r14(cy + (dy * H) / 2) });

export const ZOOMS = ["Zoom In", "Zoom Out", "ZDecimal", "ZSquare", "ZStandard", "ZTrig", "ZInteger", "ZoomStat", "ZoomFit", "ZQuadrant1", "ZFrac1/2", "ZFrac1/3", "ZFrac1/4", "ZFrac1/5", "ZFrac1/8", "ZFrac1/10", "ZPrevious", "ZoomSto", "ZoomRcl"] as const;
export function zoom(env: Env, name: string, center?: Point): void {
	const { sys } = env.s;
	const [cx, cy] = center ?? [(sys.Xmin! + sys.Xmax!) / 2, (sys.Ymin! + sys.Ymax!) / 2];
	const around = (kx: number, ky: number): Window => ({ Xmin: r14(cx - ((sys.Xmax! - sys.Xmin!) * kx) / 2), Xmax: r14(cx + ((sys.Xmax! - sys.Xmin!) * kx) / 2), Ymin: r14(cy - ((sys.Ymax! - sys.Ymin!) * ky) / 2), Ymax: r14(cy + ((sys.Ymax! - sys.Ymin!) * ky) / 2) });
	if (name.startsWith("ZFrac1/")) { const step = 1 / Number(name.slice(7)); return setWindow(env, { ...spanFor(env, step, step), Xscl: 1, Yscl: 1 }); }
	switch (name) {
		case "Zoom In": return setWindow(env, around(1 / sys.XFact!, 1 / sys.YFact!));
		case "Zoom Out": return setWindow(env, around(sys.XFact!, sys.YFact!));
		case "ZDecimal": return setWindow(env, { ...spanFor(env, 0.05, 0.05), Xscl: 1, Yscl: 1 });
		case "ZSquare": {
			const [dx, dy] = [env.sys("ΔX"), env.sys("ΔY")], step = Math.max(dx, dy);
			return setWindow(env, spanFor(env, step, step, (sys.Xmin! + sys.Xmax!) / 2, (sys.Ymin! + sys.Ymax!) / 2));
		}
		case "ZStandard": {
			const { XFact: _x, YFact: _y, TblStart: _s, "ΔTbl": _d, ...standard } = STANDARD_WINDOW;
			if (env.degrees) Object.assign(standard, { Tmax: 360, Tstep: 7.5, "θmax": 360, "θstep": 7.5 });
			return setWindow(env, standard);
		}
		case "ZTrig": return setWindow(env, { ...spanFor(env, env.degrees ? 3.75 : Math.PI / 48, 1), Ymin: -4, Ymax: 4, Xscl: env.degrees ? 90 : Math.PI / 2, Yscl: 1 });
		case "ZInteger": return setWindow(env, { ...spanFor(env, 1, 1, Math.round(cx), Math.round(cy)), Xscl: 10, Yscl: 10 });
		case "ZQuadrant1": return setWindow(env, { Xmin: 0, Xmax: 13.2, Xscl: 1, Ymin: 0, Ymax: 8.2, Yscl: 1 });
		case "ZoomSto": env.s.databases.storedWindow = windowNow(env); return;
		case "ZoomRcl": case "ZPrevious": {
			const kept = env.s.databases[name === "ZoomRcl" ? "storedWindow" : "previousWindow"] as Window | undefined;
			return kept ? setWindow(env, kept) : undefined;
		}
		case "ZoomFit": {
			const [from, to, step] = sweep(env);
			const points = activeNames(env).flatMap((n) => Array.from({ length: Math.min(2000, Math.floor((to - from) / step + 1e-9) + 1) }, (_, i) => pointAt(env, n, from + i * step))).filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
			if (points.length === 0) return fail("INVALID");
			const range = (values: number[]) => { const lo = Math.min(...values), hi = Math.max(...values); return lo === hi ? [lo - 1, hi + 1] as const : [lo, hi] as const; };
			const [Ymin, Ymax] = range(points.map((p) => p[1]));
			if (env.s.mode.graph === "Function") return setWindow(env, { Ymin, Ymax });
			const [Xmin, Xmax] = range(points.map((p) => p[0]));
			return setWindow(env, { Xmin, Xmax, Ymin, Ymax });
		}
		case "ZoomStat": {
			const on = env.s.plots.filter((p) => p.on);
			if (on.length === 0) return fail("STAT PLOT");
			const xs = on.flatMap((p) => listFor(env, p.x)), pairs = on.filter((p) => p.type === "scatter" || p.type === "line");
			if (xs.length === 0) return fail("STAT PLOT");
			const lo = Math.min(...xs), hi = Math.max(...xs), room = hi - lo || 2;
			const next: Window = { Xmin: r14(lo - 0.1 * room), Xmax: r14(hi + 0.1 * room) };
			const ys = [...pairs.flatMap((p) => listFor(env, p.y)), ...on.filter((p) => p.type === "normal").flatMap((p) => { const n = listFor(env, p.x).length; return [invNorm(1 / (2 * n)), invNorm(1 - 1 / (2 * n))]; })];
			if (ys.length) {
				const low = Math.min(...ys), high = Math.max(...ys), tall = high - low || 2;
				Object.assign(next, { Ymin: r14(low - 0.17 * tall), Ymax: r14(high + 0.17 * tall) });
			}
			const histogram = on.find((p) => p.type === "histogram");
			if (histogram) {
				const classes = Math.max(3, Math.min(15, Math.round(Math.sqrt(xs.length)) + 1));
				const width = r14(room / (classes - 1) || 1);
				Object.assign(next, { Xmin: lo, Xmax: r14(lo + width * classes), Xscl: width });
				Object.assign(sys, next);
				const top = Math.max(1, ...bins(env, histogram).map((b) => b.n));
				Object.assign(next, { Ymin: r14(-0.25 * top), Ymax: r14(1.25 * top), Yscl: top > 20 ? r14(top / 10) : 1 });
			}
			return setWindow(env, next);
		}
	}
}
