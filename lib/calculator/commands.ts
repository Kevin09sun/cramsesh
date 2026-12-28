/** Everything that is an instruction rather than a value: statistics, drawing,
 *  settings, and the TI-BASIC program language. */

import { chi2pdf, fpdf, normalcdf, normalpdf, tcdf, tpdf, chi2cdf, fcdf } from "./dist.ts";
import { COLORS, GRAPH_H, GRAPH_W, NAMES_OF, isList, isMat, isStr, type Env, type LineStyle, type Plot, type Saved, type Value } from "./env.ts";
import { asInt, asList, asReal, asStr, compute, evaluate, showFor, showValue, store, type Show } from "./eval.ts";
import { checkWindow, functionRuns, xToPx, yToPx, zoom, ZOOMS, setWindow } from "./graph.ts";
import { CalcError, fail, formatReal, r14, re, type Num } from "./num.ts";
import { readExpr, readStatement, rowText, splitStatements, type Ast, type Node, type Row, type Statement } from "./parse.ts";
import * as S from "./stats.ts";

/** What an instruction needs from whatever is showing it. */
export interface Host {
	/** One line of output; values sit on the right. */
	print: (row: Row, right: boolean) => void;
	/** A titled block of results. */
	report: (title: string, lines: string[]) => void;
	/** Text at a place on the 10 by 26 screen. */
	output: (line: number, column: number, row: Row) => void;
	clear: () => void;
	showGraph: () => void;
	showTable: () => void;
}
/** A program stops here until it gets an answer (or just a moment to draw). */
export type Ask =
	| { io: "tick" }
	| { io: "wait"; ms: number }
	| { io: "pause"; value: Row | null }
	| { io: "input"; prompt: Row; text: boolean }
	| { io: "menu"; title: string; items: string[] };
export type Running<T = void> = Generator<Ask, T, Row | number | undefined>;

type Handler = (env: Env, args: Ast[], host: Host, rest: Row) => void;
const value = (env: Env, a: Ast | undefined): Value => (a ? evaluate(env, a) : fail("ARGUMENT"));
const realOf = (env: Env, a: Ast | undefined) => asReal(value(env, a));
const intOf = (env: Env, a: Ast | undefined) => asInt(value(env, a));
const listNameOf = (a: Ast | undefined): string => (a?.t === "list" ? a.n : fail("DATA TYPE"));
/** A number as tokens that read back to the same 14 digits. */
export function literal(x: number): Row {
	const text = String(r14(x)).replace(/^(-?)0\./, "$1.");
	return [...text.replace("e+", "ᴇ").replace("e", "ᴇ").replaceAll("-", "⁻")];
}

// ─── statistics ─────────────────────────────────────────────────────────────

const setStats = (env: Env, values: Record<string, number | null | undefined>) => {
	for (const [name, x] of Object.entries(values)) if (typeof x === "number") env.s.sys[`stat§${name}`] = x;
};
const line = (env: Env, name: string, x: number | null | undefined) => (typeof x === "number" ? [`${name}=${formatReal(r14(x), env.numberFormat)}`] : []);
const report = (env: Env, host: Host, title: string, values: [string, number | null | undefined][], head: string[] = []) => {
	setStats(env, Object.fromEntries(values));
	host.report(title, [...head, ...values.flatMap(([name, x]) => line(env, name, x))]);
};
const ones = (n: number) => Array.from({ length: n }, () => 1);
const freqOf = (env: Env, a: Ast | undefined, n: number) => { if (!a) return ones(n); const v = value(env, a); return isList(v) ? asList(v) : Array.from({ length: n }, () => asReal(v)); };

function oneVarStats(env: Env, args: Ast[], host: Host): void {
	const xs = asList(args[0] ? value(env, args[0]) : value(env, { t: "list", n: "L1" }));
	const o = S.oneVar(xs, freqOf(env, args[1], xs.length));
	const [min, q1, med, q3, max] = o.five ?? [];
	report(env, host, "1-Var Stats", [["x̄", o.mean], ["Σx", o.sum], ["Σx²", o.sumSq], ["Sx", o.Sx], ["σx", o.sigma], ["n", o.n], ["minX", min], ["Q₁", q1], ["Med", med], ["Q₃", q3], ["maxX", max]]);
}
function twoVarStats(env: Env, args: Ast[], host: Host): void {
	const xs = asList(value(env, args[0] ?? { t: "list", n: "L1" })), ys = asList(value(env, args[1] ?? { t: "list", n: "L2" }));
	if (xs.length !== ys.length) return fail("DIMENSION MISMATCH");
	const f = freqOf(env, args[2], xs.length), x = S.oneVar(xs, f), y = S.oneVar(ys, f);
	const counted = (vs: number[]) => vs.filter((_, i) => f[i]! > 0);
	report(env, host, "2-Var Stats", [
		["x̄", x.mean], ["Σx", x.sum], ["Σx²", x.sumSq], ["Sx", x.Sx], ["σx", x.sigma], ["n", x.n], ["ȳ", y.mean], ["Σy", y.sum], ["Σy²", y.sumSq], ["Sy", y.Sx], ["σy", y.sigma],
		["Σxy", xs.reduce((s, v, i) => s + f[i]! * v * ys[i]!, 0)], ["minX", Math.min(...counted(xs))], ["maxX", Math.max(...counted(xs))], ["minY", Math.min(...counted(ys))], ["maxY", Math.max(...counted(ys))],
	]);
}

/** The fitted equation as something Y1 can hold. */
function equationRow(kind: S.RegressionKind, coef: number[]): Row {
	const [a, b, c, d] = coef.map(literal) as [Row, Row, Row, Row];
	const up = (k: number): Row => (k === 0 ? [] : k === 1 ? ["X"] : k === 2 ? ["X", "²"] : ["X", { t: "pow", s: [[String(k)]] }]);
	switch (kind) {
		case "LinReg(a+bx)": return [...a, "+", ...b, "X"];
		case "LnReg": return [...a, "+", ...b, "ln(", "X", ")"];
		case "ExpReg": return [...a, "×", ...b, { t: "pow", s: [["X"]] }];
		case "PwrReg": return [...a, "×", "X", { t: "pow", s: [b] }];
		case "Logistic": return [{ t: "frac", s: [c, ["1", "+", ...a, { t: "exp", s: [["⁻", "(", ...b, ")", "X"]] }]] }];
		case "SinReg": return [...a, "sin(", ...b, "X", "+", ...c, ")", "+", ...d];
		default: return coef.flatMap((v, i) => [...(i ? ["+"] : []), ...literal(v), ...up(coef.length - 1 - i)]);
	}
}
const LETTER_NAMES = ["a", "b", "c", "d", "e"];
const regression = (kind: S.RegressionKind): Handler => (env, args, host) => {
	const options: { iterations?: number; period?: number } = {};
	const list = [...args];
	const target = list.at(-1)?.t === "eq" ? (list.pop() as Ast & { t: "eq" }) : null;
	if (kind === "SinReg" && list[0] && list[0].t !== "list" && list[0].t !== "items") options.iterations = intOf(env, list.shift());
	if (options.iterations !== undefined && (options.iterations < 1 || options.iterations > 16)) return fail("DOMAIN");
	const xs = asList(value(env, list[0] ?? { t: "list", n: "L1" })), ys = asList(value(env, list[1] ?? { t: "list", n: "L2" }));
	if (kind === "SinReg" && list[2]) options.period = realOf(env, list[2]);
	const fit = S.regress(kind, xs, ys, kind === "SinReg" || kind === "Logistic" && !list[2] ? undefined : freqOf(env, list[2], xs.length), options);
	const row = equationRow(kind, fit.coef);
	env.s.regEq = row;
	env.s.lists.RESID = ys.map((y, i) => r14(y - fit.predict(xs[i]!)));
	if (target) env.setEquation(target.n, row);
	const shown = env.s.mode.diagnostics ? [["r²", fit.r2], ["r", fit.r], ["R²", fit.R2]] as [string, number | undefined][] : [];
	setStats(env, { "r²": fit.r2, r: fit.r, "R²": fit.R2 });
	report(env, host, kind, [...fit.coef.map((v, i): [string, number] => [LETTER_NAMES[i]!, v]), ...shown], [fit.form]);
};

