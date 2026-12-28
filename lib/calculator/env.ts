/** Everything the calculator remembers: variables, lists, graphs, settings. */

import { CalcError, fail, type Num, type NumFormat } from "./num.ts";
import { cloneRow, type Row } from "./parse.ts";

export interface MatV { mat: number[][] }
export interface StrV { str: Row }
export type ListV = Num[];
export type Value = Num | ListV | MatV | StrV;
export const isMat = (v: Value | undefined): v is MatV => typeof v === "object" && "mat" in v;
export const isStr = (v: Value | undefined): v is StrV => typeof v === "object" && "str" in v;
export const isList = (v: Value | undefined): v is ListV => Array.isArray(v);

export type GraphType = "Function" | "Parametric" | "Polar" | "Seq";
export interface Mode {
	notation: NumFormat["notation"];
	fix: number | null;
	angle: "Radian" | "Degree";
	graph: GraphType;
	complex: "Real" | "a+bi" | "re^θi";
	/** Order the graphs are drawn in: one after another, or together. */
	simul: boolean;
	screen: "Full" | "Horizontal" | "Graph-Table";
	mathPrint: boolean;
	fractionType: "n/d" | "Un/d";
	answers: "Auto" | "Dec" | "Frac-Approx";
	diagnostics: boolean;
	wizards: boolean;
}
export type LineStyle = "thick" | "thin" | "dotThick" | "dotThin" | "above" | "below" | "path" | "animate";
export interface Equation { row: Row; on: boolean; style: LineStyle; color: number }

/** Graph colours in the calculator's own order. */
export const COLORS = [
	["Blue", "#1f4fd8"], ["Red", "#d62828"], ["Black", "#111111"], ["Magenta", "#c218a8"], ["Green", "#0f8a3c"], ["Orange", "#e8790c"], ["Brown", "#7a4a1e"],
	["Navy", "#16306b"], ["LtBlue", "#2aa3e0"], ["Yellow", "#d9b300"], ["White", "#ffffff"], ["LtGray", "#c4c7cc"], ["MedGray", "#93979e"], ["Gray", "#6d7178"], ["DarkGray", "#45484e"],
] as const;

export interface Plot { on: boolean; type: "scatter" | "line" | "histogram" | "boxOutliers" | "box" | "normal"; x: string; y: string; freq: string; mark: "□" | "+" | "·"; color: number }
export interface Format { polar: boolean; coords: boolean; grid: "Off" | "Dot" | "Line"; axes: boolean; labels: boolean; expr: boolean }

export type Drawing =
	| { d: "line"; pts: [number, number][]; color: number; dash?: boolean }
	| { d: "area"; pts: [number, number][]; color: number }
	| { d: "dot"; x: number; y: number; mark: number; color: number }
	| { d: "circle"; x: number; y: number; rx: number; ry: number; color: number }
	| { d: "text"; x: number; y: number; text: string; color: number };

export interface Program { name: string; lines: Row[] }

export const FUNCTION_NAMES = ["Y1", "Y2", "Y3", "Y4", "Y5", "Y6", "Y7", "Y8", "Y9", "Y0"];
export const PARAMETRIC_NAMES = [1, 2, 3, 4, 5, 6].flatMap((i) => [`X${i}T`, `Y${i}T`]);
export const POLAR_NAMES = ["r1", "r2", "r3", "r4", "r5", "r6"];
export const SEQUENCE_NAMES = ["u", "v", "w"];
export const NAMES_OF: Record<GraphType, string[]> = { Function: FUNCTION_NAMES, Parametric: PARAMETRIC_NAMES, Polar: POLAR_NAMES, Seq: SEQUENCE_NAMES };
export const PLOT_NAMES = ["Plot1", "Plot2", "Plot3"];

const equations = (): Record<string, Equation> => Object.fromEntries(Object.values(NAMES_OF).flatMap((names, g) => names.map((name, i) => [name, { row: [], on: true, style: g === 3 ? "dotThick" : "thick", color: (g === 1 ? i >> 1 : i) % 10 } as Equation])));

