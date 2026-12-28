/** Summary statistics, regressions, tests and intervals. */

import { chi2cdf, fcdf, invNorm, invT, normalcdf, tcdf } from "./dist.ts";
import { fail, isInt } from "./num.ts";

export type Results = Record<string, number>;
const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
const dot = (xs: readonly number[], ys: readonly number[]) => xs.reduce((a, x, i) => a + x * ys[i]!, 0);

/** More points than this are not written out one by one. */
const MOST_POINTS = 200_000;
/** Every value as often as its frequency says; null when a frequency is not a
 *  whole number (then there are no quartiles). */
function expand(xs: readonly number[], freq: readonly number[]): number[] | null {
	if (freq.some((f) => !isInt(f)) || sum(freq) > MOST_POINTS) return null;
	return xs.flatMap((x, i) => Array.from({ length: Math.round(freq[i]!) }, () => x)).sort((a, b) => a - b);
}
export const medianOf = (sorted: readonly number[]): number => {
	const mid = sorted.length >> 1;
	return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

export interface OneVar { mean: number; sum: number; sumSq: number; Sx: number | null; sigma: number; n: number; five: [min: number, q1: number, med: number, q3: number, max: number] | null }
export function oneVar(xs: readonly number[], freq: readonly number[] = xs.map(() => 1)): OneVar {
	if (xs.length !== freq.length) return fail("DIMENSION MISMATCH");
	const n = sum(freq);
	if (xs.length === 0 || !(n > 0) || freq.some((f) => f < 0)) return fail("STAT");
	const total = dot(xs, freq);
	const mean = total / n;
	const spread = sum(xs.map((x, i) => freq[i]! * (x - mean) ** 2));
	const all = expand(xs, freq);
	return {
		mean, n, sum: total, sumSq: sum(xs.map((x, i) => freq[i]! * x * x)),
		Sx: n > 1 && isInt(n) ? Math.sqrt(spread / (n - 1)) : null,
		sigma: Math.sqrt(spread / n),
		five: all && [
			all[0]!,
			all.length === 1 ? all[0]! : medianOf(all.slice(0, all.length >> 1)),
			medianOf(all),
			all.length === 1 ? all[0]! : medianOf(all.slice((all.length + 1) >> 1)),
			all.at(-1)!,
		],
	};
}

// ─── regressions ────────────────────────────────────────────────────────────

export type RegressionKind = "LinReg(ax+b)" | "LinReg(a+bx)" | "QuadReg" | "CubicReg" | "QuartReg" | "LnReg" | "ExpReg" | "PwrReg" | "Logistic" | "SinReg" | "Med-Med";
export interface Fit {
	/** a, b, c… in the order they are shown. */
	coef: number[];
	/** The equation as shown on the result screen. */
	form: string;
	predict: (x: number) => number;
	r?: number;
	r2?: number;
	/** Shown as R² (no r) for curves. */
	R2?: number;
}

/** Least squares by QR, so a high power of a large x stays accurate. */
export function leastSquares(rows: number[][], y: readonly number[], weight: readonly number[]): number[] {
	const m = rows.length, n = rows[0]!.length;
	const a = rows.map((row, i) => [...row.map((v) => v * Math.sqrt(weight[i]!)), y[i]! * Math.sqrt(weight[i]!)]);
	const size = Array.from({ length: n }, (_, j) => Math.hypot(...a.map((row) => row[j]!)) || 1);
	for (const row of a) for (let j = 0; j < n; j++) row[j]! /= size[j]!;
	for (let k = 0; k < n; k++) {
		const norm = Math.hypot(...a.slice(k).map((row) => row[k]!));
		if (norm < 1e-12) return fail("STAT");
		const alpha = a[k]![k]! > 0 ? -norm : norm;
		const v = a.slice(k).map((row, i) => row[k]! - (i === 0 ? alpha : 0));
		const vv = dot(v, v);
		for (let j = k; j <= n; j++) {
			const s = (2 * v.reduce((acc, vi, i) => acc + vi * a[k + i]![j]!, 0)) / vv;
			for (let i = k; i < m; i++) a[i]![j]! -= s * v[i - k]!;
		}
	}
	const out = new Array<number>(n).fill(0);
	for (let k = n - 1; k >= 0; k--) {
		let s = a[k]![n]!;
		for (let j = k + 1; j < n; j++) s -= a[k]![j]! * out[j]!;
		out[k] = s / a[k]![k]!;
	}
	return out.map((v, j) => v / size[j]!);
}

function line(xs: readonly number[], ys: readonly number[], w: readonly number[]) {
	const n = sum(w), mx = dot(xs, w) / n, my = dot(ys, w) / n;
	const sxx = sum(xs.map((x, i) => w[i]! * (x - mx) ** 2));
	const syy = sum(ys.map((y, i) => w[i]! * (y - my) ** 2));
	const sxy = sum(xs.map((x, i) => w[i]! * (x - mx) * (ys[i]! - my)));
	if (sxx === 0 || n < 2) return fail("STAT");
	const slope = sxy / sxx;
	const r = syy === 0 ? 1 : sxy / Math.sqrt(sxx * syy);
	return { slope, start: my - slope * mx, r, r2: r * r };
}

const rSquared = (ys: readonly number[], w: readonly number[], predicted: readonly number[]) => {
	const my = dot(ys, w) / sum(w);
	const total = sum(ys.map((y, i) => w[i]! * (y - my) ** 2));
	return total === 0 ? 1 : 1 - sum(ys.map((y, i) => w[i]! * (y - predicted[i]!) ** 2)) / total;
};

/** Levenberg–Marquardt with a numeric slope, from the best of some starts. */
function curveFit(f: (x: number, p: number[]) => number, starts: number[][], xs: readonly number[], ys: readonly number[], w: readonly number[], rounds: number): number[] {
	const cost = (p: number[]) => { const c = sum(xs.map((x, i) => w[i]! * (ys[i]! - f(x, p)) ** 2)); return Number.isFinite(c) ? c : Infinity; };
	let best = starts[0]!, bestCost = Infinity;
	for (const start of starts) {
		let p = start, now = cost(p), damp = 1e-3;
		if (now === Infinity) continue;
		for (let round = 0; round < rounds && damp < 1e12; round++) {
			const slopes = xs.map((x) => p.map((v, j) => {
				const h = Math.max(1e-7, Math.abs(v) * 1e-7);
				const shifted = (d: number) => f(x, p.map((u, k) => (k === j ? u + d : u)));
				return (shifted(h) - shifted(-h)) / (2 * h);
			}));
			const left = xs.map((x, i) => ys[i]! - f(x, p));
			const scale = p.map((_, j) => Math.sqrt(sum(slopes.map((row, i) => w[i]! * row[j]! ** 2))) || 1e-9);
			let step: number[];
			try {
				step = leastSquares(
					[...slopes, ...p.map((_, j) => p.map((__, k) => (j === k ? Math.sqrt(damp) * scale[j]! : 0)))],
					[...left, ...p.map(() => 0)], [...w, ...p.map(() => 1)]);
			} catch { break; }
			const next = p.map((v, j) => v + step[j]!);
			const nextCost = cost(next);
			if (nextCost <= now) {
				const done = now - nextCost <= 1e-15 * now;
				p = next; now = nextCost; damp = Math.max(1e-14, damp / 10);
				if (done) break;
			} else damp *= 10;
		}
		if (now < bestCost * (1 - 1e-9)) { best = p; bestCost = now; }
	}
	return bestCost === Infinity ? fail("STAT") : best;
}

export function regress(kind: RegressionKind, xs: readonly number[], ys: readonly number[], freq: readonly number[] = xs.map(() => 1), options: { period?: number; iterations?: number } = {}): Fit {
	if (xs.length !== ys.length || xs.length !== freq.length) return fail("DIMENSION MISMATCH");
	const keep = xs.map((_, i) => i).filter((i) => freq[i]! > 0);
	const x = keep.map((i) => xs[i]!), y = keep.map((i) => ys[i]!), w = keep.map((i) => freq[i]!);
	const need = { "LinReg(ax+b)": 2, "LinReg(a+bx)": 2, QuadReg: 3, CubicReg: 4, QuartReg: 5, LnReg: 2, ExpReg: 2, PwrReg: 2, Logistic: 3, SinReg: 4, "Med-Med": 3 }[kind];
	if (sum(w) < need) return fail("STAT");
	const positive = (values: readonly number[]) => { if (values.some((v) => v <= 0)) fail("DOMAIN"); return values.map(Math.log); };

	switch (kind) {
		case "LinReg(ax+b)": { const l = line(x, y, w); return { coef: [l.slope, l.start], form: "y=ax+b", r: l.r, r2: l.r2, predict: (t) => l.slope * t + l.start }; }
		case "LinReg(a+bx)": { const l = line(x, y, w); return { coef: [l.start, l.slope], form: "y=a+bx", r: l.r, r2: l.r2, predict: (t) => l.start + l.slope * t }; }
		case "LnReg": { const l = line(positive(x), y, w); return { coef: [l.start, l.slope], form: "y=a+blnx", r: l.r, r2: l.r2, predict: (t) => l.start + l.slope * Math.log(t) }; }
		case "ExpReg": { const l = line(x, positive(y), w), a = Math.exp(l.start), b = Math.exp(l.slope); return { coef: [a, b], form: "y=a*b^x", r: l.r, r2: l.r2, predict: (t) => a * b ** t }; }
		case "PwrReg": { const l = line(positive(x), positive(y), w), a = Math.exp(l.start); return { coef: [a, l.slope], form: "y=a*x^b", r: l.r, r2: l.r2, predict: (t) => a * t ** l.slope }; }
		case "QuadReg": case "CubicReg": case "QuartReg": {
			const degree = need - 1;
			if (new Set(x).size < need) return fail("STAT");
			// Fitted around the middle of the data, then written out in x.
			const mid = dot(x, w) / sum(w);
			const c = leastSquares(x.map((t) => Array.from({ length: need }, (_, j) => (t - mid) ** j)), y, w);
			const coef = new Array<number>(need).fill(0);
			for (let j = 0; j <= degree; j++) {
				let choose = 1;
				for (let k = 0; k <= j; k++) {
					coef[degree - k]! += c[j]! * choose * (-mid) ** (j - k);
					choose = (choose * (j - k)) / (k + 1);
				}
			}
			const scale = Math.max(...coef.map(Math.abs));
			const clean = coef.map((v) => (Math.abs(v) < 1e-13 * scale ? 0 : v));
			const predict = (t: number) => clean.reduce((acc, v) => acc * t + v, 0);
			return { coef: clean, form: { QuadReg: "y=ax²+bx+c", CubicReg: "y=ax³+bx²+cx+d", QuartReg: "y=ax⁴+bx³+…+e" }[kind], R2: rSquared(y, w, x.map(predict)), predict };
		}
		case "Logistic": {
			const top = Math.max(...y), f = (t: number, p: number[]) => p[2]! / (1 + p[0]! * Math.exp(-p[1]! * t));
			const starts = [1.02, 1.2, 2].flatMap((k) => {
				const c = top * k, usable = keep.map((_, i) => i).filter((i) => y[i]! > 0 && y[i]! < c);
				if (usable.length < 2) return [];
				try {
					const l = line(usable.map((i) => x[i]!), usable.map((i) => Math.log(c / y[i]! - 1)), usable.map(() => 1));
					return [[Math.exp(l.start), -l.slope, c]];
				} catch { return []; }
			});
			if (starts.length === 0) return fail("STAT");
			const coef = curveFit(f, starts, x, y, w, 200);
			return { coef, form: "y=c/(1+ae^(⁻bx))", predict: (t) => f(t, coef) };
		}
		case "SinReg": {
			const f = (t: number, p: number[]) => p[0]! * Math.sin(p[1]! * t + p[2]!) + p[3]!;
			const span = Math.max(...x) - Math.min(...x);
			if (span === 0) return fail("STAT");
			const sorted = [...new Set(x)].sort((a, b) => a - b);
			const gap = Math.min(...sorted.slice(1).map((t, i) => t - sorted[i]!));
			const rates = options.period ? [(2 * Math.PI) / options.period] : Array.from({ length: 60 }, (_, i) => ((i + 1) * Math.PI) / (60 * gap)).concat(Array.from({ length: 12 }, (_, i) => ((i + 1) * Math.PI) / (2 * span)));
			const tried = rates.map((b) => {
				try {
					const [s, c, d] = leastSquares(x.map((t) => [Math.sin(b * t), Math.cos(b * t), 1]), y, w) as [number, number, number];
					const p = [Math.hypot(s, c), b, Math.atan2(c, s), d];
					return { p, cost: sum(x.map((t, i) => w[i]! * (y[i]! - f(t, p)) ** 2)) };
				} catch { return { p: [1, b, 0, 0], cost: Infinity }; }
			}).filter((s) => s.cost < Infinity).sort((a, b) => a.cost - b.cost || a.p[1]! - b.p[1]!);
			if (tried.length === 0) return fail("STAT");
			const p = curveFit(f, tried.slice(0, 6).map((s) => s.p), x, y, w, 40 * (options.iterations ?? 3));
			let [a, b, c] = p as [number, number, number];
			if (b < 0) [b, c, a] = [-b, -c, -a];
			if (a < 0) [a, c] = [-a, c + Math.PI];
			c -= 2 * Math.PI * Math.round(c / (2 * Math.PI));
			const coef = [a, b, c, p[3]!];
			return { coef, form: "y=a*sin(bx+c)+d", predict: (t) => f(t, coef) };
		}
		case "Med-Med": {
			if (sum(w) > MOST_POINTS) return fail("DOMAIN");
			const points = x.flatMap((t, i) => Array.from({ length: Math.round(w[i]!) }, () => [t, y[i]!] as const)).sort((a, b) => a[0] - b[0]);
			const third = Math.floor(points.length / 3), extra = points.length % 3;
			const side = third + (extra === 2 ? 1 : 0);
			const groups = [points.slice(0, side), points.slice(side, points.length - side), points.slice(points.length - side)];
			const mid = groups.map((g) => [medianOf(g.map((p) => p[0]).sort((a, b) => a - b)), medianOf(g.map((p) => p[1]).sort((a, b) => a - b))] as const);
			const a = (mid[2]![1] - mid[0]![1]) / (mid[2]![0] - mid[0]![0]);
			if (!Number.isFinite(a)) return fail("STAT");
			const b = sum(mid.map((m) => m[1] - a * m[0])) / 3;
			return { coef: [a, b], form: "y=ax+b", predict: (t) => a * t + b };
		}
	}
}

// ─── tests ──────────────────────────────────────────────────────────────────

/** Which way the alternative points: not equal, below, above. */
export type Tail = "≠" | "<" | ">";
const pick = (tail: Tail, below: number, above: number) => (tail === "<" ? below : tail === ">" ? above : Math.min(1, 2 * Math.min(below, above)));
const pZ = (z: number, tail: Tail) => pick(tail, normalcdf(-1e99, z), normalcdf(z, 1e99));
const pT = (t: number, df: number, tail: Tail) => pick(tail, tcdf(-1e99, t, df), tcdf(t, 1e99, df));
const need = (ok: boolean) => { if (!ok) fail("DOMAIN"); };
export interface Sample { mean: number; s: number; n: number }

export function zTest(mu0: number, sigma: number, mean: number, n: number, tail: Tail) {
	need(sigma > 0 && n >= 1);
	const z = (mean - mu0) / (sigma / Math.sqrt(n));
	return { z, p: pZ(z, tail) };
}
export function tTest(mu0: number, x: Sample, tail: Tail) {
	need(x.s > 0 && x.n > 1);
	const t = (x.mean - mu0) / (x.s / Math.sqrt(x.n)), df = x.n - 1;
	return { t, p: pT(t, df, tail), df };
}
export function twoZTest(s1: number, s2: number, a: { mean: number; n: number }, b: { mean: number; n: number }, tail: Tail) {
	need(s1 > 0 && s2 > 0 && a.n >= 1 && b.n >= 1);
	const z = (a.mean - b.mean) / Math.sqrt(s1 ** 2 / a.n + s2 ** 2 / b.n);
	return { z, p: pZ(z, tail) };
}
export function twoSampleSpread(a: Sample, b: Sample, pooled: boolean) {
	need(a.s > 0 && b.s > 0 && a.n > 1 && b.n > 1);
	const va = a.s ** 2 / a.n, vb = b.s ** 2 / b.n;
	if (!pooled) return { se: Math.sqrt(va + vb), df: (va + vb) ** 2 / (va ** 2 / (a.n - 1) + vb ** 2 / (b.n - 1)), Sxp: undefined };
	const df = a.n + b.n - 2;
	const Sxp = Math.sqrt(((a.n - 1) * a.s ** 2 + (b.n - 1) * b.s ** 2) / df);
	return { se: Sxp * Math.sqrt(1 / a.n + 1 / b.n), df, Sxp };
}
export function twoTTest(a: Sample, b: Sample, tail: Tail, pooled: boolean) {
	const { se, df, Sxp } = twoSampleSpread(a, b, pooled);
	const t = (a.mean - b.mean) / se;
	return { t, p: pT(t, df, tail), df, Sxp };
}
const needCount = (x: number, n: number) => need(isInt(x) && isInt(n) && x >= 0 && n >= 1 && x <= n);
export function onePropZTest(p0: number, x: number, n: number, tail: Tail) {
	needCount(x, n); need(p0 > 0 && p0 < 1);
	const phat = x / n, z = (phat - p0) / Math.sqrt((p0 * (1 - p0)) / n);
	return { z, p: pZ(z, tail), phat };
}
export function twoPropZTest(x1: number, n1: number, x2: number, n2: number, tail: Tail) {
	needCount(x1, n1); needCount(x2, n2);
	const p1 = x1 / n1, p2 = x2 / n2, phat = (x1 + x2) / (n1 + n2);
	need(phat > 0 && phat < 1);
	const z = (p1 - p2) / Math.sqrt(phat * (1 - phat) * (1 / n1 + 1 / n2));
	return { z, p: pZ(z, tail), p1, p2, phat };
}
const zStar = (level: number) => { need(level > 0 && level < 100); const c = level >= 1 ? level / 100 : level; return -invNorm((1 - c) / 2); };
const tStar = (level: number, df: number) => { need(level > 0 && level < 100); const c = level >= 1 ? level / 100 : level; return -invT((1 - c) / 2, df); };
const around = (mid: number, half: number) => ({ lower: mid - half, upper: mid + half });
export const zInterval = (sigma: number, mean: number, n: number, level: number) => { need(sigma > 0 && n >= 1); return around(mean, (zStar(level) * sigma) / Math.sqrt(n)); };
export const tInterval = (x: Sample, level: number) => { need(x.s > 0 && x.n > 1); return around(x.mean, (tStar(level, x.n - 1) * x.s) / Math.sqrt(x.n)); };
export const twoZInterval = (s1: number, s2: number, a: { mean: number; n: number }, b: { mean: number; n: number }, level: number) => { need(s1 > 0 && s2 > 0 && a.n >= 1 && b.n >= 1); return around(a.mean - b.mean, zStar(level) * Math.sqrt(s1 ** 2 / a.n + s2 ** 2 / b.n)); };
export const twoTInterval = (a: Sample, b: Sample, level: number, pooled: boolean) => { const { se, df, Sxp } = twoSampleSpread(a, b, pooled); return { ...around(a.mean - b.mean, tStar(level, df) * se), df, Sxp }; };
export const onePropZInterval = (x: number, n: number, level: number) => { needCount(x, n); const p = x / n; return { ...around(p, zStar(level) * Math.sqrt((p * (1 - p)) / n)), phat: p }; };
export const twoPropZInterval = (x1: number, n1: number, x2: number, n2: number, level: number) => { needCount(x1, n1); needCount(x2, n2); const p1 = x1 / n1, p2 = x2 / n2; return { ...around(p1 - p2, zStar(level) * Math.sqrt((p1 * (1 - p1)) / n1 + (p2 * (1 - p2)) / n2)), p1, p2 }; };

export function chi2Test(observed: number[][]) {
	const rows = observed.length, cols = observed[0]!.length;
	if (rows < 2 || cols < 2) return fail("INVALID DIMENSION");
	const rowSum = observed.map(sum), colSum = observed[0]!.map((_, j) => sum(observed.map((r) => r[j]!))), total = sum(rowSum);
	const expected = observed.map((_, i) => colSum.map((c) => (rowSum[i]! * c) / total));
	if (expected.some((r) => r.some((e) => !(e > 0)))) return fail("DOMAIN");
	const chi2 = sum(observed.flatMap((r, i) => r.map((o, j) => (o - expected[i]![j]!) ** 2 / expected[i]![j]!)));
	const df = (rows - 1) * (cols - 1);
	return { chi2, p: chi2cdf(chi2, 1e99, df), df, expected };
}
export function chi2Gof(observed: readonly number[], expected: readonly number[], df: number) {
	if (observed.length !== expected.length) return fail("DIMENSION MISMATCH");
	need(expected.every((e) => e > 0) && df > 0);
	const parts = observed.map((o, i) => (o - expected[i]!) ** 2 / expected[i]!);
	const chi2 = sum(parts);
	return { chi2, p: chi2cdf(chi2, 1e99, df), df, parts };
}
export function twoFTest(s1: number, n1: number, s2: number, n2: number, tail: Tail) {
	need(s1 > 0 && s2 > 0 && n1 > 1 && n2 > 1);
	const F = s1 ** 2 / s2 ** 2;
	return { F, p: pick(tail, fcdf(0, F, n1 - 1, n2 - 1), fcdf(F, 1e99, n1 - 1, n2 - 1)) };
}
export function linRegT(xs: readonly number[], ys: readonly number[], freq: readonly number[], tail: Tail) {
	const fit = regress("LinReg(a+bx)", xs, ys, freq);
	const n = sum(freq), df = n - 2;
	if (df < 1) return fail("STAT");
	const [a, b] = fit.coef as [number, number];
	const mx = dot(xs, freq) / n;
	const left = sum(ys.map((y, i) => freq[i]! * (y - a - b * xs[i]!) ** 2));
	const s = Math.sqrt(left / df);
	const SEb = s / Math.sqrt(sum(xs.map((x, i) => freq[i]! * (x - mx) ** 2)));
	const t = SEb === 0 ? fail("DIVIDE BY 0") : b / SEb;
	return { t, p: pT(t, df, tail), df, a, b, s, SEb, r: fit.r!, r2: fit.r2! };
}
export const linRegTInterval = (xs: readonly number[], ys: readonly number[], freq: readonly number[], level: number) => {
	const m = linRegT(xs, ys, freq, "≠");
	return { ...m, ...around(m.b, tStar(level, m.df) * m.SEb) };
};
export function anova(groups: readonly (readonly number[])[]) {
	if (groups.length < 2 || groups.some((g) => g.length === 0)) return fail("STAT");
	const all = groups.flat(), grand = sum(all) / all.length;
	const means = groups.map((g) => sum(g) / g.length);
	const factorDf = groups.length - 1, errorDf = all.length - groups.length;
	if (errorDf < 1) return fail("STAT");
	const factorSS = sum(groups.map((g, i) => g.length * (means[i]! - grand) ** 2));
	const errorSS = sum(groups.map((g, i) => sum(g.map((x) => (x - means[i]!) ** 2))));
	const factorMS = factorSS / factorDf, errorMS = errorSS / errorDf;
	const F = errorMS === 0 ? fail("DIVIDE BY 0") : factorMS / errorMS;
	return { F, p: fcdf(F, 1e99, factorDf, errorDf), factorDf, factorSS, factorMS, errorDf, errorSS, errorMS, Sxp: Math.sqrt(errorMS) };
}