const tailOf = (env: Env, a: Ast | undefined): S.Tail => { const k = a ? realOf(env, a) : 0; return k < 0 ? "<" : k > 0 ? ">" : "≠"; };
/** Tests take lists of data, or the numbers that sum the data up. */
const isData = (a: Ast | undefined) => a?.t === "list" || a?.t === "items";
function sample(env: Env, x: Ast | undefined, f: Ast | undefined): S.Sample {
	const xs = asList(value(env, x ?? { t: "list", n: "L1" }));
	const o = S.oneVar(xs, freqOf(env, f, xs.length));
	return { mean: o.mean, s: o.Sx ?? 0, n: o.n };
}
const summed = (env: Env, args: Ast[], at: number): S.Sample => ({ mean: realOf(env, args[at]), s: realOf(env, args[at + 1]), n: realOf(env, args[at + 2]) });
const levelOf = (env: Env, a: Ast | undefined) => (a ? realOf(env, a) : 0.95);

type Shape = { of: "z" } | { of: "t"; df: number } | { of: "χ²"; df: number } | { of: "F"; a: number; b: number };
const heightOf = (shape: Shape) => (x: number) => (shape.of === "z" ? normalpdf(x) : shape.of === "t" ? tpdf(x, shape.df) : shape.of === "χ²" ? (x > 0 ? chi2pdf(x, shape.df) : NaN) : x > 0 ? fpdf(x, shape.a, shape.b) : NaN);
/** Fill between the curve and the axis from one x to another. */
function shadeUnder(env: Env, f: (x: number) => number, lo: number, hi: number, color = 0): void {
	const from = Math.max(0, xToPx(env, lo)), to = Math.min(GRAPH_W - 1, xToPx(env, hi)), base = yToPx(env, 0);
	if (to <= from) return;
	for (const run of functionRuns(env, f, from, to)) env.drawings.push({ d: "area", pts: [[run[0]![0], base], ...run, [run.at(-1)![0], base]], color });
}
function drawTest(env: Env, host: Host, shape: Shape, stat: number, tail: S.Tail, p: number): void {
	const f = heightOf(shape), twoSided = shape.of === "z" || shape.of === "t";
	const far = twoSided ? Math.max(4, Math.abs(stat) * 1.2) : Math.max(stat * 1.4, shape.of === "χ²" ? shape.df * 3 : 5);
	const lo = twoSided ? -far : 0;
	const peak = Math.max(...Array.from({ length: 200 }, (_, i) => f(lo + ((far - lo) * (i + 1)) / 201)).filter(Number.isFinite));
	setWindow(env, { Xmin: lo, Xmax: far, Xscl: 1, Ymin: -0.3 * peak, Ymax: 1.2 * peak, Yscl: 0.1 });
	for (const eq of Object.values(env.s.eqs)) if (eq.on) eq.on = false;
	for (const pts of functionRuns(env, f)) env.drawings.push({ d: "line", pts, color: 0 });
	if (!twoSided) { if (tail === "<") shadeUnder(env, f, 0, stat); else shadeUnder(env, f, stat, far); }
	else {
		if (tail !== ">") shadeUnder(env, f, -far, tail === "≠" ? -Math.abs(stat) : stat);
		if (tail !== "<") shadeUnder(env, f, tail === "≠" ? Math.abs(stat) : stat, far);
	}
	env.drawings.push({ d: "text", x: 6, y: GRAPH_H - 22, text: `${shape.of}=${formatReal(r14(stat), { notation: "Normal", fix: 4 })}   p=${formatReal(r14(p), { notation: "Normal", fix: 4 })}`, color: 2 });
	env.graphStamp++;
	host.showGraph();
}
const wantsDraw = (env: Env, a: Ast | undefined) => (a ? realOf(env, a) !== 0 : false);