export const STANDARD_WINDOW = {
	Xmin: -10, Xmax: 10, Xscl: 1, Ymin: -10, Ymax: 10, Yscl: 1, Xres: 1, XFact: 4, YFact: 4,
	Tmin: 0, Tmax: 2 * Math.PI, Tstep: Math.PI / 24, "θmin": 0, "θmax": 2 * Math.PI, "θstep": Math.PI / 24, nMin: 1, nMax: 10, PlotStart: 1, PlotStep: 1, TblStart: 0, "ΔTbl": 1,
};
const FINANCE = { "fin§N": 0, "I%": 0, PV: 0, PMT: 0, FV: 0, "P/Y": 1, "C/Y": 1 };

/** Columns and rows of dots on the graph screen, as pixel commands count them. */
export const GRAPH_W = 265;
export const GRAPH_H = 165;

export interface Saved {
	vars: Record<string, Num>; lists: Record<string, ListV>; mats: Record<string, number[][]>; strs: Record<string, Row>;
	eqs: Record<string, Equation>; seqStart: Record<string, Num[]>; sys: Record<string, number>; regEq: Row; mode: Mode; format: Format; plots: Plot[];
	programs: Program[]; ans: Value; tableAsk: { x: boolean; y: boolean }; editorLists: string[]; pictures: Record<string, Drawing[]>; databases: Record<string, unknown>;
}

const fresh = (): Saved => ({
	vars: {}, lists: { L1: [], L2: [], L3: [], L4: [], L5: [], L6: [] }, mats: {}, strs: {}, eqs: equations(), seqStart: { u: [], v: [], w: [] },
	sys: { ...STANDARD_WINDOW, ...FINANCE }, regEq: [],
	mode: { notation: "Normal", fix: null, angle: "Radian", graph: "Function", complex: "Real", simul: false, screen: "Full", mathPrint: true, fractionType: "n/d", answers: "Auto", diagnostics: true, wizards: true },
	format: { polar: false, coords: true, grid: "Off", axes: true, labels: false, expr: true },
	plots: [0, 1, 2].map((i) => ({ on: false, type: "scatter", x: "L1", y: "L2", freq: "1", mark: "□", color: i })),
	programs: [], ans: 0, tableAsk: { x: false, y: false }, editorLists: ["L1", "L2", "L3", "L4", "L5", "L6"], pictures: {}, databases: {},
});

const kind = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "list" : typeof v);
/** What was saved, over the defaults; a part of the wrong kind is left out. */
function mend<T extends object>(base: T, saved: unknown): T {
	if (kind(saved) !== "object") return base;
	const out = { ...base, ...(saved as object) } as Record<string, unknown>;
	for (const [name, was] of Object.entries(base)) if (was !== null && kind(out[name]) !== kind(was)) out[name] = was;
	return out as T;
}

export class Env {
	s: Saved = fresh();
	drawings: Drawing[] = [];
	/** Pixels turned on by Pxl-On( and Pt-On(, for pxl-Test(. */
	pixels = new Set<number>();
	/** Bumped when something drawn may have changed. */
	graphStamp = 0;
	/** Complex answers are allowed for the line being worked out. */
	complexOk = false;
	depth = 0;
	lastKey = 0;
	seqCache = new Map<string, Num>();
	private seed: [number, number] = [1 + Math.floor(Math.random() * 2147483000), 1 + Math.floor(Math.random() * 2147483000)];

