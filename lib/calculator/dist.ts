/** Probability distributions, for the DISTR menu and the hypothesis tests. */

import { fail, isInt } from "./num.ts";

const LANCZOS = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
export function lnGamma(x: number): number {
	if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - lnGamma(1 - x);
	x -= 1;
	let sum = LANCZOS[0]!;
	for (let i = 1; i < 9; i++) sum += LANCZOS[i]! / (x + i);
	const t = x + 7.5;
	return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(sum);
}

/** Lower and upper regularised incomplete gamma, each accurate in its tail. */
export function gammaPQ(a: number, x: number): [p: number, q: number] {
	if (x <= 0) return [0, 1];
	const front = Math.exp(-x + a * Math.log(x) - lnGamma(a));
	if (x < a + 1) {
		let term = 1 / a, sum = term;
		for (let n = 1; n < 5000; n++) {
			term *= x / (a + n);
			sum += term;
			if (Math.abs(term) < Math.abs(sum) * 1e-17) break;
		}
		const p = Math.min(1, sum * front);
		return [p, 1 - p];
	}
	let b = x + 1 - a, c = 1e300, d = 1 / b, h = d;
	for (let i = 1; i < 5000; i++) {
		const an = -i * (i - a);
		b += 2;
		d = an * d + b; if (Math.abs(d) < 1e-300) d = 1e-300;
		c = b + an / c; if (Math.abs(c) < 1e-300) c = 1e-300;
		d = 1 / d;
		const step = d * c;
		h *= step;
		if (Math.abs(step - 1) < 1e-16) break;
	}
	const q = Math.min(1, front * h);
	return [1 - q, q];
}

function betaFraction(a: number, b: number, x: number): number {
	let c = 1, d = 1 - ((a + b) * x) / (a + 1);
	if (Math.abs(d) < 1e-300) d = 1e-300;
	d = 1 / d;
	let h = d;
	for (let m = 1; m < 10000; m++) {
		for (const top of [(m * (b - m) * x) / ((a + 2 * m - 1) * (a + 2 * m)), (-(a + m) * (a + b + m) * x) / ((a + 2 * m) * (a + 2 * m + 1))]) {
			d = 1 + top * d; if (Math.abs(d) < 1e-300) d = 1e-300;
			c = 1 + top / c; if (Math.abs(c) < 1e-300) c = 1e-300;
			d = 1 / d;
			h *= d * c;
		}
		if (Math.abs(d * c - 1) < 1e-16) break;
	}
	return h;
}
/** Regularised incomplete beta. */
export function betaI(a: number, b: number, x: number): number {
	if (x <= 0) return 0;
	if (x >= 1) return 1;
	const front = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log1p(-x));
	return x < (a + 1) / (a + b + 2) ? (front * betaFraction(a, b, x)) / a : 1 - (front * betaFraction(b, a, 1 - x)) / b;
}

/** Area below, and above, so a far tail keeps its digits. */
type Tails = (x: number) => [below: number, above: number];
const between = (tails: Tails, middle: number) => (lo: number, hi: number): number => {
	if (lo > hi) return -between(tails, middle)(hi, lo);
	const [a, b] = [tails(lo), tails(hi)];
	return Math.max(0, lo > middle ? a[1] - b[1] : b[0] - a[0]);
};

const normalTails: Tails = (z) => {
	const [p, q] = gammaPQ(0.5, (z * z) / 2);
	return z < 0 ? [q / 2, (1 + p) / 2] : [(1 + p) / 2, q / 2];
};
export const normalpdf = (x: number, mu = 0, sigma = 1) => (sigma > 0 ? Math.exp(-0.5 * ((x - mu) / sigma) ** 2) / (sigma * Math.sqrt(2 * Math.PI)) : fail("DOMAIN"));
export function normalcdf(lo: number, hi: number, mu = 0, sigma = 1): number {
	if (sigma <= 0) return fail("DOMAIN");
	return between(normalTails, 0)((lo - mu) / sigma, (hi - mu) / sigma);
}

const tTails = (df: number): Tails => (t) => {
	const tail = betaI(df / 2, 0.5, df / (df + t * t)) / 2;
	return t < 0 ? [tail, 1 - tail] : [1 - tail, tail];
};
const needDf = (...df: number[]) => { if (df.some((d) => !(d > 0))) fail("DOMAIN"); };
export const tpdf = (x: number, df: number) => { needDf(df); return Math.exp(lnGamma((df + 1) / 2) - lnGamma(df / 2) - ((df + 1) / 2) * Math.log1p((x * x) / df)) / Math.sqrt(df * Math.PI); };
export const tcdf = (lo: number, hi: number, df: number) => { needDf(df); return between(tTails(df), 0)(lo, hi); };

export const chi2pdf = (x: number, df: number) => { needDf(df); return x < 0 ? 0 : x === 0 ? (df === 2 ? 0.5 : df < 2 ? fail("DOMAIN") : 0) : Math.exp((df / 2 - 1) * Math.log(x) - x / 2 - (df / 2) * Math.LN2 - lnGamma(df / 2)); };
export const chi2cdf = (lo: number, hi: number, df: number) => { needDf(df); return between((x) => gammaPQ(df / 2, x / 2), df)(lo, hi); };