const TESTS: Record<string, Handler> = {
	"Z-Test(": (env, args, host) => {
		const mu = realOf(env, args[0]), sigma = realOf(env, args[1]), data = isData(args[2]) || args.length < 4;
		const x = data ? sample(env, args[2], args[3]) : { mean: realOf(env, args[2]), n: realOf(env, args[3]), s: NaN };
		const tail = tailOf(env, args[4]), r = S.zTest(mu, sigma, x.mean, x.n, tail);
		report(env, host, "Z-Test", [["z", r.z], ["p", r.p], ["x̄", x.mean], ["Sx", Number.isNaN(x.s) ? null : x.s], ["n", x.n]], [`μ${tail}${num10(env, mu)}`]);
		if (wantsDraw(env, args[5])) drawTest(env, host, { of: "z" }, r.z, tail, r.p);
	},
	"T-Test(": (env, args, host) => {
		const mu = realOf(env, args[0]), data = isData(args[1]) || args.length < 4;
		const x = data ? sample(env, args[1], args[2]) : summed(env, args, 1), at = data ? 3 : 4;
		const tail = tailOf(env, args[at]), r = S.tTest(mu, x, tail);
		report(env, host, "T-Test", [["t", r.t], ["p", r.p], ["df", r.df], ["x̄", x.mean], ["Sx", x.s], ["n", x.n]], [`μ${tail}${num10(env, mu)}`]);
		if (wantsDraw(env, args[at + 1])) drawTest(env, host, { of: "t", df: r.df }, r.t, tail, r.p);
	},
	"2-SampZTest(": (env, args, host) => {
		const [s1, s2] = [realOf(env, args[0]), realOf(env, args[1])], data = isData(args[2]) || args.length < 6;
		const a = data ? sample(env, args[2], args[4]) : { mean: realOf(env, args[2]), n: realOf(env, args[3]) }, b = data ? sample(env, args[3] ?? { t: "list", n: "L2" }, args[5]) : { mean: realOf(env, args[4]), n: realOf(env, args[5]) };
		const tail = tailOf(env, args[6]), r = S.twoZTest(s1, s2, a, b, tail);
		report(env, host, "2-SampZTest", [["z", r.z], ["p", r.p], ["x̄₁", a.mean], ["x̄₂", b.mean], ["n₁", a.n], ["n₂", b.n]], [`μ₁${tail}μ₂`]);
		if (wantsDraw(env, args[7])) drawTest(env, host, { of: "z" }, r.z, tail, r.p);
	},
	"2-SampTTest": (env, args, host) => {
		const data = isData(args[0]) || args.length < 6;
		const a = data ? sample(env, args[0], args[2]) : summed(env, args, 0), b = data ? sample(env, args[1] ?? { t: "list", n: "L2" }, args[3]) : summed(env, args, 3), at = data ? 4 : 6;
		const tail = tailOf(env, args[at]), r = S.twoTTest(a, b, tail, wantsDraw(env, args[at + 1]));
		report(env, host, "2-SampTTest", [["t", r.t], ["p", r.p], ["df", r.df], ["x̄₁", a.mean], ["x̄₂", b.mean], ["Sx₁", a.s], ["Sx₂", b.s], ["Sxp", r.Sxp], ["n₁", a.n], ["n₂", b.n]], [`μ₁${tail}μ₂`]);
		if (wantsDraw(env, args[at + 2])) drawTest(env, host, { of: "t", df: r.df }, r.t, tail, r.p);
	},
	"1-PropZTest(": (env, args, host) => {
		const p0 = realOf(env, args[0]), n = realOf(env, args[2]), tail = tailOf(env, args[3]), r = S.onePropZTest(p0, realOf(env, args[1]), n, tail);
		report(env, host, "1-PropZTest", [["z", r.z], ["p", r.p], ["p̂", r.phat], ["n", n]], [`prop${tail}${num10(env, p0)}`]);
		if (wantsDraw(env, args[4])) drawTest(env, host, { of: "z" }, r.z, tail, r.p);
	},
	"2-PropZTest(": (env, args, host) => {
		const [x1, n1, x2, n2] = args.slice(0, 4).map((a) => realOf(env, a)) as [number, number, number, number];
		if (args.length < 4) return fail("ARGUMENT");
		const tail = tailOf(env, args[4]), r = S.twoPropZTest(x1, n1, x2, n2, tail);
		report(env, host, "2-PropZTest", [["z", r.z], ["p", r.p], ["p̂₁", r.p1], ["p̂₂", r.p2], ["p̂", r.phat], ["n₁", n1], ["n₂", n2]], [`p₁${tail}p₂`]);
		if (wantsDraw(env, args[5])) drawTest(env, host, { of: "z" }, r.z, tail, r.p);
	},
	ZInterval: (env, args, host) => {
		const sigma = realOf(env, args[0]), data = isData(args[1]) || args.length < 3;
		const x = data ? sample(env, args[1], args[2]) : { mean: realOf(env, args[1]), n: realOf(env, args[2]), s: NaN };
		interval(env, host, "ZInterval", S.zInterval(sigma, x.mean, x.n, levelOf(env, args[3])), [["x̄", x.mean], ["Sx", Number.isNaN(x.s) ? null : x.s], ["n", x.n]]);
	},
	TInterval: (env, args, host) => {
		const data = isData(args[0]) || args.length < 3, x = data ? sample(env, args[0], args[1]) : summed(env, args, 0);
		interval(env, host, "TInterval", S.tInterval(x, levelOf(env, args[data ? 2 : 3])), [["x̄", x.mean], ["Sx", x.s], ["n", x.n]]);
	},
	"2-SampZInt(": (env, args, host) => {
		const [s1, s2] = [realOf(env, args[0]), realOf(env, args[1])], data = isData(args[2]) || args.length < 6;
		const a = data ? sample(env, args[2], args[4]) : { mean: realOf(env, args[2]), n: realOf(env, args[3]) }, b = data ? sample(env, args[3] ?? { t: "list", n: "L2" }, args[5]) : { mean: realOf(env, args[4]), n: realOf(env, args[5]) };
		interval(env, host, "2-SampZInt", S.twoZInterval(s1, s2, a, b, levelOf(env, args[6])), [["x̄₁", a.mean], ["x̄₂", b.mean], ["n₁", a.n], ["n₂", b.n]]);
	},
	"2-SampTInt": (env, args, host) => {
		const data = isData(args[0]) || args.length < 6;
		const a = data ? sample(env, args[0], args[2]) : summed(env, args, 0), b = data ? sample(env, args[1] ?? { t: "list", n: "L2" }, args[3]) : summed(env, args, 3), at = data ? 4 : 6;
		const r = S.twoTInterval(a, b, levelOf(env, args[at]), wantsDraw(env, args[at + 1]));
		interval(env, host, "2-SampTInt", r, [["df", r.df], ["x̄₁", a.mean], ["x̄₂", b.mean], ["Sx₁", a.s], ["Sx₂", b.s], ["Sxp", r.Sxp], ["n₁", a.n], ["n₂", b.n]]);
	},
	"1-PropZInt(": (env, args, host) => { const n = realOf(env, args[1]), r = S.onePropZInterval(realOf(env, args[0]), n, levelOf(env, args[2])); interval(env, host, "1-PropZInt", r, [["p̂", r.phat], ["n", n]]); },
	"2-PropZInt(": (env, args, host) => {
		if (args.length < 4) return fail("ARGUMENT");
		const [x1, n1, x2, n2] = args.slice(0, 4).map((a) => realOf(env, a)) as [number, number, number, number], r = S.twoPropZInterval(x1, n1, x2, n2, levelOf(env, args[4]));
		interval(env, host, "2-PropZInt", r, [["p̂₁", r.p1], ["p̂₂", r.p2], ["n₁", n1], ["n₂", n2]]);
	},
	"χ²-Test(": (env, args, host) => {
		const observed = value(env, args[0] ?? { t: "mat", n: "[A]" }), into = args[1] ?? { t: "mat", n: "[B]" };
		if (!isMat(observed)) return fail("DATA TYPE");
		const r = S.chi2Test(observed.mat);
		store(env, into, { mat: r.expected });
		report(env, host, "χ²-Test", [["χ²", r.chi2], ["p", r.p], ["df", r.df]]);
		if (wantsDraw(env, args[2])) drawTest(env, host, { of: "χ²", df: r.df }, r.chi2, ">", r.p);
	},
	"χ²GOF-Test(": (env, args, host) => {
		const r = S.chi2Gof(asList(value(env, args[0])), asList(value(env, args[1])), realOf(env, args[2]));
		env.s.lists.CNTRB = r.parts.map(r14);
		report(env, host, "χ²GOF-Test", [["χ²", r.chi2], ["p", r.p], ["df", r.df]], [`CNTRB={${r.parts.slice(0, 3).map((x) => num10(env, x)).join(" ")}${r.parts.length > 3 ? "…" : ""}}`]);
		if (wantsDraw(env, args[3])) drawTest(env, host, { of: "χ²", df: r.df }, r.chi2, ">", r.p);
	},
	"2-SampFTest": (env, args, host) => {
		const data = isData(args[0]) || args.length < 4;
		const a = data ? sample(env, args[0], args[2]) : { mean: NaN, s: realOf(env, args[0]), n: realOf(env, args[1]) }, b = data ? sample(env, args[1] ?? { t: "list", n: "L2" }, args[3]) : { mean: NaN, s: realOf(env, args[2]), n: realOf(env, args[3]) };
		const tail = tailOf(env, args[4]), r = S.twoFTest(a.s, a.n, b.s, b.n, tail);
		report(env, host, "2-SampFTest", [["F", r.F], ["p", r.p], ["Sx₁", a.s], ["Sx₂", b.s], ["n₁", a.n], ["n₂", b.n]], [`σ₁${tail}σ₂`]);
		if (wantsDraw(env, args[5])) drawTest(env, host, { of: "F", a: a.n - 1, b: b.n - 1 }, r.F, tail === "≠" ? ">" : tail, r.p);
	},
	LinRegTTest: (env, args, host) => {
		const { xs, ys, f, rest, save } = pairArgs(env, args), tail = tailOf(env, rest[0]), r = S.linRegT(xs, ys, f, tail);
		save(r.a, r.b);
		report(env, host, "LinRegTTest", [["t", r.t], ["p", r.p], ["df", r.df], ["a", r.a], ["b", r.b], ["s", r.s], ["r²", r.r2], ["r", r.r]], ["y=a+bx", `β${tail}0 and ρ${tail}0`]);
	},
	LinRegTInt: (env, args, host) => {
		const { xs, ys, f, rest, save } = pairArgs(env, args), r = S.linRegTInterval(xs, ys, f, levelOf(env, rest[0]));
		save(r.a, r.b);
		setStats(env, r);
		report(env, host, "LinRegTInt", [["b", r.b], ["df", r.df], ["s", r.s], ["a", r.a], ["r²", r.r2], ["r", r.r]], ["y=a+bx", `(${num10(env, r.lower)},${num10(env, r.upper)})`]);
	},
	"ANOVA(": (env, args, host) => {
		const r = S.anova(args.map((a) => asList(value(env, a))));
		setStats(env, { F: r.F, p: r.p, Sxp: r.Sxp });
		host.report("One-way ANOVA", [...line(env, "F", r.F), ...line(env, "p", r.p), "Factor", ...line(env, " df", r.factorDf), ...line(env, " SS", r.factorSS), ...line(env, " MS", r.factorMS), "Error", ...line(env, " df", r.errorDf), ...line(env, " SS", r.errorSS), ...line(env, " MS", r.errorMS), ...line(env, "Sxp", r.Sxp)]);
	},
};
const num10 = (env: Env, x: number) => formatReal(r14(x), env.numberFormat);
function interval(env: Env, host: Host, title: string, r: { lower: number; upper: number }, values: [string, number | null | undefined][]): void {
	setStats(env, { lower: r.lower, upper: r.upper });
	report(env, host, title, values, [`(${num10(env, r.lower)},${num10(env, r.upper)})`]);
}
function pairArgs(env: Env, args: Ast[]) {
	const list = [...args], target = list.at(-1)?.t === "eq" ? (list.pop() as Ast & { t: "eq" }) : null;
	const xs = asList(value(env, list[0] ?? { t: "list", n: "L1" })), ys = asList(value(env, list[1] ?? { t: "list", n: "L2" }));
	return {
		xs, ys, f: freqOf(env, list[2], xs.length), rest: list.slice(3),
		save: (a: number, b: number) => {
			env.s.regEq = equationRow("LinReg(a+bx)", [a, b]);
			env.s.lists.RESID = ys.map((y, i) => r14(y - a - b * xs[i]!));
			if (target) env.setEquation(target.n, env.s.regEq);
		},
	};
}

