/**
 * Numbers the way a TI-84 treats them: 14 digits kept, 10 shown, complex
 * when an answer needs it, and the errors it reports.
 */

export type ErrorCode =
	| "SYNTAX" | "DOMAIN" | "DIVIDE BY 0" | "OVERFLOW" | "NONREAL ANSWERS" | "DATA TYPE" | "DIMENSION MISMATCH"
	| "INVALID DIMENSION" | "SINGULAR MATRIX" | "UNDEFINED" | "ARGUMENT" | "BREAK" | "WINDOW RANGE" | "NO SIGN CHANGE"
	| "STAT" | "LABEL" | "INCREMENT" | "INVALID" | "BOUND" | "TOLERANCE NOT MET" | "BAD GUESS" | "ITERATIONS" | "STAT PLOT" | "MEMORY" | "ZOOM";

/** What went wrong, in words, under the calculator's own error name. */
export const ERROR_HELP: Record<ErrorCode, string> = {
	SYNTAX: "Something is typed in a way that can't be read. Check brackets, commas and operators. Use (−) for negatives and − to subtract.",
	DOMAIN: "A value is outside what this function accepts.",
	"DIVIDE BY 0": "The calculation divides by zero.",
	OVERFLOW: "The answer is too large to show.",
	"NONREAL ANSWERS": "The answer isn't a real number. Choose a+bi in MODE to see it.",
	"DATA TYPE": "A list, matrix or text is where a number belongs, or the other way round.",
	"DIMENSION MISMATCH": "The lists or matrices have different sizes.",
	"INVALID DIMENSION": "That position or size doesn't work for this list or matrix.",
	"SINGULAR MATRIX": "This matrix has no inverse.",
	UNDEFINED: "This name doesn't have a value yet.",
	ARGUMENT: "The function has too many or too few values in its brackets.",
	BREAK: "Stopped with the ON key.",
	"WINDOW RANGE": "The smallest window value must be below the largest.",
	"NO SIGN CHANGE": "No answer was found between those bounds.",
	STAT: "There isn't enough data, or the data doesn't fit this calculation.",
	LABEL: "Goto points to a label that isn't in the program.",
	INCREMENT: "The step is zero or goes the wrong way.",
	INVALID: "This can't be used here.",
	BOUND: "The left bound must be below the right bound.",
	"TOLERANCE NOT MET": "The answer couldn't be found accurately enough.",
	"BAD GUESS": "The guess must be between the bounds.",
	ITERATIONS: "No answer was found. Try a closer guess.",
	"STAT PLOT": "A stat plot needs to be on, with lists that have the same number of values. Check 2nd, stat plot, or turn the plot off.",
	MEMORY: "This is too large, or it calls itself without end.",
	ZOOM: "The window can't be made that size.",
};

export class CalcError extends Error {
	constructor(readonly code: ErrorCode) { super(code); }
}
export const fail = (code: ErrorCode): never => { throw new CalcError(code); };

export interface Cx { re: number; im: number }
export type Num = number | Cx;

export const isCx = (a: unknown): a is Cx => typeof a === "object" && a !== null && "im" in a;
export const re = (a: Num) => (typeof a === "number" ? a : a.re);
export const im = (a: Num) => (typeof a === "number" ? 0 : a.im);

/** Range check on every result: too large fails, too small is zero. */
export function chk(x: number): number {
	if (Number.isNaN(x)) return fail("DOMAIN");
	const size = Math.abs(x);
	if (size >= 1e100) return fail("OVERFLOW");
	return size < 1e-99 ? 0 : x;
}
export function cx(r: number, i: number): Num {
	if (Math.abs(i) <= 1e-14 * Math.abs(r)) return chk(r);
	if (Math.abs(r) <= 1e-14 * Math.abs(i)) r = 0;
	return i === 0 ? chk(r) : { re: chk(r), im: chk(i) };
}
export const real = (a: Num): number => (typeof a === "number" ? a : fail("DATA TYPE"));
/** Keep 14 digits, as the calculator does, so 0.1+0.2 is 0.3. */
export const r14 = (x: number) => (Number.isInteger(x) && Math.abs(x) < 1e14 ? x : Number(x.toPrecision(14)));
export const tidy = (a: Num): Num => (typeof a === "number" ? r14(a) : { re: r14(a.re), im: r14(a.im) });
export const sameNum = (a: number, b: number) => a === b || Number(a.toPrecision(13)) === Number(b.toPrecision(13));
export const isInt = (x: number) => Number.isInteger(x) || (Math.abs(x) < 1e12 && Math.abs(x - Math.round(x)) < 1e-12 * Math.max(1, Math.abs(x)));

