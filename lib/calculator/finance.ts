/** The Finance app: loans and savings, cash flows, dates. */

import { chk, fail, isInt } from "./num.ts";
import { solveNear } from "./numeric.ts";

export interface Tvm { N: number; I: number; PV: number; PMT: number; FV: number; PY: number; CY: number; begin: boolean }

const rate = (I: number, t: Tvm) => (1 + I / (100 * t.CY)) ** (t.CY / t.PY) - 1;
/** Zero when the five values fit together. Money in is positive, out negative. */
function balanceOf(t: Tvm, i: number): number {
	if (Math.abs(i) < 1e-14) return t.PV + t.PMT * t.N + t.FV;
	const g = (1 + i) ** -t.N;
	return t.PV + (t.PMT * (1 + (t.begin ? i : 0)) * (1 - g)) / i + t.FV * g;
}
export function tvmSolve(what: "fin§N" | "I%" | "PV" | "PMT" | "FV", t: Tvm): number {
	const i = rate(t.I, t), k = 1 + (t.begin ? i : 0), g = (1 + i) ** -t.N;
	switch (what) {
		case "PV": return chk(-balanceOf({ ...t, PV: 0 }, i));
		case "FV": return chk(i === 0 ? -(t.PV + t.PMT * t.N) : -balanceOf({ ...t, FV: 0 }, i) / g);
		case "PMT": return chk(i === 0 ? -(t.PV + t.FV) / t.N : (-(t.PV + t.FV * g) * i) / (k * (1 - g)));
		case "fin§N": {
			if (i === 0) return t.PMT === 0 ? fail("DIVIDE BY 0") : chk(-(t.PV + t.FV) / t.PMT);
			const c = (t.PMT * k) / i, ratio = (c - t.FV) / (t.PV + c);
			return ratio > 0 ? chk(Math.log(ratio) / Math.log(1 + i)) : fail("DOMAIN");
		}
		case "I%": {
			const flows = [t.PV + (t.begin ? t.PMT : 0), t.PMT, t.FV];
			if (!flows.some((v) => v > 0) || !flows.some((v) => v < 0)) return fail("NO SIGN CHANGE");
			const f = (I: number) => balanceOf(t, rate(I, t));
			try { return solveNear(f, 5, -99, 1000); } catch { return solveNear(f, 0.1, -99, 1e6); }
		}
	}
}

const rounded = (x: number, digits: number | undefined) => (digits === undefined ? x : Math.round(x * 10 ** digits) / 10 ** digits);
/** The loan's balance after n payments. */
export function balance(t: Tvm, n: number, digits?: number): number {
	if (n < 0 || n > 100_000) return fail("DOMAIN");
	const i = rounded(rate(t.I, t), digits === undefined ? undefined : 12), pay = rounded(t.PMT, digits);
	let left = rounded(t.PV, digits);
	for (let k = 1; k <= n; k++) {
		const interest = t.begin && k === 1 ? 0 : rounded(-i * left, digits);
		left = rounded(left - interest + pay, digits);
	}
	return chk(left);
}
export const principal = (t: Tvm, a: number, b: number, digits?: number) => chk(balance(t, b, digits) - balance(t, a - 1, digits));
export const interest = (t: Tvm, a: number, b: number, digits?: number) => chk((b - a + 1) * rounded(t.PMT, digits) - principal(t, a, b, digits));

/** How often each cash flow comes, one after the other. */
const timesOf = (flows: number[], freq?: number[]): number[] => {
	if (!freq) return flows.map(() => 1);
	if (freq.length !== flows.length) return fail("DIMENSION MISMATCH");
	return freq.some((f) => !isInt(f) || f < 0 || f >= 10_000) ? fail("DOMAIN") : freq.map(Math.round);
};
/** A flow that repeats is added up in one step, so long lists stay quick. */
export function npv(percent: number, first: number, flows: number[], freq?: number[]): number {
	if (percent <= -100) return fail("DOMAIN");
	const shrink = -Math.log1p(percent / 100);
	let total = first, before = 0;
	timesOf(flows, freq).forEach((times, i) => {
		total += flows[i]! * Math.exp(shrink * (before + 1)) * (shrink === 0 ? times : Math.expm1(shrink * times) / Math.expm1(shrink));
		before += times;
	});
	return chk(total);
}
export function irr(first: number, flows: number[], freq?: number[]): number {
	const times = timesOf(flows, freq), all = [first, ...flows.filter((_, i) => times[i]! > 0)];
	if (!all.some((v) => v > 0) || !all.some((v) => v < 0)) return fail("NO SIGN CHANGE");
	return solveNear((p) => npv(p, first, flows, times), 10, -99, 1e6);
}
/** Days from one date to another, written MM.DDYY or DDMM.YY. */
export function daysBetween(a: number, b: number): number {
	const read = (v: number) => {
		const [front, back = ""] = v.toFixed(4).split(".");
		const dayFirst = Number(front) > 12;
		const [m, d, y] = dayFirst ? [Number(front) % 100, Math.floor(Number(front) / 100), Number(back.slice(0, 2))] : [Number(front), Number(back.slice(0, 2)), Number(back.slice(2))];
		const date = new Date(Date.UTC(y! < 50 ? 2000 + y! : 1900 + y!, m! - 1, d!));
		// 31 February would roll over into March.
		return date.getUTCMonth() === m! - 1 && date.getUTCDate() === d ? date.getTime() : fail("DOMAIN");
	};
	return Math.round((read(b) - read(a)) / 86_400_000);
}