// ─── drawing ────────────────────────────────────────────────────────────────

/** Colours are named by number, 10 for blue up to 24, as the calculator has it. */
const colorOf = (env: Env, a: Ast | undefined, otherwise = 0) => { if (!a) return otherwise; const k = intOf(env, a) - 10; return COLORS[k] ? k : fail("DOMAIN"); };
const draw = (env: Env, host: Host, ...items: Env["drawings"]) => { checkWindow(env); env.drawings.push(...items); env.graphStamp++; host.showGraph(); };
const px = (env: Env, x: number, y: number): [number, number] => [xToPx(env, x), yToPx(env, y)];
const bodyOf = (env: Env, a: Ast | undefined) => (x: number) => { if (!a) return fail("ARGUMENT"); env.complexOk = false; try { return env.withVar("X", x, () => asReal(evaluate(env, a))); } catch (error) { if (error instanceof CalcError && error.code !== "SYNTAX") return NaN; throw error; } };
const pixelKey = (r: number, c: number) => r * GRAPH_W + c;
const pixelAt = (env: Env, args: Ast[]): [number, number] => { const [r, c] = [intOf(env, args[0]), intOf(env, args[1])]; return r >= 0 && r < GRAPH_H && c >= 0 && c < GRAPH_W ? [r, c] : fail("DOMAIN"); };
function setPixel(env: Env, r: number, c: number, on: boolean, mark: number, color: number): void {
	const key = pixelKey(r, c);
	if (on) { env.pixels.add(key); env.drawings.push({ d: "dot", x: c, y: r, mark, color }); }
	else { env.pixels.delete(key); env.drawings = env.drawings.filter((d) => !(d.d === "dot" && Math.round(d.x) === c && Math.round(d.y) === r)); }
}
const pixelCommand = (how: "on" | "off" | "change", units: "pt" | "pxl"): Handler => (env, args, host) => {
	checkWindow(env);
	const [r, c] = units === "pxl" ? pixelAt(env, args) : [Math.round(yToPx(env, realOf(env, args[1]))), Math.round(xToPx(env, realOf(env, args[0])))];
	const mark = units === "pt" && args[2] && how !== "change" ? intOf(env, args[2]) : 1;
	const on = how === "change" ? !env.pixels.has(pixelKey(r, c)) : how === "on";
	setPixel(env, r, c, on, mark >= 10 ? 1 : mark, mark >= 10 ? colorOf(env, args[2]) : colorOf(env, args[units === "pt" && how !== "change" ? 3 : 2]));
	env.graphStamp++;
	host.showGraph();
};
const shadeCurve = (shape: (env: Env, args: Ast[]) => Shape, area: (env: Env, lo: number, hi: number, args: Ast[]) => number, scale?: (env: Env, args: Ast[]) => [number, number]): Handler => (env, args, host) => {
	checkWindow(env);
	const lo = realOf(env, args[0]), hi = realOf(env, args[1]), s = shape(env, args), [mu, sigma] = scale?.(env, args) ?? [0, 1];
	const f = (x: number) => heightOf(s)((x - mu) / sigma) / sigma;
	for (const pts of functionRuns(env, f)) env.drawings.push({ d: "line", pts, color: 0 });
	shadeUnder(env, f, lo, hi);
	draw(env, host, { d: "text", x: 6, y: GRAPH_H - 34, text: `Area=${num10(env, area(env, lo, hi, args))}`, color: 2 }, { d: "text", x: 6, y: GRAPH_H - 18, text: `low=${num10(env, lo)}  up=${num10(env, hi)}`, color: 2 });
};
const wholeLine = (env: Env, x: number, slope: number, at: number): [number, number][] => [Number(env.s.sys.Xmin), Number(env.s.sys.Xmax)].map((v) => px(env, v, at + slope * (v - x)));