	reset(): void { this.s = fresh(); this.clearDrawings(); }
	/** Put back what was saved; anything missing or damaged keeps its default. */
	load(saved: Partial<Saved>): void {
		const base = fresh(), top = mend(base, saved), mode = mend(base.mode, top.mode);
		this.s = {
			...top, ans: typeof saved.ans === "number" || (typeof saved.ans === "object" && saved.ans) ? saved.ans : base.ans,
			lists: mend(base.lists, top.lists), eqs: mend(base.eqs, top.eqs), seqStart: mend(base.seqStart, top.seqStart), sys: mend(base.sys, top.sys),
			mode: { ...mode, fix: Number.isInteger(mode.fix) && mode.fix! >= 0 && mode.fix! <= 9 ? mode.fix : null }, format: mend(base.format, top.format), tableAsk: mend(base.tableAsk, top.tableAsk),
			plots: base.plots.map((plot, i) => mend(plot, top.plots[i])),
		};
	}
	touch(): void { this.graphStamp++; this.seqCache.clear(); }
	clearDrawings(): void { this.drawings = []; this.pixels.clear(); this.graphStamp++; }

	get numberFormat(): NumFormat { return { notation: this.s.mode.notation, fix: this.s.mode.fix }; }
	get degrees(): boolean { return this.s.mode.angle === "Degree"; }
	sys(name: string): number {
		const { sys } = this.s;
		if (name === "ΔX") return (sys.Xmax! - sys.Xmin!) / (GRAPH_W - 1);
		if (name === "ΔY") return (sys.Ymax! - sys.Ymin!) / (GRAPH_H - 1);
		if (name === "TraceStep") return (2 * (sys.Xmax! - sys.Xmin!)) / (GRAPH_W - 1);
		return sys[name] ?? fail("UNDEFINED");
	}
	setSys(name: string, x: number): void {
		const { sys } = this.s;
		if (name === "ΔX") sys.Xmax = sys.Xmin! + x * (GRAPH_W - 1);
		else if (name === "ΔY") sys.Ymax = sys.Ymin! + x * (GRAPH_H - 1);
		else if (name === "TraceStep") sys.Xmax = sys.Xmin! + (x * (GRAPH_W - 1)) / 2;
		else if ((name === "P/Y" || name === "C/Y") && !(x > 0)) fail("DOMAIN");
		else if (name.startsWith("stat§")) fail("SYNTAX");
		else sys[name] = x;
		if (name === "P/Y") sys["C/Y"] = x;
		if (!(name in FINANCE) && !name.includes("Tbl")) this.redraw();
	}
	/** A window or equation change wipes what was drawn on top. */
	redraw(): void { this.drawings = []; this.pixels.clear(); this.touch(); }
	setEquation(name: string, row: Row): void {
		const eq = this.s.eqs[name]!;
		this.s.eqs[name] = { ...eq, row: cloneRow(row), on: row.length > 0 };
		this.redraw();
	}
	program(name: string): Program | undefined { return this.s.programs.find((p) => p.name === name); }

	/** The calculator's own random sequence, so "0→rand" gives the numbers a
	 *  teacher's worksheet expects. */
	random(): number {
		this.seed = [(this.seed[0] * 40014) % 2147483563, (this.seed[1] * 40692) % 2147483399];
		const x = (this.seed[0] - this.seed[1]) / 2147483563;
		return x < 0 ? x + 1 : x;
	}
	seedRandom(n: number): void {
		const size = Math.abs(Math.trunc(n));
		this.seed = size === 0 ? [12345, 67890] : [(40014 * (size % 2147483563)) % 2147483563, size % 2147483399];
	}
	/** Run with a variable set for a moment, as a graph does with X. */
	withVar<T>(name: string, value: Num, run: () => T): T {
		const { vars } = this.s;
		const had = Object.hasOwn(vars, name), before = vars[name];
		vars[name] = value;
		if (name === "n") this.seqCache.clear();
		try { return run(); } finally {
			if (had) vars[name] = before!; else delete vars[name];
		}
	}
	/** Stops a function that calls itself. */
	nested<T>(run: () => T): T {
		if (this.depth > 60) return fail("MEMORY");
		this.depth++;
		try { return run(); } finally { this.depth--; }
	}
}

export const errorOf = (error: unknown): CalcError => {
	if (error instanceof CalcError) return error;
	// Endless nesting runs out of stack before it runs out of depth.
	if (error instanceof RangeError) return new CalcError("MEMORY");
	throw error;
};