/** A sum that cancels down to rounding noise is zero. */
function plus(a: number, b: number): number {
	const sum = a + b;
	return Math.abs(sum) < 4e-15 * Math.max(Math.abs(a), Math.abs(b)) ? 0 : sum;
}
export function add(a: Num, b: Num): Num {
	if (typeof a === "number" && typeof b === "number") return chk(plus(a, b));
	return cx(plus(re(a), re(b)), plus(im(a), im(b)));
}
export const neg = (a: Num): Num => (typeof a === "number" ? (a === 0 ? 0 : -a) : { re: a.re === 0 ? 0 : -a.re, im: -a.im });
export const sub = (a: Num, b: Num): Num => add(a, neg(b));
export function mul(a: Num, b: Num): Num {
	if (typeof a === "number" && typeof b === "number") return chk(a * b);
	const [ar, ai, br, bi] = [re(a), im(a), re(b), im(b)];
	return cx(plus(ar * br, -ai * bi), plus(ar * bi, ai * br));
}
export function div(a: Num, b: Num): Num {
	if (typeof a === "number" && typeof b === "number") return b === 0 ? fail("DIVIDE BY 0") : chk(a / b);
	const [br, bi] = [re(b), im(b)];
	const d = br * br + bi * bi;
	if (d === 0) return fail("DIVIDE BY 0");
	return mul(a, { re: br / d, im: -bi / d });
}
export const absN = (a: Num): number => (typeof a === "number" ? Math.abs(a) : chk(Math.hypot(a.re, a.im)));
export const argN = (a: Num): number => Math.atan2(im(a), re(a));
export const polar = (r: number, theta: number): Num => cx(r * snap(Math.cos(theta)), r * snap(Math.sin(theta)));
/** sin(π) and friends are exactly 0, ±.5 or ±1. */
export function snap(x: number): number {
	const near = Math.round(x * 2) / 2;
	return Math.abs(x - near) < 1e-13 ? near : x;
}
export const lnN = (a: Num): Num => {
	if (re(a) === 0 && im(a) === 0) return fail("DOMAIN");
	return typeof a === "number" && a > 0 ? Math.log(a) : cx(Math.log(absN(a)), argN(a));
};
export const expN = (a: Num): Num => (typeof a === "number" ? chk(Math.exp(a)) : polar(Math.exp(a.re), a.im));
export const sqrtN = (a: Num): Num => {
	if (typeof a === "number") return a >= 0 ? Math.sqrt(a) : { re: 0, im: Math.sqrt(-a) };
	return polar(Math.sqrt(absN(a)), argN(a) / 2);
};