const DRAWING: Record<string, Handler> = {
	ClrDraw: (env) => env.clearDrawings(),
	"Line(": (env, args, host) => {
		const [a, b, c, d] = args.slice(0, 4).map((v) => realOf(env, v)) as [number, number, number, number];
		if (args.length < 4) return fail("ARGUMENT");
		if (args[4] && realOf(env, args[4]) === 0) {
			const [p, q] = [px(env, a, b), px(env, c, d)];
			env.drawings = env.drawings.filter((v) => !(v.d === "line" && v.pts.length === 2 && JSON.stringify(v.pts) === JSON.stringify([p, q])));
			return draw(env, host);
		}
		draw(env, host, { d: "line", pts: [px(env, a, b), px(env, c, d)], color: colorOf(env, args[5]) });
	},
	Horizontal: (env, args, host) => { const y = yToPx(env, realOf(env, args[0])); draw(env, host, { d: "line", pts: [[0, y], [GRAPH_W, y]], color: colorOf(env, args[1]) }); },
	Vertical: (env, args, host) => { const x = xToPx(env, realOf(env, args[0])); draw(env, host, { d: "line", pts: [[x, 0], [x, GRAPH_H]], color: colorOf(env, args[1]) }); },
	"Tangent(": (env, args, host) => {
		const f = bodyOf(env, args[0]), x = realOf(env, args[1]), y = f(x), slope = (f(x + 1e-3) - f(x - 1e-3)) / 2e-3;
		if (!Number.isFinite(y) || !Number.isFinite(slope)) return fail("DOMAIN");
		const b = r14(y - slope * x);
		draw(env, host, { d: "line", pts: functionRuns(env, f).flat(), color: 0 }, { d: "line", pts: wholeLine(env, x, slope, y), color: colorOf(env, args[2], 1) }, { d: "text", x: 6, y: GRAPH_H - 18, text: `y=${num10(env, slope)}x${b < 0 ? "−" : "+"}${num10(env, Math.abs(b))}`, color: 2 });
	},
	DrawF: (env, args, host) => draw(env, host, ...functionRuns(env, bodyOf(env, args[0])).map((pts) => ({ d: "line" as const, pts, color: colorOf(env, args[1]) }))),
	DrawInv: (env, args, host) => {
		const f = bodyOf(env, args[0]), { Ymin, Ymax } = env.s.sys as Record<string, number>;
		draw(env, host, { d: "line", pts: Array.from({ length: 331 }, (_, i) => Ymin! + ((Ymax! - Ymin!) * i) / 330).flatMap((v) => { const x = f(v); return Number.isFinite(x) ? [px(env, x, v)] : []; }), color: colorOf(env, args[1]) });
	},
	"Shade(": (env, args, host) => {
		checkWindow(env);
		const low = bodyOf(env, args[0]), high = bodyOf(env, args[1]);
		const from = args[2] ? Math.max(0, xToPx(env, realOf(env, args[2]))) : 0, to = args[3] ? Math.min(GRAPH_W - 1, xToPx(env, realOf(env, args[3]))) : GRAPH_W - 1;
		const color = colorOf(env, args[6]);
		let top: [number, number][] = [], bottom: [number, number][] = [];
		const flush = () => { if (top.length > 1) env.drawings.push({ d: "area", pts: [...top, ...bottom.reverse()], color }); top = []; bottom = []; };
		for (let c = from; c <= to + 1e-9; c += 0.5) {
			const x = env.s.sys.Xmin! + c * env.sys("ΔX"), [a, b] = [low(x), high(x)];
			if (a < b) { top.push([c, Math.max(-50, yToPx(env, b))]); bottom.push([c, Math.min(GRAPH_H + 50, yToPx(env, a))]); } else flush();
		}
		flush();
		draw(env, host);
	},
	"Circle(": (env, args, host) => { const [x, y, r] = [realOf(env, args[0]), realOf(env, args[1]), realOf(env, args[2])]; const [cx, cy] = px(env, x, y); draw(env, host, { d: "circle", x: cx, y: cy, rx: Math.abs(r / env.sys("ΔX")), ry: Math.abs(r / env.sys("ΔY")), color: colorOf(env, args[3]) }); },
	"Text(": (env, args, host) => {
		const list = realOf(env, args[0]) === -1 && args.length > 3 ? args.slice(1) : args;
		const [r, c] = [realOf(env, list[0]), realOf(env, list[1])];
		draw(env, host, { d: "text", x: c, y: r, text: list.slice(2).map((a) => rowText(showValue(env, evaluate(env, a)))).join(""), color: (env.s.sys.textColor ?? 12) - 10 });
	},
	"TextColor(": (env, args) => { env.s.sys.textColor = colorOf(env, args[0]) + 10; },
	BackgroundOn: (env, args, host) => { env.s.sys.background = colorOf(env, args[0]) + 10; draw(env, host); },
	BackgroundOff: (env) => { delete env.s.sys.background; env.graphStamp++; },
	BorderColor: (env, args) => { env.s.sys.border = intOf(env, args[0]); env.graphStamp++; },
	"Pt-On(": pixelCommand("on", "pt"), "Pt-Off(": pixelCommand("off", "pt"), "Pt-Change(": pixelCommand("change", "pt"),
	"Pxl-On(": pixelCommand("on", "pxl"), "Pxl-Off(": pixelCommand("off", "pxl"), "Pxl-Change(": pixelCommand("change", "pxl"),
	"ShadeNorm(": shadeCurve(() => ({ of: "z" }), (env, lo, hi, args) => normalcdf(lo, hi, args[2] ? realOf(env, args[2]) : 0, args[3] ? realOf(env, args[3]) : 1), (env, args) => [args[2] ? realOf(env, args[2]) : 0, args[3] ? realOf(env, args[3]) : 1]),
	"Shade_t(": shadeCurve((env, args) => ({ of: "t", df: realOf(env, args[2]) }), (env, lo, hi, args) => tcdf(lo, hi, realOf(env, args[2]))),
	"Shadeχ²(": shadeCurve((env, args) => ({ of: "χ²", df: realOf(env, args[2]) }), (env, lo, hi, args) => chi2cdf(lo, hi, realOf(env, args[2]))),
	"ShadeF(": shadeCurve((env, args) => ({ of: "F", a: realOf(env, args[2]), b: realOf(env, args[3]) }), (env, lo, hi, args) => fcdf(lo, hi, realOf(env, args[2]), realOf(env, args[3]))),
	StorePic: (env, args) => { env.s.pictures[String(intOf(env, args[0]))] = structuredClone(env.drawings); },
	RecallPic: (env, args, host) => draw(env, host, ...(env.s.pictures[String(intOf(env, args[0]))] ?? fail("UNDEFINED"))),
	StoreGDB: (env, args) => { const { eqs, sys, mode, format } = env.s; env.s.databases[`gdb${intOf(env, args[0])}`] = structuredClone({ eqs, sys, graph: mode.graph, format }); },
	RecallGDB: (env, args, host) => {
		const kept = env.s.databases[`gdb${intOf(env, args[0])}`] as { eqs: Saved["eqs"]; sys: Saved["sys"]; graph: Saved["mode"]["graph"]; format: Saved["format"] } | undefined;
		if (!kept) return fail("UNDEFINED");
		const { eqs, sys, graph, format } = structuredClone(kept);
		Object.assign(env.s, { eqs, sys, format });
		env.s.mode.graph = graph;
		env.redraw();
		host.showGraph();
	},
};

