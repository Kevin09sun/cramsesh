/** Areas, zeros and turning points of a function, found by number crunching. */

import { fail } from "./num.ts";

export type Fn = (x: number) => number;

const NODES = [0.991455371120812639206854697526329, 0.949107912342758524526189684047851, 0.864864423359769072789712788640926, 0.741531185599394439863864773280788, 0.58608723546769113029414483825873, 0.405845151377397166906606412076961, 0.207784955007898467600689403773245, 0];
const WK = [0.022935322010529224963732008058970, 0.063092092629978553290700663189204, 0.104790010322250183839876322541518, 0.140653259715525918745189590510238, 0.16900472663926790282829543437, 0.190350578064785409913256402421014, 0.204432940075298892414161999234649, 0.209482141084727828012999174891714];
const WG = [0, 0.129484966168869693270611432679082, 0, 0.27970539148927666790146777142378, 0, 0.381830050505118944950369775488975, 0, 0.417959183673469387755102040816327];

/** The area under f, splitting the range where the estimate is rough. */
export function integrate(f: Fn, a: number, b: number, tolerance = 1e-11): number {
	if (a === b) return 0;
	const piece = (lo: number, hi: number) => {
		const mid = (lo + hi) / 2, half = (hi - lo) / 2;
		let k = 0, g = 0;
		for (let i = 0; i < 8; i++) {
			const d = half * NODES[i]!;
			const v = i === 7 ? f(mid) : f(mid - d) + f(mid + d);
			k += WK[i]! * v;
			g += WG[i]! * v;
		}
		return { lo, hi, k: k * half, off: Math.abs((k - g) * half) };
	};
	const pieces = [piece(a, b)];
	let total = pieces[0]!.k, off = pieces[0]!.off;
	for (let i = 0; i < 400 && off > Math.max(1e-13, tolerance * Math.abs(total)); i++) {
		let worst = 0;
		for (let j = 1; j < pieces.length; j++) if (pieces[j]!.off > pieces[worst]!.off) worst = j;
		const { lo, hi } = pieces[worst]!;
		const mid = (lo + hi) / 2;
		if (mid === lo || mid === hi) break;
		pieces.splice(worst, 1, piece(lo, mid), piece(mid, hi));
		total = pieces.reduce((s, p) => s + p.k, 0);
		off = pieces.reduce((s, p) => s + p.off, 0);
	}
	return off > 1e-4 * Math.abs(total) + 1e-5 ? fail("TOLERANCE NOT MET") : total;
}

/** The zero between two points where f changes sign. */
export function bisect(f: Fn, lo: number, hi: number): number {
	let flo = f(lo);
	if (flo === 0) return lo;
	if (f(hi) === 0) return hi;
	for (let i = 0; i < 200; i++) {
		const mid = (lo + hi) / 2;
		if (mid === lo || mid === hi) break;
		const v = f(mid);
		if (v === 0) return mid;
		if (v < 0 === flo < 0) { lo = mid; flo = v; } else hi = mid;
	}
	return (lo + hi) / 2;
}

const quiet = (f: Fn): Fn => (x) => { try { const v = f(x); return Number.isFinite(v) ? v : NaN; } catch { return NaN; } };
/** Snap to a nearby round number when it fits at least as well. */
export function roundIfExact(f: Fn, x: number): number {
	const g = quiet(f);
	for (const digits of [3, 6, 9, 11]) {
		const near = Number(x.toPrecision(digits));
		if (Math.abs(near - x) <= 1e-7 * Math.max(1, Math.abs(x)) && Math.abs(g(near)) <= Math.abs(g(x))) return near === 0 ? 0 : near;
	}
	return x;
}

/** Between the bounds, the sign change nearest the guess; else a point where f
 *  touches zero; else null. */