export function pow(a: Num, b: Num): Num {
	if (typeof b === "number") {
		if (typeof a === "number") {
			if (a === 0) return b > 0 ? 0 : fail(b === 0 ? "DOMAIN" : "DIVIDE BY 0");
			if (a > 0 || isInt(b)) return chk(tidyRoot(a, isInt(b) ? Math.round(b) : b));
			// An odd root of a negative number is real: (-8)^(1/3) is -2.
			const index = Math.round(1 / b);
			if (Math.abs(index) % 2 === 1 && Math.abs(1 / b - index) < 1e-9) return chk(-tidyRoot(-a, b));
		} else if (isInt(b) && Math.abs(b) <= 64) {
			let result: Num = 1;
			for (let i = 0; i < Math.abs(Math.round(b)); i++) result = mul(result, a);
			return b < 0 ? div(1, result) : result;
		}
	}
	if (re(a) === 0 && im(a) === 0) return fail("DOMAIN");
	return expN(mul(b, lnN(a)));
}
/** A power whose exact answer is a whole number gives that number. */
function tidyRoot(a: number, b: number): number {
	const x = a ** b;
	const near = Math.round(x);
	return near !== 0 && Math.abs(x) < 1e12 && Math.abs(x - near) < 1e-13 * Math.abs(near) ? near : x;
}
export function root(index: Num, a: Num): Num {
	if (typeof index === "number" && index === 0) return fail("DIVIDE BY 0");
	if (typeof index === "number" && typeof a === "number" && a < 0 && isInt(index) && Math.abs(Math.round(index)) % 2 === 1) return chk(-tidyRoot(-a, 1 / index));
	if (typeof a === "number" && a === 0) return 0;
	return pow(a, div(1, index));
}

export function gcd(a: number, b: number): number {
	a = Math.abs(a); b = Math.abs(b);
	while (b) [a, b] = [b, a % b];
	return a;
}

/** The fraction with a denominator up to 9999 that this decimal is, if any. */
export function toFraction(x: number): [n: number, d: number] | null {
	const sign = x < 0 ? -1 : 1;
	const size = Math.abs(x);
	if (size >= 1e10) return null;
	let [h0, h1, k0, k1] = [0, 1, 1, 0];
	let rest = size;
	for (let i = 0; i < 30; i++) {
		const whole = Math.floor(rest + 1e-11);
		[h0, h1] = [h1, whole * h1 + h0];
		[k0, k1] = [k1, whole * k1 + k0];
		if (k1 > 9999) return null;
		if (Math.abs(h1 / k1 - size) <= 5e-13 * Math.max(size, 1e-3)) return [sign * h1, k1];
		rest = 1 / (rest - whole);
		if (!Number.isFinite(rest)) return null;
	}
	return null;
}

// ─── how a number is written ────────────────────────────────────────────────

export interface NumFormat { notation: "Normal" | "Sci" | "Eng"; /** null = Float */ fix: number | null }

const strip = (text: string) => (text.includes(".") ? text.replace(/\.?0+$/, "") : text);
const noLeadingZero = (text: string) => text.replace(/^0\./, ".");

/** Plain characters, with ⁻ for a minus sign and ᴇ for ×10^. */
export function formatReal(x: number, format: NumFormat): string {
	const { notation, fix } = format;
	const size = Math.abs(x);
	let sign = x < 0 ? "⁻" : "";
	const rounded = Number(size.toPrecision(10));
	if (notation === "Normal" && rounded < 1e10 && (fix !== null || size === 0 || rounded >= 1e-3)) {
		if (fix === null) return sign + noLeadingZero(size >= 1 ? strip(plain(rounded)) : strip(size.toFixed(10)));
		const text = size.toFixed(Math.min(fix, size >= 1 ? 10 - String(Math.floor(size)).length : 10));
		if (Number(text) === 0) sign = "";
		return sign + (Number(text) === 0 ? text : noLeadingZero(text));
	}
	if (size === 0) return `${fix ? (0).toFixed(fix) : "0"}ᴇ0`;
	let [mantissa, exponent] = size.toExponential(9).split("e").map(Number) as [number, number];
	if (notation === "Eng") {
		const shift = ((exponent % 3) + 3) % 3;
		mantissa = Number((mantissa * 10 ** shift).toPrecision(10));
		exponent -= shift;
	}
	const digits = fix === null ? strip(plain(Number(mantissa.toPrecision(10)))) : mantissa.toFixed(fix);
	return `${sign}${digits}ᴇ${exponent < 0 ? "⁻" : ""}${Math.abs(exponent)}`;
}
/** toString without an exponent, for sizes from 1 to 1e10. */
const plain = (x: number) => { const text = String(x); return text.includes("e") ? x.toFixed(10) : text; };