// ─── settings, lists, memory ────────────────────────────────────────────────

const mode = (change: Partial<Saved["mode"]>): Handler => (env) => { Object.assign(env.s.mode, change); env.redraw(); };
const format = (change: Partial<Saved["format"]>): Handler => (env) => { Object.assign(env.s.format, change); env.graphStamp++; };
const PLOT_TYPES: Record<string, Plot["type"]> = { "Scatter": "scatter", "xyLine": "line", "Histogram": "histogram", "ModBoxplot": "boxOutliers", "Boxplot": "box", "NormProbPlot": "normal" };
export const PLOT_TYPE_TOKENS = Object.keys(PLOT_TYPES);
const LINE_STYLES: LineStyle[] = ["thin", "thick", "above", "below", "path", "animate", "dotThick", "dotThin"];
const sorter = (up: boolean): Handler => (env, args) => {
	const names = args.map(listNameOf), lists = names.map((n) => env.s.lists[n] ?? fail("UNDEFINED"));
	if (lists.length === 0) return fail("ARGUMENT");
	if (lists.some((l) => l.length !== lists[0]!.length)) return fail("DIMENSION MISMATCH");
	const order = lists[0]!.map((_, i) => i).sort((a, b) => (up ? 1 : -1) * (re(lists[0]![a]!) - re(lists[0]![b]!)) || a - b);
	names.forEach((n, k) => { env.s.lists[n] = order.map((i) => lists[k]![i]!); });
	env.touch();
};
export const EMPTY_LISTS = ["L1", "L2", "L3", "L4", "L5", "L6"];
const switchFunctions = (on: boolean): Handler => (env, args) => {
	const names = NAMES_OF[env.s.mode.graph], pick = args.map((a) => intOf(env, a));
	for (const [i, n] of names.entries()) if (pick.length === 0 || pick.includes((i + 1) % 10)) env.s.eqs[n]!.on = on;
	env.redraw();
};
const switchPlots = (on: boolean): Handler => (env, args) => { const pick = args.map((a) => intOf(env, a)); env.s.plots.forEach((p, i) => { if (pick.length === 0 || pick.includes(i + 1)) p.on = on; }); env.redraw(); };
const setPlot = (index: number): Handler => (env, args, _host, rest) => {
	const type = PLOT_TYPES[rest.find((n) => typeof n === "string" && n in PLOT_TYPES) as string] ?? fail("ARGUMENT");
	const lists = args.filter((a): a is Ast & { t: "list" } => a.t === "list").map((a) => a.n);
	const paired = type === "scatter" || type === "line";
	const plot = env.s.plots[index]!;
	const last = rest.at(-1) === ")" ? rest.at(-2) : rest.at(-1);
	Object.assign(plot, { on: true, type, x: lists[0] ?? "L1", y: paired ? lists[1] ?? "L2" : plot.y, freq: paired ? "1" : lists[1] ?? "1", mark: last === "+" ? "+" : last === "·" ? "·" : "□" });
	env.redraw();
};

const SETTINGS: Record<string, Handler> = {
	Normal: mode({ notation: "Normal" }), Sci: mode({ notation: "Sci" }), Eng: mode({ notation: "Eng" }), Float: mode({ fix: null }),
	Fix: (env, args) => { const n = intOf(env, args[0]); if (n < 0 || n > 9) fail("DOMAIN"); env.s.mode.fix = n; },
	Radian: mode({ angle: "Radian" }), Degree: mode({ angle: "Degree" }), Func: mode({ graph: "Function" }), Param: mode({ graph: "Parametric" }), Polar: mode({ graph: "Polar" }), Seq: mode({ graph: "Seq" }),
	Real: mode({ complex: "Real" }), "a+bi": mode({ complex: "a+bi" }), "re^θi": mode({ complex: "re^θi" }), Sequential: mode({ simul: false }), Simul: mode({ simul: true }), Full: mode({ screen: "Full" }), Horiz: mode({ screen: "Horizontal" }), "G-T": mode({ screen: "Graph-Table" }),
	MATHPRINT: mode({ mathPrint: true }), CLASSIC: mode({ mathPrint: false }), "n/d": mode({ fractionType: "n/d" }), "Un/d": mode({ fractionType: "Un/d" }), AUTO: mode({ answers: "Auto" }), DEC: mode({ answers: "Dec" }), "FRAC-APPROX": mode({ answers: "Frac-Approx" }),
	DiagnosticOn: mode({ diagnostics: true }), DiagnosticOff: mode({ diagnostics: false }), "STATWIZARD ON": mode({ wizards: true }), "STATWIZARD OFF": mode({ wizards: false }),
	Connected: (env) => { for (const e of Object.values(env.s.eqs)) e.style = "thick"; env.redraw(); }, Dot: (env) => { for (const e of Object.values(env.s.eqs)) e.style = "dotThick"; env.redraw(); }, Thin: (env) => { for (const e of Object.values(env.s.eqs)) e.style = "thin"; env.redraw(); }, "Dot-Thin": (env) => { for (const e of Object.values(env.s.eqs)) e.style = "dotThin"; env.redraw(); },
	RectGC: format({ polar: false }), PolarGC: format({ polar: true }), CoordOn: format({ coords: true }), CoordOff: format({ coords: false }), GridOff: format({ grid: "Off" }), GridDot: format({ grid: "Dot" }), GridLine: format({ grid: "Line" }), AxesOn: format({ axes: true }), AxesOff: format({ axes: false }), LabelOn: format({ labels: true }), LabelOff: format({ labels: false }), ExprOn: format({ expr: true }), ExprOff: format({ expr: false }),
	FnOn: switchFunctions(true), FnOff: switchFunctions(false), PlotsOn: switchPlots(true), PlotsOff: switchPlots(false), "Plot1(": setPlot(0), "Plot2(": setPlot(1), "Plot3(": setPlot(2),
	"GraphStyle(": (env, args) => { const name = NAMES_OF[env.s.mode.graph][(intOf(env, args[0]) + 9) % 10] ?? fail("DOMAIN"); env.s.eqs[name]!.style = LINE_STYLES[intOf(env, args[1])] ?? fail("DOMAIN"); env.redraw(); },
	"GraphColor(": (env, args) => { const name = NAMES_OF[env.s.mode.graph][(intOf(env, args[0]) + 9) % 10] ?? fail("DOMAIN"); env.s.eqs[name]!.color = colorOf(env, args[1]); env.redraw(); },
	"IndpntAuto": (env) => { env.s.tableAsk.x = false; }, "IndpntAsk": (env) => { env.s.tableAsk.x = true; }, "DependAuto": (env) => { env.s.tableAsk.y = false; }, "DependAsk": (env) => { env.s.tableAsk.y = true; },

	"SortA(": sorter(true), "SortD(": sorter(false),
	ClrList: (env, args) => { for (const a of args) env.s.lists[listNameOf(a)] = []; env.touch(); },
	ClrAllLists: (env) => { for (const n of Object.keys(env.s.lists)) env.s.lists[n] = []; env.touch(); },
	SetUpEditor: (env, args) => { env.s.editorLists = args.length ? args.map(listNameOf) : [...EMPTY_LISTS]; for (const n of env.s.editorLists) env.s.lists[n] ??= []; },
	"Fill(": (env, args) => { const x = value(env, args[0]), into = args[1]; if (into?.t === "list") env.s.lists[into.n] = (env.s.lists[into.n] ?? fail("UNDEFINED")).map(() => x as Num); else if (into?.t === "mat") env.s.mats[into.n] = (env.s.mats[into.n] ?? fail("UNDEFINED")).map((r) => r.map(() => asReal(x))); else fail("DATA TYPE"); env.touch(); },
	"List▸matr(": (env, args) => { const to = args.at(-1), lists = args.slice(0, -1).map((a) => asList(value(env, a))), size = Math.max(...lists.map((l) => l.length)); if (to?.t !== "mat" || lists.length === 0) return fail("ARGUMENT"); store(env, to, { mat: Array.from({ length: size }, (_, r) => lists.map((l) => l[r] ?? 0)) }); },
	"Matr▸list(": (env, args) => {
		const m = value(env, args[0]);
		if (!isMat(m)) return fail("DATA TYPE");
		if (args[1] && args[1].t !== "list") { env.s.lists[listNameOf(args[2])] = m.mat.map((r) => r[intOf(env, args[1]) - 1] ?? fail("INVALID DIMENSION")); return; }
		args.slice(1).forEach((a, c) => { env.s.lists[listNameOf(a)] = m.mat.map((r) => r[c] ?? fail("INVALID DIMENSION")); });
	},
	"Select(": (env, args) => { const plot = env.s.plots.find((p) => p.on && (p.type === "scatter" || p.type === "line")) ?? fail("STAT PLOT"); const { Xmin, Xmax } = env.s.sys as Record<string, number>; const xs = env.s.lists[plot.x]!, ys = env.s.lists[plot.y]!; const keep = xs.map((_, i) => i).filter((i) => re(xs[i]!) >= Xmin! && re(xs[i]!) <= Xmax!); env.s.lists[listNameOf(args[0])] = keep.map((i) => xs[i]!); env.s.lists[listNameOf(args[1])] = keep.map((i) => ys[i]!); },
	DelVar: (env, args) => {
		const a = args[0];
		switch (a?.t) {
			case "var": delete env.s.vars[a.n]; break;
			case "list": if (EMPTY_LISTS.includes(a.n)) env.s.lists[a.n] = []; else { delete env.s.lists[a.n]; env.s.editorLists = env.s.editorLists.filter((n) => n !== a.n); } break;
			case "mat": delete env.s.mats[a.n]; break;
			case "str": delete env.s.strs[a.n]; break;
			case "eq": env.setEquation(a.n, []); break;
			default: return fail("SYNTAX");
		}
		env.touch();
	},
	Archive: () => {}, UnArchive: () => {}, ClearEntries: () => {},
	ClrTable: () => {},
	"String▸Equ(": (env, args) => store(env, args[1] ?? fail("ARGUMENT"), value(env, args[0])),
	"Equ▸String(": (env, args) => { const from = args[0], to = args[1]; if (from?.t !== "eq" || to?.t !== "str") return fail("DATA TYPE"); env.s.strs[to.n] = copyRow(env.s.eqs[from.n]?.row ?? fail("UNDEFINED")); },
	"Pmt_End": (env) => { env.s.sys.begin = 0; }, "Pmt_Bgn": (env) => { env.s.sys.begin = 1; },
	"randSeed": (env, args) => env.seedRandom(realOf(env, args[0])),
};
const copyRow = (row: Row): Row => structuredClone(row);