export function findZero(raw: Fn, lo: number, hi: number, guess: number): number | null {
	const f = quiet(raw);
	const steps = 400;
	const at = Array.from({ length: steps + 1 }, (_, i) => lo + ((hi - lo) * i) / steps);
	const v = at.map(f);
	let best: number | null = null;
	const offer = (x: number) => { if (best === null || Math.abs(x - guess) < Math.abs(best - guess)) best = x; };
	for (let i = 0; i <= steps; i++) {
		if (v[i] === 0) offer(at[i]!);
		else if (i < steps && v[i]! * v[i + 1]! < 0) {
			const x = bisect(f, at[i]!, at[i + 1]!);
			// A jump across an asymptote is not a zero.
			if (Math.abs(f(x)) <= Math.min(Math.abs(v[i]!), Math.abs(v[i + 1]!))) offer(roundIfExact(f, x));
		}
	}
	if (best !== null) return best;
	const size = Math.max(...v.filter(Number.isFinite).map(Math.abs), 0);
	for (let i = 1; i < steps; i++) {
		if (Math.abs(v[i]!) <= Math.abs(v[i - 1]!) && Math.abs(v[i]!) <= Math.abs(v[i + 1]!)) {
			const x = roundIfExact(f, minimise((t) => Math.abs(f(t)), at[i - 1]!, at[i + 1]!));
			if (Math.abs(f(x)) < 1e-10 * Math.max(1, size)) offer(x);
		}
	}
	return best;
}

/** solve(: widen the search around the guess until a zero turns up. */
export function solveNear(f: Fn, guess: number, lo = -1e99, hi = 1e99): number {
	if (lo >= hi) return fail("BOUND");
	if (guess < lo || guess > hi) return fail("BAD GUESS");
	for (let reach = Math.max(1, Math.abs(guess)) / 2; reach < 1e12; reach *= 4) {
		const x = findZero(f, Math.max(lo, guess - reach), Math.min(hi, guess + reach), guess);
		if (x !== null) return x;
		if (guess - reach < lo && guess + reach > hi) break;
	}
	return fail("NO SIGN CHANGE");
}

/** Golden-section search for the lowest point. */
export function minimise(f: Fn, lo: number, hi: number): number {
	const ratio = (Math.sqrt(5) - 1) / 2;
	let c = hi - ratio * (hi - lo), d = lo + ratio * (hi - lo), fc = f(c), fd = f(d);
	for (let i = 0; i < 200 && hi - lo > 1e-15 * Math.max(1, Math.abs(lo) + Math.abs(hi)); i++) {
		if (fc < fd) { hi = d; d = c; fd = fc; c = hi - ratio * (hi - lo); fc = f(c); }
		else { lo = c; c = d; fc = fd; d = lo + ratio * (hi - lo); fd = f(d); }
	}
	return (lo + hi) / 2;
}
/** The lowest point between the bounds: a scan, then a close look. */
export function lowest(raw: Fn, lo: number, hi: number): number {
	const f: Fn = (x) => { const v = quiet(raw)(x); return Number.isNaN(v) ? Infinity : v; };
	let best = lo, low = Infinity;
	const step = (hi - lo) / 200;
	for (let i = 0; i <= 200; i++) { const x = lo + step * i, v = f(x); if (v < low) { low = v; best = x; } }
	if (low === Infinity) return fail("DOMAIN");
	let x = minimise(f, Math.max(lo, best - step), Math.min(hi, best + step));
	if (f(lo) <= f(x)) return lo;
	if (f(hi) <= f(x)) return hi;
	// Where the slope crosses zero pins the point down far better than height.
	const h = 1e-3 * Math.max(1, Math.abs(x)), reach = 1e-5 * Math.max(1, Math.abs(x));
	const tilt: Fn = (t) => 8 * (f(t + h) - f(t - h)) - (f(t + 2 * h) - f(t - 2 * h));
	if (tilt(x - reach) < 0 && tilt(x + reach) > 0) x = bisect(tilt, x - reach, x + reach);
	for (const digits of [2, 4, 6, 7]) {
		const near = Number(x.toPrecision(digits)), zeroed = Math.abs(x) < 1e-7 ? 0 : near;
		if (Math.abs(zeroed - x) <= 2e-7 * Math.max(1, Math.abs(x)) && f(zeroed) <= f(x) + 1e-14 * Math.max(1, Math.abs(f(x)))) return zeroed;
	}
	return x;
}

/** The slope, the way the TI-84 works it out: a small step to each side. */
export const slope = (f: Fn, x: number, step = 1e-3) => (f(x + step) - f(x - step)) / (2 * step);