export const fpdf = (x: number, a: number, b: number) => {
	needDf(a, b);
	if (x <= 0) return x === 0 && a === 2 ? 1 : 0;
	return Math.exp(lnGamma((a + b) / 2) - lnGamma(a / 2) - lnGamma(b / 2) + (a / 2) * Math.log(a / b) + (a / 2 - 1) * Math.log(x) - ((a + b) / 2) * Math.log1p((a * x) / b));
};
export const fcdf = (lo: number, hi: number, a: number, b: number) => {
	needDf(a, b);
	return between((x) => (x <= 0 ? [0, 1] : [betaI(a / 2, b / 2, (a * x) / (a * x + b)), betaI(b / 2, a / 2, b / (a * x + b))]), 1)(lo, hi);
};

/** The x with this area below it, by bisection on a rising cdf. */
function invert(cdf: (x: number) => number, area: number, lo: number, hi: number): number {
	while (cdf(lo) > area) lo *= 2;
	while (cdf(hi) < area) hi *= 2;
	for (let i = 0; i < 400; i++) {
		const mid = (lo + hi) / 2;
		if (mid === lo || mid === hi) break;
		if (cdf(mid) < area) lo = mid; else hi = mid;
	}
	return (lo + hi) / 2;
}
export function invNorm(area: number, mu = 0, sigma = 1): number {
	if (!(area >= 0 && area <= 1) || sigma <= 0) return fail("DOMAIN");
	if (area === 0) return -1e99;
	if (area === 1) return 1e99;
	if (area === 0.5) return mu;
	const lower = Math.min(area, 1 - area);
	const z = invert((x) => normalTails(x)[0], lower, -40, 0);
	return mu + sigma * (area < 0.5 ? z : -z);
}
export function invT(area: number, df: number): number {
	needDf(df);
	if (!(area >= 0 && area <= 1)) return fail("DOMAIN");
	if (area === 0) return -1e99;
	if (area === 1) return 1e99;
	if (area === 0.5) return 0;
	const t = invert((x) => tTails(df)(x)[0], Math.min(area, 1 - area), -2, 0);
	return area < 0.5 ? t : -t;
}

const needTrials = (n: number, p: number) => { if (n < 0 || !isInt(n) || !(p >= 0 && p <= 1)) fail("DOMAIN"); };
export const binompdf = (n: number, p: number, x: number): number => {
	needTrials(n, p);
	if (!isInt(x)) return fail("DOMAIN");
	if (x < 0 || x > n) return 0;
	if (p === 0 || p === 1) return x === n * p ? 1 : 0;
	return Math.exp(lnGamma(n + 1) - lnGamma(x + 1) - lnGamma(n - x + 1) + x * Math.log(p) + (n - x) * Math.log1p(-p));
};
export const binomcdf = (n: number, p: number, x: number): number => {
	needTrials(n, p);
	x = Math.floor(x);
	return x < 0 ? 0 : x >= n ? 1 : betaI(n - x, x + 1, 1 - p);
};
export function invBinom(area: number, n: number, p: number): number {
	needTrials(n, p);
	if (!(area >= 0 && area <= 1)) return fail("DOMAIN");
	let lo = 0, hi = n;
	while (lo < hi) {
		const mid = Math.floor((lo + hi) / 2);
		if (binomcdf(n, p, mid) < area - 1e-13) lo = mid + 1; else hi = mid;
	}
	return lo;
}
/** How many of n trials succeed. Counted one by one while that is quick; past
 *  that, by jumping from one success to the next, or by the bell curve. */
export function randBin(random: () => number, n: number, p: number): number {
	needTrials(n, p);
	if (n <= 1000) { let hits = 0; for (let i = 0; i < n; i++) if (random() < p) hits++; return hits; }
	if (p > 0.5) return n - randBin(random, n, 1 - p);
	if (p === 0) return 0;
	if (n * p > 1000) return Math.min(n, Math.max(0, Math.round(n * p + Math.sqrt(n * p * (1 - p)) * invNorm(Math.max(1e-15, random())))));
	let hits = -1;
	for (let at = 0; at <= n; hits++) at += Math.floor(Math.log(1 - random()) / Math.log1p(-p)) + 1;
	return hits;
}
export const poissonpdf = (mu: number, x: number): number => (!(mu > 0) || !isInt(x) ? fail("DOMAIN") : x < 0 ? 0 : Math.exp(x * Math.log(mu) - mu - lnGamma(x + 1)));
export const poissoncdf = (mu: number, x: number): number => (!(mu > 0) ? fail("DOMAIN") : x < 0 ? 0 : gammaPQ(Math.floor(x) + 1, mu)[1]);
export const geometpdf = (p: number, x: number): number => (!(p > 0 && p <= 1) || !isInt(x) ? fail("DOMAIN") : x < 1 ? 0 : p * (1 - p) ** (x - 1));
export const geometcdf = (p: number, x: number): number => (!(p > 0 && p <= 1) ? fail("DOMAIN") : x < 1 ? 0 : 1 - (1 - p) ** Math.floor(x));