const REGRESSIONS: S.RegressionKind[] = ["Med-Med", "LinReg(ax+b)", "QuadReg", "CubicReg", "QuartReg", "LinReg(a+bx)", "LnReg", "ExpReg", "PwrReg", "Logistic", "SinReg"];
const HANDLERS: Record<string, Handler> = {
	"1-Var Stats": oneVarStats, "2-Var Stats": twoVarStats,
	...Object.fromEntries(REGRESSIONS.map((kind) => [kind, regression(kind)])),
	...TESTS, ...DRAWING, ...SETTINGS,
	...Object.fromEntries(ZOOMS.map((name): [string, Handler] => [name, (env, _args, host) => { zoom(env, name); if (name !== "ZoomSto") host.showGraph(); }])),
	ClrHome: (_env, _args, host) => host.clear(),
	DispGraph: (env, _args, host) => { checkWindow(env); host.showGraph(); },
	DispTable: (_env, _args, host) => host.showTable(),
	Disp: (env, args, host) => { for (const a of args) { const v = evaluate(env, a); host.print(showValue(env, v), !isStr(v)); } },
	"Output(": (env, args, host) => { const [r, c] = [intOf(env, args[0]), intOf(env, args[1])]; if (r < 1 || r > 10 || c < 1 || c > 26) fail("DOMAIN"); host.output(r, c, showValue(env, value(env, args[2]))); },
};
/** Instructions that steer a program rather than do something themselves. */
const CONTROL = ["If", "Then", "Else", "For(", "While", "Repeat", "End", "Pause", "Lbl", "Goto", "Wait", "IS>(", "DS<(", "Menu(", "prgm", "Return", "Stop", "Input", "Prompt"];
export const COMMAND_TOKENS = [...Object.keys(HANDLERS), ...CONTROL];
const COMMANDS = new Set(COMMAND_TOKENS);
export const isCommand = (token: string) => COMMANDS.has(token);
/** Plot( takes words the reader doesn't know: they are swapped for a number. */
const plotWords = (row: Row): Row => (typeof row[0] === "string" && /^Plot\d\($/.test(row[0]) ? row.map((n, i) => (typeof n === "string" && (PLOT_TYPES[n] || n === "□" || n === "·" || (n === "+" && row[i - 1] === ",")) ? "0" : n)) : row);

// ─── running ────────────────────────────────────────────────────────────────

interface Step { row: Row; line: number; read?: Statement; word: string }
class Stop extends Error {}
class Return extends Error {}

const compiled = new WeakMap<Row[], Step[]>();
function steps(lines: Row[]): Step[] {
	const known = compiled.get(lines);
	if (known) return known;
	const out = lines.flatMap((text, i) => splitStatements(text).filter((r) => r.length).map((row): Step => ({ row, line: i, word: typeof row[0] === "string" ? row[0] : "" })));
	compiled.set(lines, out);
	return out;
}
const labelOf = (row: Row) => row.slice(1).filter((n) => n !== ")").map((n) => (typeof n === "string" ? n : "")).join("");

/** Where a mistake is, so "Goto" can take the learner there. */
export interface Place { program: string | null; line: number }
export const placeOf = new WeakMap<CalcError, Place>();

export interface Finished { value: Value | null; show: Show }

/** Run lines: a program's, or the one on the home screen. */
function* runLines(env: Env, host: Host, lines: Row[], program: string | null): Running<Finished> {
	const list = steps(lines);
	const blocks: { kind: "for" | "while" | "repeat" | "then"; at: number; name?: string; end?: number; by?: number }[] = [];
	let last: Finished = { value: null, show: "dec" };
	let pc = 0;
	const read = (step: Step) => (step.read ??= readStatement(plotWords(step.row), isCommand));
	const argsOf = (step: Step) => { const s = read(step); return s.t === "cmd" ? s.args : []; };
	const truthy = (a: Ast | undefined) => { const v = compute(env, [], a ?? fail("ARGUMENT")); return asReal(v) !== 0; };
	/** Past the End (or Else) that closes the block starting before `from`. */
	const skip = (from: number, orElse = false): number => {
		let depth = 0;
		for (let i = from; i < list.length; i++) {
			const { word } = list[i]!;
			if (word === "For(" || word === "While" || word === "Repeat" || word === "Then") depth++;
			else if (word === "Else" && depth === 0 && orElse) { blocks.push({ kind: "then", at: i }); return i + 1; }
			else if (word === "End") { if (depth === 0) return i + 1; depth--; }
		}
		return list.length;
	};
	const jump = (label: string) => { const at = list.findIndex((s) => s.word === "Lbl" && labelOf(s.row) === label); return at < 0 ? fail("LABEL") : at + 1; };

	while (pc < list.length) {
		const step = list[pc]!;
		try {
			// A chance to draw, and for ON to stop an endless loop.
			if (program !== null) yield { io: "tick" };
			pc++;
			env.complexOk = env.s.mode.complex !== "Real" || step.row.includes("i");
			env.depth = 0;
			const s = read(step);
			if (s.t === "expr") {
				const v = compute(env, step.row, s.e);
				if (s.to) store(env, s.to, v);
				if (!isStr(v) || !s.to) env.s.ans = v;
				last = { value: v, show: showFor(env, step.row, s.as, v) };
				continue;
			}
			last = { value: null, show: "dec" };
			const { args } = s;
			switch (s.name) {
				case "If": {
					const yes = truthy(args[0]), block = list[pc]?.word === "Then";
					if (yes) { if (block) { blocks.push({ kind: "then", at: pc }); pc++; } }
					else pc = block ? skip(pc + 1, true) : pc + 1;
					break;
				}
				case "Then": fail("SYNTAX"); break;
				case "Else": { blocks.pop(); pc = skip(pc); break; }
				case "For(": {
					const v = args[0], by = args[3] ? realOf(env, args[3]) : 1;
					if (v?.t !== "var" || args.length < 3) return fail("ARGUMENT");
					const from = realOf(env, args[1]), end = realOf(env, args[2]);
					if (by === 0) return fail("INCREMENT");
					env.s.vars[v.n] = from;
					if (by > 0 ? from > end : from < end) pc = skip(pc);
					else blocks.push({ kind: "for", at: pc, name: v.n, end, by });
					break;
				}
				case "While": if (truthy(args[0])) blocks.push({ kind: "while", at: pc - 1 }); else pc = skip(pc); break;
				case "Repeat": blocks.push({ kind: "repeat", at: pc - 1 }); break;
				case "End": {
					const block = blocks.pop() ?? fail("SYNTAX");
					if (block.kind === "for") {
						const next = r14(re(env.s.vars[block.name!] ?? 0) + block.by!);
						env.s.vars[block.name!] = next;
						if (block.by! > 0 ? next <= block.end! : next >= block.end!) { blocks.push(block); pc = block.at; }
					} else if (block.kind === "while") pc = block.at;
					else if (block.kind === "repeat" && !truthy(argsOf(list[block.at]!)[0])) { blocks.push(block); pc = block.at + 1; }
					break;
				}
				case "Lbl": break;
				case "Goto": pc = jump(labelOf(step.row)); break;
				case "IS>(": case "DS<(": {
					const v = args[0], limit = realOf(env, args[1]), up = s.name === "IS>(";
					if (v?.t !== "var") return fail("ARGUMENT");
					const next = r14(re(env.s.vars[v.n] ?? 0) + (up ? 1 : -1));
					env.s.vars[v.n] = next;
					if (up ? next > limit : next < limit) pc++;
					break;
				}
				case "Pause": {
					const v = args[0] ? compute(env, step.row, args[0]) : null;
					yield { io: "pause", value: v === null ? null : showValue(env, v) };
					break;
				}
				case "Wait": yield { io: "wait", ms: Math.max(0, Math.min(100, realOf(env, args[0]))) * 1000 }; break;
				case "Menu(": {
					const parts: Row[] = [[]];
					let quoted = false;
					for (const node of s.rest) { if (node === "\"") quoted = !quoted; else if (node === "," && !quoted) parts.push([]); else if (!(node === ")" && !quoted)) parts.at(-1)!.push(node); }
					const texts = parts.map(rowText);
					const items = texts.slice(1).filter((_, i) => i % 2 === 0), labels = texts.slice(1).filter((_, i) => i % 2 === 1);
					if (items.length === 0 || items.length !== labels.length) return fail("ARGUMENT");
					const pick = yield { io: "menu", title: texts[0]!, items };
					blocks.length = 0;
					pc = jump(labels[pick as number]!);
					break;
				}
				case "Input": case "Prompt": {
					if (args.length === 0) { host.showGraph(); yield { io: "pause", value: null }; break; }
					const targets = s.name === "Prompt" ? args : [args.at(-1)!];
					for (const [i, to] of targets.entries()) {
						const prompt: Row = s.name === "Prompt" ? [...(splitCommas(s.rest)[i] ?? []), "=", "?"] : args.length > 1 ? asStr(value(env, args[0])) : ["?"];
						const typed = (yield { io: "input", prompt, text: to.t === "str" }) as Row;
						store(env, to, to.t === "str" ? { str: typed.filter((n) => n !== "\"") } : to.t === "eq" && typed[0] !== "\"" ? { str: typed } : compute(env, typed, readExpr(typed)));
					}
					break;
				}
				case "prgm": last = yield* runProgram(env, host, rowText(s.rest)); break;
				case "Return": throw new Return();
				case "Stop": throw new Stop();
				default: HANDLERS[s.name]!(env, args, host, step.row.slice(1));
			}
		} catch (error) {
			const known = error instanceof RangeError ? new CalcError("MEMORY") : error;
			if (known instanceof CalcError && !placeOf.has(known)) placeOf.set(known, { program, line: step.line });
			throw known;
		}
	}
	return last;
}
const splitCommas = (row: Row): Row[] => row.reduce<Row[]>((out, node: Node) => { if (node === ",") out.push([]); else out.at(-1)!.push(node); return out; }, [[]]);

function* runProgram(env: Env, host: Host, name: string): Running<Finished> {
	const program = env.program(name) ?? fail("UNDEFINED");
	try { return yield* runLines(env, host, program.lines, name); }
	catch (error) { if (error instanceof Return) return { value: null, show: "dec" }; throw error; }
}
/** One entry from the home screen. */
export function* runEntry(env: Env, host: Host, row: Row): Running<Finished> {
	try { return yield* runLines(env, host, [row], null); }
	catch (error) { if (error instanceof Stop || error instanceof Return) return { value: null, show: "dec" }; throw error; }
}
