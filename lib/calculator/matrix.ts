/** Matrix arithmetic. */

import { chk, fail } from "./num.ts";

type Mat = number[][];
export const copy = (m: Mat): Mat => m.map((row) => [...row]);
export function make(rows: number, cols: number, at: (r: number, c: number) => number): Mat {
	if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 1 || cols < 1 || rows * cols > 400 || rows > 99 || cols > 99) return fail("INVALID DIMENSION");
	return Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_c, c) => at(r, c)));
}
export const identity = (n: number): Mat => make(n, n, (r, c) => (r === c ? 1 : 0));
export const transpose = (m: Mat): Mat => m[0]!.map((_, c) => m.map((row) => row[c]!));
export function zip(a: Mat, b: Mat, f: (x: number, y: number) => number): Mat {
	if (a.length !== b.length || a[0]!.length !== b[0]!.length) return fail("DIMENSION MISMATCH");
	return a.map((row, r) => row.map((x, c) => f(x, b[r]![c]!)));
}
export function times(a: Mat, b: Mat): Mat {
	if (a[0]!.length !== b.length) return fail("DIMENSION MISMATCH");
	return a.map((row) => b[0]!.map((_, c) => {
		const parts = row.map((x, k) => x * b[k]![c]!);
		const total = parts.reduce((s, x) => s + x, 0);
		return chk(Math.abs(total) < 1e-15 * Math.max(...parts.map(Math.abs)) ? 0 : total);
	}));
}
const square = (m: Mat) => (m.length === m[0]!.length ? m.length : fail("INVALID DIMENSION"));
const biggest = (m: Mat) => Math.max(...m.flat().map(Math.abs));

export function det(m: Mat): number {
	const n = square(m), a = copy(m), tiny = 1e-14 * biggest(m);
	let out = 1;
	for (let k = 0; k < n; k++) {
		let p = k;
		for (let r = k + 1; r < n; r++) if (Math.abs(a[r]![k]!) > Math.abs(a[p]![k]!)) p = r;
		if (Math.abs(a[p]![k]!) <= tiny) return 0;
		if (p !== k) { [a[p], a[k]] = [a[k]!, a[p]!]; out = -out; }
		out *= a[k]![k]!;
		for (let r = k + 1; r < n; r++) {
			const f = a[r]![k]! / a[k]![k]!;
			for (let c = k; c < n; c++) a[r]![c]! -= f * a[k]![c]!;
		}
	}
	// Whole numbers in, a whole number out.
	return chk(m.flat().every(Number.isInteger) && Math.abs(out) < 1e12 ? Math.round(out) : out);
}
const near = (x: number) => { const n = Math.round(x * 1e6) / 1e6; return Math.abs(x - n) < 1e-12 * Math.max(1, Math.abs(x)) ? n : x; };
export function rowReduce(m: Mat, full: boolean): Mat {
	const a = copy(m), rows = a.length, cols = a[0]!.length, tiny = 1e-13 * biggest(m);
	let k = 0;
	for (let c = 0; c < cols && k < rows; c++) {
		let p = k;
		for (let r = k + 1; r < rows; r++) if (Math.abs(a[r]![c]!) > Math.abs(a[p]![c]!)) p = r;
		if (Math.abs(a[p]![c]!) <= tiny) { for (let r = k; r < rows; r++) a[r]![c] = 0; continue; }
		[a[p], a[k]] = [a[k]!, a[p]!];
		const lead = a[k]![c]!;
		a[k] = a[k]!.map((x) => x / lead);
		for (let r = full ? 0 : k + 1; r < rows; r++) {
			if (r === k) continue;
			const f = a[r]![c]!;
			if (f !== 0) a[r] = a[r]!.map((x, j) => { const v = x - f * a[k]![j]!; return Math.abs(v) <= 1e-14 * Math.max(Math.abs(x), Math.abs(f * a[k]![j]!)) ? 0 : v; });
		}
		k++;
	}
	return a.map((row) => row.map((x) => near(x) || 0));
}
export function inverse(m: Mat): Mat {
	const n = square(m);
	if (det(m) === 0) return fail("SINGULAR MATRIX");
	return rowReduce(m.map((row, r) => [...row, ...identity(n)[r]!]), true).map((row) => row.slice(n));
}
export function power(m: Mat, k: number): Mat {
	const n = square(m);
	if (k < 0) return power(inverse(m), -k);
	if (k > 255) return fail("DOMAIN");
	let out = identity(n);
	for (let i = 0; i < k; i++) out = times(out, m);
	return out;
}
