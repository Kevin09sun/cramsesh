/** Works out a line: every function, operator and variable. */

import * as D from "./dist.ts";
import { Env, GRAPH_W, isList, isMat, isStr, type ListV, type MatV, type Value } from "./env.ts";
import * as F from "./finance.ts";
import * as M from "./matrix.ts";
import {
	absN, add, argN, chk, cx, div, expN, fail, formatReal, gcd, im, isCx, isInt, lnN, mul, neg, polar, pow, r14, re, real, root, sameNum, snap, sqrtN, sub, tidy, toFraction, type Num,
} from "./num.ts";
import { integrate, lowest, slope, solveNear } from "./numeric.ts";
import { isEquation, readExpr, rowHas, rowText, type Ast, type Conversion, type Node, type Row } from "./parse.ts";
import { oneVar } from "./stats.ts";

export const MAX_LIST = 999;

// ─── reaching into values ───────────────────────────────────────────────────

const num = (v: Value): Num => (typeof v === "number" || isCx(v) ? v : fail("DATA TYPE"));
export const asReal = (v: Value): number => real(num(v));
/** A whole number to count with. Past 2^53 adding 1 changes nothing, so a
 *  count would never end. */
export const asInt = (v: Value): number => { const x = asReal(v); return isInt(x) && Number.isSafeInteger(Math.round(x)) ? Math.round(x) : fail("DOMAIN"); };
export const asList = (v: Value): number[] => (isList(v) ? v.map(real) : fail("DATA TYPE"));
const asMat = (v: Value): number[][] => (isMat(v) ? v.mat : fail("DATA TYPE"));
export const asStr = (v: Value): Row => (isStr(v) ? v.str : fail("DATA TYPE"));

/** Apply a number function to numbers, or item by item to lists. */
function spread(args: Value[], f: (...xs: Num[]) => Num): Value {
	if (args.length === 1 && isMat(args[0])) return { mat: args[0].mat.map((row) => row.map((x) => real(f(x)))) };
	const lists = args.filter(isList);
	if (lists.length === 0) return f(...args.map(num));
	const size = lists[0]!.length;
	if (lists.some((l) => l.length !== size)) return fail("DIMENSION MISMATCH");
	return Array.from({ length: size }, (_, i) => f(...args.map((a) => (isList(a) ? a[i]! : num(a)))));
}

// ─── functions ──────────────────────────────────────────────────────────────

interface Fun { min: number; max: number; run: (env: Env, args: Value[]) => Value }
type Lazy = { min: number; max: number; run: (env: Env, args: Ast[]) => Value };
/** Works on numbers, and item by item on lists. */
const each = (min: number, max: number, f: (env: Env, ...xs: Num[]) => Num): Fun => ({ min, max, run: (env, args) => spread(args, (...xs) => f(env, ...xs)) });
/** The same for functions of real numbers only. */
const reals = (min: number, max: number, f: (...xs: number[]) => number): Fun => each(min, max, (_, ...xs) => chk(f(...xs.map(real))));
const whole = (min: number, max: number, run: Fun["run"]): Fun => ({ min, max, run });

const toRad = (env: Env, x: number) => (env.degrees ? (x * Math.PI) / 180 : x);
const fromRad = (env: Env, x: number) => (env.degrees ? (x * 180) / Math.PI : x);
const trigSin = (x: number) => snap(Math.sin(x)), trigCos = (x: number) => snap(Math.cos(x));
const within = (x: number) => (Math.abs(x) > 1 ? (sameNum(Math.abs(x), 1) ? Math.sign(x) : fail("DOMAIN")) : x);
/** An answer that turned complex on its own, in Real mode, is an error. */
const stayReal = (env: Env, out: Num, ...from: Num[]): Num => (isCx(out) && !env.complexOk && !from.some(isCx) ? fail("NONREAL ANSWERS") : out);
const parts = (a: Num, f: (x: number) => number): Num => (typeof a === "number" ? f(a) : cx(f(a.re), f(a.im)));
const intPart = (x: number) => { const n = Math.round(x); return sameNum(n, x) ? n : Math.trunc(x); };
const floorOf = (x: number) => { const n = Math.round(x); return sameNum(n, x) ? n : Math.floor(x); };

export function factorial(x: number): number {
	if (isInt(x * 2) && x >= -0.5 && x <= 69.5) {
		if (isInt(x)) { let out = 1; for (let i = 2; i <= Math.round(x); i++) out *= i; return out; }
		let out = Math.sqrt(Math.PI);
		for (let k = 0.5; k <= x + 1e-9; k++) out *= k;
		return out;
	}
	return fail(x > 69 ? "OVERFLOW" : "DOMAIN");
}
const count = (x: Num): number => { const n = real(x); return isInt(n) && n >= 0 ? Math.round(n) : fail("DOMAIN"); };
export function choose(n: Num, r: Num, ordered: boolean): number {
	const [top, k] = [count(n), count(r)];
	if (k > top) return 0;
	const steps = ordered ? k : Math.min(k, top - k);
	let out = 1;
	for (let i = 0; i < steps && out < Infinity; i++) out = ordered ? out * (top - i) : Math.round((out * (top - i)) / (i + 1) * 1e6) / 1e6;
	return chk(out);
}
const weighted = (args: Value[]) => { const xs = asList(args[0]!); return oneVar(xs, args[1] === undefined ? undefined : asList(args[1])); };
const listOf = (n: Num | undefined, make: () => number): Value => {
	if (n === undefined) return make();
	const size = count(n);
	return size < 1 || size > MAX_LIST ? fail("INVALID DIMENSION") : Array.from({ length: size }, make);
};
const between = (env: Env, a: number, b: number) => { const [lo, hi] = [Math.min(a, b), Math.max(a, b)]; return isInt(lo) && isInt(hi) ? lo + Math.floor(env.random() * (hi - lo + 1)) : fail("DOMAIN"); };
const extreme = (name: "min" | "max") => whole(1, 2, (_, args) => {
	const better = (a: Num, b: Num) => (isCx(a) || isCx(b) ? (absN(a) < absN(b) === (name === "min") ? a : b) : Math[name](a, b));
	if (args.length === 2) return spread(args, better);
	return isList(args[0]) && args[0].length ? args[0].reduce(better) : fail("DATA TYPE");
});
const span = (args: Value[], from: number): [number, number] => [asInt(args[from] ?? 1), args[from + 1] === undefined ? Infinity : asInt(args[from + 1]!)];
const total = (name: "sum" | "prod") => whole(1, 3, (_, args) => {
	if (!isList(args[0])) return fail("DATA TYPE");
	const [lo, hi] = span(args, 1);
	const part = args[0].slice(lo - 1, hi);
	return name === "sum" ? part.reduce<Num>(add, 0) : part.reduce<Num>(mul, 1);
});
const pmfList = (n: number, f: (x: number) => number): Value => (n < 0 ? fail("DOMAIN") : n >= MAX_LIST ? fail("INVALID DIMENSION") : Array.from({ length: n + 1 }, (_, x) => f(x)));
const binomial = (f: (n: number, p: number, x: number) => number) => whole(2, 3, (_, args) => (args[2] === undefined ? pmfList(asInt(args[0]!), (x) => f(asInt(args[0]!), asReal(args[1]!), x)) : spread(args, (n, p, x) => f(real(n), real(p), real(x!)))));
const tvm = (solve: "fin§N" | "I%" | "PV" | "PMT" | "FV") => whole(0, 7, (env, args) => {
	const names = ["fin§N", "I%", "PV", "PMT", "FV", "P/Y", "C/Y"] as const;
	const v = Object.fromEntries(names.filter((n) => n !== solve || args.length > 6).map((n, i) => [n, args[i] === undefined ? env.sys(n) : asReal(args[i]!)]));
	return F.tvmSolve(solve, { N: v["fin§N"] ?? 0, I: v["I%"] ?? 0, PV: v.PV ?? 0, PMT: v.PMT ?? 0, FV: v.FV ?? 0, PY: v["P/Y"] ?? env.sys("P/Y"), CY: v["C/Y"] ?? env.sys("C/Y"), begin: env.s.sys.begin === 1 });
});
const loan = (env: Env): F.Tvm => ({ N: env.sys("fin§N"), I: env.sys("I%"), PV: env.sys("PV"), PMT: env.sys("PMT"), FV: env.sys("FV"), PY: env.sys("P/Y"), CY: env.sys("C/Y"), begin: env.s.sys.begin === 1 });
const rowIndex = (m: number[][], v: Value) => { const r = asInt(v); return r >= 1 && r <= m.length ? r - 1 : fail("INVALID DIMENSION"); };
/** Tokens as a string sees them: each letter of a name counts once. */
const digitsOf = (env: Env, v: Value) => showValue(env, v, ",");

const FUNCTIONS: Record<string, Fun> = {
	"sin(": each(1, 1, (e, x) => trigSin(toRad(e, real(x)))),
	"cos(": each(1, 1, (e, x) => trigCos(toRad(e, real(x)))),
	"tan(": each(1, 1, (e, x) => { const a = toRad(e, real(x)), c = trigCos(a); return c === 0 ? fail("DOMAIN") : snap(trigSin(a) / c); }),
	"sin⁻¹(": each(1, 1, (e, x) => fromRad(e, Math.asin(within(real(x))))),
	"cos⁻¹(": each(1, 1, (e, x) => fromRad(e, Math.acos(within(real(x))))),
	"tan⁻¹(": each(1, 1, (e, x) => fromRad(e, Math.atan(real(x)))),
	"sinh(": reals(1, 1, Math.sinh), "cosh(": reals(1, 1, Math.cosh), "tanh(": reals(1, 1, Math.tanh),
	"sinh⁻¹(": reals(1, 1, Math.asinh), "cosh⁻¹(": reals(1, 1, (x) => (x < 1 ? fail("DOMAIN") : Math.acosh(x))), "tanh⁻¹(": reals(1, 1, (x) => (Math.abs(x) >= 1 ? fail("DOMAIN") : Math.atanh(x))),
	"ln(": each(1, 1, (e, x) => stayReal(e, lnN(x), x)),
	"log(": each(1, 1, (e, x) => (typeof x === "number" && x > 0 ? Math.log10(x) : stayReal(e, div(lnN(x), Math.LN10), x))),
	"logBASE(": each(2, 2, (e, x, b) => {
		if (typeof x === "number" && typeof b === "number" && x > 0 && b > 0) { const y = b === 1 ? fail("DIVIDE BY 0") : b === 10 ? Math.log10(x) : b === 2 ? Math.log2(x) : Math.log(x) / Math.log(b); return sameNum(y, Math.round(y)) ? Math.round(y) : y; }
		return stayReal(e, div(lnN(x), lnN(b!)), x, b!);
	}),
	"e^(": each(1, 1, (_, x) => expN(x)),
	"10^(": each(1, 1, (_, x) => pow(10, x)),
	"√(": each(1, 1, (e, x) => stayReal(e, sqrtN(x), x)),
	"³√(": each(1, 1, (_, x) => root(3, x)),
	"abs(": each(1, 1, (_, x) => absN(x)),
	"round(": { min: 1, max: 2, run: (_, args) => {
		const places = args[1] === undefined ? null : asInt(args[1]);
		if (places !== null && (places < 0 || places > 9)) return fail("DOMAIN");
		const f = (x: number) => (places === null ? Number(x.toPrecision(10)) : (Math.sign(x) * Math.round(r14(Math.abs(x) * 10 ** places))) / 10 ** places);
		return spread([args[0]!], (x) => parts(x, f));
	} },
	"iPart(": each(1, 1, (_, x) => parts(x, intPart)),
	"fPart(": each(1, 1, (_, x) => parts(x, (v) => r14(v - intPart(v)))),
	"int(": each(1, 1, (_, x) => parts(x, floorOf)),
	"min(": extreme("min"), "max(": extreme("max"),
	"lcm(": reals(2, 2, (a, b) => { const [m, n] = [count(a), count(b)]; return m && n ? (m / gcd(m, n)) * n : 0; }),
	"gcd(": reals(2, 2, (a, b) => gcd(count(a), count(b))),
	"remainder(": reals(2, 2, (a, b) => (count(b) === 0 ? fail("DIVIDE BY 0") : count(a) % count(b))),
	"conj(": each(1, 1, (_, x) => (typeof x === "number" ? x : { re: x.re, im: -x.im })),
	"real(": each(1, 1, (_, x) => re(x)), "imag(": each(1, 1, (_, x) => im(x)),
	"angle(": each(1, 1, (e, x) => fromRad(e, argN(x))),
	"R▸Pr(": reals(2, 2, Math.hypot),
	"R▸Pθ(": each(2, 2, (e, x, y) => fromRad(e, Math.atan2(real(y!), real(x)))),
	"P▸Rx(": each(2, 2, (e, r, t) => real(r) * trigCos(toRad(e, real(t!)))),
	"P▸Ry(": each(2, 2, (e, r, t) => real(r) * trigSin(toRad(e, real(t!)))),
	"not(": reals(1, 1, (x) => (x === 0 ? 1 : 0)),

	rand: whole(0, 1, (e, [n]) => listOf(n === undefined ? undefined : num(n), () => e.random())),
	"randInt(": whole(2, 3, (e, [a, b, n]) => listOf(n === undefined ? undefined : num(n), () => between(e, asReal(a!), asReal(b!)))),
	"randNorm(": whole(2, 3, (e, [m, s, n]) => listOf(n === undefined ? undefined : num(n), () => D.invNorm(Math.max(1e-15, e.random()), asReal(m!), asReal(s!)))),
	"randBin(": whole(2, 3, (e, [n, p, k]) => listOf(k === undefined ? undefined : num(k), () => D.randBin(() => e.random(), count(num(n!)), asReal(p!)))),
	"randIntNoRep(": whole(2, 3, (e, [a, b, n]) => {
		const lo = Math.min(asInt(a!), asInt(b!)), hi = Math.max(asInt(a!), asInt(b!)), size = n === undefined ? hi - lo + 1 : asInt(n);
		if (size < 1 || size > hi - lo + 1) return fail("DOMAIN");
		if (hi - lo + 1 > 100_000 || size > MAX_LIST) return fail("INVALID DIMENSION");
		const pool = Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
		return Array.from({ length: size }, () => pool.splice(Math.floor(e.random() * pool.length), 1)[0]!);
	}),
	"randM(": whole(2, 2, (e, [r, c]) => ({ mat: M.make(asInt(r!), asInt(c!), () => Math.floor(e.random() * 19) - 9) })),

	"dim(": whole(1, 1, (_, [v]) => (isList(v) ? v.length : isMat(v) ? [v.mat.length, v.mat[0]!.length] : fail("DATA TYPE"))),
	"cumSum(": whole(1, 1, (_, [v]) => {
		if (isMat(v)) return { mat: v.mat.map((row, i) => row.map((_x, j) => v.mat.slice(0, i + 1).reduce((s, r) => s + r[j]!, 0))) };
		let run: Num = 0;
		return isList(v) ? v.map((x) => (run = add(run, x))) : fail("DATA TYPE");
	}),
	"ΔList(": whole(1, 1, (_, [v]) => (isList(v) && v.length > 1 ? v.slice(1).map((x, i) => sub(x, v[i]!)) : fail("DATA TYPE"))),
	"augment(": whole(2, 2, (_, [a, b]) => {
		if (isList(a) && isList(b)) return [...a, ...b];
		const [x, y] = [asMat(a!), asMat(b!)];
		return x.length === y.length ? { mat: x.map((row, i) => [...row, ...y[i]!]) } : fail("DIMENSION MISMATCH");
	}),
	"mean(": whole(1, 2, (_, args) => weighted(args).mean),
	"median(": whole(1, 2, (_, args) => weighted(args).five?.[2] ?? fail("DOMAIN")),
	"stdDev(": whole(1, 2, (_, args) => weighted(args).Sx ?? fail("DIVIDE BY 0")),
	"variance(": whole(1, 2, (_, args) => (weighted(args).Sx ?? fail("DIVIDE BY 0")) ** 2),
	"sum(": total("sum"), "prod(": total("prod"),

	"det(": whole(1, 1, (_, [m]) => M.det(asMat(m!))),
	"identity(": whole(1, 1, (_, [n]) => ({ mat: M.identity(asInt(n!)) })),
	"ref(": whole(1, 1, (_, [m]) => ({ mat: M.rowReduce(asMat(m!), false) })),
	"rref(": whole(1, 1, (_, [m]) => ({ mat: M.rowReduce(asMat(m!), true) })),
	"rowSwap(": whole(3, 3, (_, [v, a, b]) => { const m = M.copy(asMat(v!)), i = rowIndex(m, a!), j = rowIndex(m, b!); [m[i], m[j]] = [m[j]!, m[i]!]; return { mat: m }; }),
	"row+(": whole(3, 3, (_, [v, a, b]) => { const m = M.copy(asMat(v!)), i = rowIndex(m, a!), j = rowIndex(m, b!); m[j] = m[j]!.map((x, k) => x + m[i]![k]!); return { mat: m }; }),
	"*row(": whole(3, 3, (_, [k, v, a]) => { const m = M.copy(asMat(v!)), i = rowIndex(m, a!); m[i] = m[i]!.map((x) => x * asReal(k!)); return { mat: m }; }),
	"*row+(": whole(4, 4, (_, [k, v, a, b]) => { const m = M.copy(asMat(v!)), i = rowIndex(m, a!), j = rowIndex(m, b!); m[j] = m[j]!.map((x, c) => x + asReal(k!) * m[i]![c]!); return { mat: m }; }),

	"normalpdf(": reals(1, 3, D.normalpdf), "normalcdf(": reals(2, 4, D.normalcdf),
	"invNorm(": { min: 1, max: 4, run: (_, args) => {
		// The colour model's fourth value says which side the area is on.
		const side = args[3] === undefined ? "LEFT" : rowText(asStr(args[3]));
		return spread(args.slice(0, 3), (area, m = 0, s = 1) => {
			const [a, mu, sd] = [real(area), real(m), real(s)];
			return D.invNorm(side === "RIGHT" ? 1 - a : side === "CENTER" ? (1 + a) / 2 : a, mu, sd);
		});
	} },
	"tpdf(": reals(2, 2, D.tpdf), "tcdf(": reals(3, 3, D.tcdf), "invT(": reals(2, 2, D.invT),
	"χ²pdf(": reals(2, 2, D.chi2pdf), "χ²cdf(": reals(3, 3, D.chi2cdf),
	"Fpdf(": reals(3, 3, D.fpdf), "Fcdf(": reals(4, 4, D.fcdf),
	"binompdf(": binomial(D.binompdf), "binomcdf(": binomial(D.binomcdf), "invBinom(": reals(3, 3, D.invBinom),
	"poissonpdf(": reals(2, 2, D.poissonpdf), "poissoncdf(": reals(2, 2, D.poissoncdf),
	"geometpdf(": reals(2, 2, D.geometpdf), "geometcdf(": reals(2, 2, D.geometcdf),

	"tvm_Pmt": tvm("PMT"), "tvm_I%": tvm("I%"), "tvm_PV": tvm("PV"), "tvm_N": tvm("fin§N"), "tvm_FV": tvm("FV"),
	"npv(": whole(3, 4, (_, [rate, first, flows, freq]) => F.npv(asReal(rate!), asReal(first!), asList(flows!), freq === undefined ? undefined : asList(freq))),
	"irr(": whole(2, 3, (_, [first, flows, freq]) => F.irr(asReal(first!), asList(flows!), freq === undefined ? undefined : asList(freq))),
	"bal(": whole(1, 2, (e, [n, digits]) => F.balance(loan(e), asInt(n!), digits === undefined ? undefined : asInt(digits))),
	"ΣPrn(": whole(2, 3, (e, [a, b, digits]) => F.principal(loan(e), asInt(a!), asInt(b!), digits === undefined ? undefined : asInt(digits))),
	"ΣInt(": whole(2, 3, (e, [a, b, digits]) => F.interest(loan(e), asInt(a!), asInt(b!), digits === undefined ? undefined : asInt(digits))),
	"▸Nom(": reals(2, 2, (rate, n) => 100 * n * ((1 + rate / 100) ** (1 / n) - 1)),
	"▸Eff(": reals(2, 2, (rate, n) => 100 * ((1 + rate / 100 / n) ** n - 1)),
	"dbd(": reals(2, 2, F.daysBetween),

	"length(": whole(1, 1, (_, [s]) => asStr(s!).length),
	"sub(": whole(3, 3, (_, [s, from, size]) => {
		const row = asStr(s!), at = asInt(from!), n = asInt(size!);
		return at < 1 || n < 1 || at + n - 1 > row.length ? fail("INVALID DIMENSION") : { str: row.slice(at - 1, at - 1 + n) };
	}),
	"inString(": whole(2, 3, (_, [s, find, from]) => {
		const row = asStr(s!), want = asStr(find!);
		for (let i = from === undefined ? 0 : asInt(from) - 1; i + want.length <= row.length; i++) if (want.every((node, j) => node === row[i + j])) return i + 1;
		return 0;
	}),
	"expr(": whole(1, 1, (e, [s]) => e.nested(() => evaluate(e, readExpr(asStr(s!))))),
	"toString(": whole(1, 2, (e, [v]) => ({ str: digitsOf(e, v!) })),
	"eval(": whole(1, 1, (e, [v]) => ({ str: digitsOf(e, v!) })),

	"pxl-Test(": whole(2, 2, (e, [r, c]) => {
		const [y, x] = [asInt(r!), asInt(c!)];
		const near = (ax: number, ay: number, bx: number, by: number) => {
			const [dx, dy] = [bx - ax, by - ay], t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
			return Math.hypot(x - ax - t * dx, y - ay - t * dy) <= 0.6;
		};
		return e.pixels.has(y * GRAPH_W + x) || e.drawings.some((d) => d.d === "line" && d.pts.some((p, i) => i > 0 && near(...d.pts[i - 1]!, ...p))) ? 1 : 0;
	}),

	getKey: whole(0, 0, (e) => { const key = e.lastKey; e.lastKey = 0; return key; }),
	getDate: whole(0, 0, () => { const d = new Date(); return [d.getFullYear(), d.getMonth() + 1, d.getDate()]; }),
	getTime: whole(0, 0, () => { const d = new Date(); return [d.getHours(), d.getMinutes(), d.getSeconds()]; }),
	startTmr: whole(0, 0, () => Math.floor(Date.now() / 1000)),
	"checkTmr(": reals(1, 1, (from) => Math.floor(Date.now() / 1000) - from),
	"timeCnv(": whole(1, 1, (_, [v]) => { const s = asInt(v!); return [Math.floor(s / 86400), Math.floor(s / 3600) % 24, Math.floor(s / 60) % 60, s % 60]; }),
	"dayOfWk(": whole(3, 3, (_, [y, m, d]) => new Date(asInt(y!), asInt(m!) - 1, asInt(d!)).getDay() + 1),
};

const varName = (a: Ast | undefined): string => (a?.t === "var" ? a.n : fail("ARGUMENT"));
const along = (env: Env, body: Ast, name: string) => (x: number) => env.withVar(name, x, () => asReal(evaluate(env, body)));
const at = (env: Env, args: Ast[], i: number) => asReal(evaluate(env, args[i]!));

/** Functions that work with the expression itself, not its value. */
const LAZY: Record<string, Lazy> = {
	"nDeriv(": { min: 3, max: 4, run: (env, args) => {
		const f = (x: number) => env.withVar(varName(args[1]), x, () => evaluate(env, args[0]!));
		const step = args[3] ? at(env, args, 3) : 1e-3, where = evaluate(env, args[2]!);
		return spread([where], (x) => slope((v) => asReal(f(v)), real(x), step));
	} },
	"fnInt(": { min: 4, max: 5, run: (env, args) => {
		const f = along(env, args[0]!, varName(args[1]));
		return spread([evaluate(env, args[2]!), evaluate(env, args[3]!)], (a, b) => {
			const area = integrate(f, real(a), real(b!));
			return Math.abs(area) < 1e-13 ? 0 : area;
		});
	} },
	"fMin(": { min: 4, max: 5, run: (env, args) => lowest(along(env, args[0]!, varName(args[1])), ...bounds(env, args)) },
	"fMax(": { min: 4, max: 5, run: (env, args) => { const f = along(env, args[0]!, varName(args[1])); return lowest((x) => -f(x), ...bounds(env, args)); } },
	"solve(": { min: 3, max: 4, run: (env, args) => {
		const guess = evaluate(env, args[2]!), range = args[3] ? asList(evaluate(env, args[3])) : [];
		// X²=2 is solved as X²−2; the "=" alone would only say true or false.
		const body = args[0]!, zero: Ast = body.t === "bin" && body.op === "=" ? { ...body, op: "−" } : body;
		return solveNear(along(env, zero, varName(args[1])), asReal(isList(guess) ? guess[0]! : guess), range[0], range[1]);
	} },
	"seq(": { min: 4, max: 5, run: (env, args) => {
		const name = varName(args[1]), from = at(env, args, 2), to = at(env, args, 3), step = args[4] ? at(env, args, 4) : 1;
		if (step === 0 || (to - from) / step < 0) return fail("INCREMENT");
		const size = Math.floor((to - from) / step + 1e-10) + 1;
		if (size > MAX_LIST) return fail("INVALID DIMENSION");
		return Array.from({ length: size }, (_, i) => env.withVar(name, r14(from + i * step), () => num(evaluate(env, args[0]!))));
	} },
	"Σ(": { min: 4, max: 4, run: (env, args) => {
		const name = varName(args[1]), from = asInt(evaluate(env, args[2]!)), to = asInt(evaluate(env, args[3]!));
		if (to - from > 100_000) return fail("MEMORY");
		let out: Num = 0;
		for (let i = from; i <= to; i++) out = add(out, env.withVar(name, i, () => num(evaluate(env, args[0]!))));
		return out;
	} },
	"piecewise(": { min: 1, max: 20, run: (env, args) => {
		for (let i = 0; i < args.length; i += 2) if (args[i + 1] === undefined || at(env, args, i + 1) !== 0) return evaluate(env, args[i]!);
		return fail("DOMAIN");
	} },
};
const bounds = (env: Env, args: Ast[]): [number, number] => { const lo = at(env, args, 2), hi = at(env, args, 3); return lo < hi ? [lo, hi] : fail("BOUND"); };

export const FUNCTION_TOKENS = [...Object.keys(FUNCTIONS), ...Object.keys(LAZY)];

// ─── operators ──────────────────────────────────────────────────────────────

const truth = (yes: boolean): number => (yes ? 1 : 0);
const compare: Record<string, (a: number, b: number) => boolean> = {
	">": (a, b) => a > b && !sameNum(a, b), "≥": (a, b) => a >= b || sameNum(a, b), "<": (a, b) => a < b && !sameNum(a, b), "≤": (a, b) => a <= b || sameNum(a, b),
};
const same = (a: Num, b: Num) => sameNum(re(a), re(b)) && sameNum(im(a), im(b));

function binary(env: Env, op: string, a: Value, b: Value): Value {
	if (typeof a === "number" && typeof b === "number") {
		switch (op) {
			case "+": return add(a, b);
			case "−": return sub(a, b);
			case "×": return chk(a * b);
			case "÷": return b === 0 ? fail("DIVIDE BY 0") : chk(a / b);
		}
	}
	if (isStr(a) || isStr(b)) {
		if (!isStr(a) || !isStr(b)) return fail("DATA TYPE");
		if (op === "+") return { str: [...a.str, ...b.str] };
		if (op === "=" || op === "≠") return truth((JSON.stringify(a.str) === JSON.stringify(b.str)) === (op === "="));
		return fail("DATA TYPE");
	}
	if (isMat(a) || isMat(b)) return matrixOp(op, a, b);
	return spread([a, b], (x, y) => {
		switch (op) {
			case "+": return add(x, y!);
			case "−": return sub(x, y!);
			case "×": return mul(x, y!);
			case "÷": return div(x, y!);
			case "^": return stayReal(env, pow(x, y!), x, y!);
			case "ˣ√": return stayReal(env, root(x, y!), x, y!);
			case "nPr": return choose(x, y!, true);
			case "nCr": return choose(x, y!, false);
			case "=": return truth(same(x, y!));
			case "≠": return truth(!same(x, y!));
			case "and": return truth(real(x) !== 0 && real(y!) !== 0);
			case "or": return truth(real(x) !== 0 || real(y!) !== 0);
			case "xor": return truth((real(x) !== 0) !== (real(y!) !== 0));
			default: return truth(compare[op]!(real(x), real(y!)));
		}
	});
}
function matrixOp(op: string, a: Value, b: Value): Value {
	if (isMat(a) && isMat(b)) {
		switch (op) {
			case "+": return { mat: M.zip(a.mat, b.mat, (x, y) => real(add(x, y))) };
			case "−": return { mat: M.zip(a.mat, b.mat, (x, y) => real(sub(x, y))) };
			case "×": return { mat: M.times(a.mat, b.mat) };
			case "=": case "≠": return truth(M.zip(a.mat, b.mat, (x, y) => truth(sameNum(x, y))).flat().every((x) => x === 1) === (op === "="));
		}
		return fail("DATA TYPE");
	}
	if (op === "×") {
		const [m, k] = isMat(a) ? [a, b] : [b as MatV, a];
		return { mat: m.mat.map((row) => row.map((x) => chk(x * asReal(k)))) };
	}
	if (op === "÷" && isMat(a)) { const k = asReal(b); return { mat: a.mat.map((row) => row.map((x) => real(div(x, k)))) }; }
	if (op === "^" && isMat(a)) return { mat: M.power(a.mat, asInt(b)) };
	return fail("DATA TYPE");
}

function postfix(env: Env, op: string, a: Value): Value {
	if (isMat(a)) {
		if (op === "ᵀ") return { mat: M.transpose(a.mat) };
		if (op === "⁻¹") return { mat: M.inverse(a.mat) };
		if (op === "²" || op === "³") return { mat: M.power(a.mat, op === "²" ? 2 : 3) };
		return fail("DATA TYPE");
	}
	return spread([a], (x) => {
		switch (op) {
			case "²": return mul(x, x);
			case "³": return mul(mul(x, x), x);
			case "⁻¹": return div(1, x);
			case "!": return factorial(real(x));
			case "°": return env.degrees ? x : (real(x) * Math.PI) / 180;
			case "ʳ": return env.degrees ? (real(x) * 180) / Math.PI : x;
			default: return fail("DATA TYPE");
		}
	});
}

// ─── the tree, worked out ───────────────────────────────────────────────────

export function evaluate(env: Env, a: Ast): Value {
	switch (a.t) {
		case "num": return a.v;
		case "const": return a.n === "π" ? Math.PI : a.n === "e" ? Math.E : { re: 0, im: 1 };
		case "var": return env.s.vars[a.n] ?? 0;
		case "list": { const list = env.s.lists[a.n]; return list === undefined ? fail("UNDEFINED") : list.length ? list : fail("INVALID DIMENSION"); }
		case "mat": return { mat: env.s.mats[a.n] ?? fail("UNDEFINED") };
		case "str": return { str: env.s.strs[a.n] ?? fail("UNDEFINED") };
		case "sys": return env.sys(a.n);
		case "ans": return env.s.ans;
		case "text": return { str: a.row };
		case "items": return a.items.length > MAX_LIST ? fail("INVALID DIMENSION") : a.items.map((item) => num(evaluate(env, item)));
		case "rows": {
			const mat = a.rows.map((row) => row.map((x) => asReal(evaluate(env, x))));
			return mat.some((row) => row.length !== mat[0]!.length) ? fail("DIMENSION MISMATCH") : { mat };
		}
		case "eq": return equation(env, a.n, null);
		case "idx": return indexed(env, a);
		case "neg": { const v = evaluate(env, a.a); return isMat(v) ? { mat: v.mat.map((row) => row.map((x) => -x)) } : spread([v], neg); }
		case "post": return postfix(env, a.op, evaluate(env, a.a));
		case "dms": {
			const deg = asReal(evaluate(env, a.d)) + asReal(evaluate(env, a.m)) / 60 + asReal(evaluate(env, a.s)) / 3600;
			return env.degrees ? deg : (deg * Math.PI) / 180;
		}
		case "bin": return binary(env, a.op, evaluate(env, a.a), evaluate(env, a.b));
		case "call": {
			const lazy = LAZY[a.f];
			if (lazy) return a.args.length < lazy.min || a.args.length > lazy.max ? fail("ARGUMENT") : lazy.run(env, a.args);
			const f = FUNCTIONS[a.f] ?? fail("SYNTAX");
			// dim( of an empty list is 0, not an error.
			if (a.f === "dim(" && a.args[0]?.t === "list" && env.s.lists[a.args[0].n]?.length === 0) return 0;
			if (a.args.length < f.min || a.args.length > f.max) return fail("ARGUMENT");
			return f.run(env, a.args.map((x) => evaluate(env, x)));
		}
	}
}

function indexed(env: Env, a: Ast & { t: "idx" }): Value {
	if (a.of.t === "eq") {
		if (a.args.length !== 1) return fail("ARGUMENT");
		const x = evaluate(env, a.args[0]!);
		return spread([x], (v) => num(equation(env, (a.of as { n: string }).n, v)));
	}
	const of = evaluate(env, a.of);
	if (isMat(of) && a.args.length === 2) {
		const [r, c] = a.args.map((x) => asInt(evaluate(env, x))) as [number, number];
		return of.mat[r - 1]?.[c - 1] ?? fail("INVALID DIMENSION");
	}
	if (a.args.length !== 1) return fail("ARGUMENT");
	const i = evaluate(env, a.args[0]!);
	if (isList(of)) return of[asInt(i) - 1] ?? fail("INVALID DIMENSION");
	return binary(env, "×", of, i);
}

const RUNS_ON = (name: string) => (name.startsWith("Y") && name.length === 2 || name === "stat§RegEQ" ? "X" : name.startsWith("r") ? "θ" : name.length === 1 ? "n" : "T");
/** Y1, r1, u…: at a value, or where its variable stands now. */
export function equation(env: Env, name: string, x: Num | null): Value {
	const row = name === "stat§RegEQ" ? env.s.regEq : env.s.eqs[name]!.row;
	if (row.length === 0) return fail("UNDEFINED");
	if (name.length === 1) return sequence(env, name, asInt(x ?? env.s.vars.n ?? 0));
	return env.nested(() => {
		const body = readExpr(row);
		return x === null ? evaluate(env, body) : env.withVar(RUNS_ON(name), x, () => evaluate(env, body));
	});
}

/** u(n) from its starting values up, remembering each term. */
export function sequence(env: Env, name: string, n: number): Num {
	const first = Math.round(env.sys("nMin"));
	const start = env.s.seqStart[name]!;
	if (n < first || n > Number.MAX_SAFE_INTEGER) return fail("DOMAIN");
	if (n - first < start.length) return start[n - first]!;
	const known = env.seqCache.get(`${name}${n}`);
	if (known !== undefined) return known;
	const row = env.s.eqs[name]!.row;
	if (row.length === 0) return fail("UNDEFINED");
	const body = readExpr(row);
	const usesSelf = rowHas(row, (node) => node === "u" || node === "v" || node === "w");
	if (usesSelf && start.length === 0) return fail("UNDEFINED");
	const cache = env.seqCache;
	const term = (k: number) => env.nested(() => {
		const { vars } = env.s;
		const before = vars.n;
		vars.n = k;
		try { return num(evaluate(env, body)); } finally { if (before === undefined) delete vars.n; else vars.n = before; }
	});
	if (n - first > 100_000) return fail("MEMORY");
	for (let k = usesSelf ? first + start.length : n; k <= n; k++) {
		const key = `${name}${k}`;
		if (!cache.has(key)) cache.set(key, term(k));
	}
	return cache.get(`${name}${n}`)!;
}

// ─── storing ────────────────────────────────────────────────────────────────

const tidyValue = (v: Value): Value => (isList(v) ? v.map(tidy) : isMat(v) ? { mat: v.mat.map((row) => row.map(r14)) } : isStr(v) ? v : tidy(v));

export function store(env: Env, to: Ast, raw: Value): void {
	const v = tidyValue(raw);
	const { s } = env;
	switch (to.t) {
		case "var": s.vars[to.n] = num(v); env.touch(); return;
		case "sys": env.setSys(to.n, asReal(v)); return;
		case "str": s.strs[to.n] = asStr(v); return;
		case "eq":
			if (to.n === "stat§RegEQ") return fail("SYNTAX");
			if (to.n.length === 1 && !isStr(v)) { s.seqStart[to.n] = isList(v) ? v : [num(v)]; env.redraw(); return; }
			env.setEquation(to.n, asStr(v));
			return;
		case "list":
			if (!isList(v)) return fail("DATA TYPE");
			if (v.length > MAX_LIST) return fail("INVALID DIMENSION");
			s.lists[to.n] = v;
			env.touch();
			return;
		case "mat": s.mats[to.n] = asMat(v); env.touch(); return;
		case "idx": return storeAt(env, to, v);
		case "call": {
			if (to.f === "rand") { env.seedRandom(asReal(v)); return; }
			const target = to.args[0];
			if (to.f !== "dim(" || to.args.length !== 1) return fail("SYNTAX");
			if (target?.t === "list") {
				const n = asInt(v), old = s.lists[target.n] ?? [];
				if (n < 0 || n > MAX_LIST) return fail("INVALID DIMENSION");
				s.lists[target.n] = Array.from({ length: n }, (_, i) => old[i] ?? 0);
			} else if (target?.t === "mat") {
				const [r, c] = asList(v), old = s.mats[target.n];
				s.mats[target.n] = M.make(r ?? 0, c ?? 0, (i, j) => old?.[i]?.[j] ?? 0);
			} else return fail("SYNTAX");
			env.touch();
			return;
		}
		default: return fail("SYNTAX");
	}
}
function storeAt(env: Env, to: Ast & { t: "idx" }, v: Value): void {
	const where = to.args.map((x) => asInt(evaluate(env, x)));
	if (to.of.t === "list" && where.length === 1) {
		const old = env.s.lists[to.of.n] ?? [];
		const i = where[0]!;
		if (i < 1 || i > old.length + 1 || i > MAX_LIST) return fail("INVALID DIMENSION");
		env.s.lists[to.of.n] = Object.assign([...old], { [i - 1]: num(v) });
	} else if (to.of.t === "mat" && where.length === 2) {
		const m = M.copy(env.s.mats[to.of.n] ?? fail("UNDEFINED"));
		const [r, c] = where as [number, number];
		if (m[r - 1]?.[c - 1] === undefined) return fail("INVALID DIMENSION");
		m[r - 1]![c - 1] = asReal(v);
		env.s.mats[to.of.n] = m;
	} else if (to.of.t === "eq" && to.of.n.length === 1 && where.length === 1) {
		// {1,1}→u(nMin) comes in as u(1).
		env.s.seqStart[to.of.n] = isList(v) ? v : [num(v)];
		env.redraw();
		return;
	} else return fail("SYNTAX");
	env.touch();
}

// ─── showing an answer ──────────────────────────────────────────────────────

const real10 = (env: Env, x: number): Row => [...formatReal(x, env.numberFormat)];
const fracRow = (env: Env, x: number, mixed = false): Row | null => {
	const f = toFraction(x);
	if (!f || f[1] === 1) return null;
	const sign: Row = f[0] < 0 ? ["⁻"] : [], n = Math.abs(f[0]), d = f[1];
	if (mixed && n > d) return [...sign, { t: "mixed", s: [[...String(Math.floor(n / d))], [...String(n % d)], [...String(d)]] }];
	return [...sign, { t: "frac", s: [[...String(n)], [...String(d)]] }];
};
export type Show = "dec" | "frac" | "mixed" | "dms" | "polar" | "rect";

function dms(env: Env, x: number): Row {
	const deg = Math.abs(x);
	let seconds = Number((deg * 3600).toFixed(3));
	const d = Math.floor(seconds / 3600); seconds -= d * 3600;
	const m = Math.floor(seconds / 60); seconds = Number((seconds - m * 60).toFixed(3));
	return [...(x < 0 ? ["⁻"] : []), ...`${d}°${m}'${seconds}"`];
}
function numRow(env: Env, x: Num, how: Show): Row {
	const one = (v: number): Row => (how === "dms" ? dms(env, v) : (how === "frac" || how === "mixed" ? fracRow(env, v, how === "mixed") : null) ?? real10(env, v));
	if (typeof x === "number") return one(x);
	if (how === "polar" || (how !== "rect" && env.s.mode.complex === "re^θi")) return [...one(absN(x)), { t: "exp", s: [[...one(env.degrees ? (argN(x) * 180) / Math.PI : argN(x)), "i"]] }];
	const size = Math.abs(x.im);
	const imag: Row = [...(size === 1 ? [] : one(size)), "i"];
	return x.re === 0 ? [...(x.im < 0 ? ["⁻"] : []), ...imag] : [...one(x.re), x.im < 0 ? "−" : "+", ...imag];
}

/** An answer as a row, so it can be shown, and pasted back with "," between
 *  list items. */
export function showValue(env: Env, v: Value, gap: " " | "," = " ", how: Show = "dec"): Row {
	if (isStr(v)) return v.str;
	if (isList(v)) return ["{", ...v.flatMap((x, i): Node[] => [...(i ? [gap] : []), ...numRow(env, x, how)]), "}"];
	if (isMat(v)) {
		return gap === " " ? [{ t: "grid", rows: v.mat.map((row) => row.map((x) => numRow(env, x, how))) }]
			: ["[", ...v.mat.flatMap((row): Node[] => ["[", ...row.flatMap((x, i): Node[] => [...(i ? [","] : []), ...numRow(env, x, how)]), "]"]), "]"];
	}
	return numRow(env, v, how);
}

const plainDecimal = (node: Node) => node === "." || node === "ᴇ";
const isFraction = (node: Node) => typeof node === "object" && (node.t === "frac" || node.t === "mixed");
/** Fractions in, fractions out, unless a decimal point was typed. */
export function showFor(env: Env, row: Row, as: Conversion | null, v: Value): Show {
	const { answers, fractionType } = env.s.mode;
	const frac: Show = fractionType === "Un/d" ? "mixed" : "frac";
	const hadFraction = rowHas(row, isFraction);
	const natural: Show = answers === "Dec" || rowHas(row, plainDecimal) ? "dec" : hadFraction || answers === "Frac-Approx" ? frac : "dec";
	switch (as) {
		case "▸Frac": return "frac";
		case "▸n/d◂▸Un/d": return hadFraction && rowHas(row, (n) => typeof n === "object" && n.t === "mixed") ? "frac" : "mixed";
		case "▸F◂▸D": return hadFraction || (typeof v === "number" && !toFraction(v)) ? "dec" : frac;
		case "▸Dec": return "dec";
		case "▸DMS": return "dms";
		case "▸Rect": return "rect";
		case "▸Polar": return "polar";
		default: return natural;
	}
}

/** Work a line out under the current settings. */
export function compute(env: Env, row: Row, e: Ast): Value {
	env.complexOk = env.s.mode.complex !== "Real" || rowHas(row, (node) => node === "i");
	env.depth = 0;
	return tidyValue(evaluate(env, e));
}
/** A number typed into a setting, a table cell or a prompt. */
export const numberFrom = (env: Env, row: Row): number => asReal(compute(env, row, readExpr(row.map((x) => x))));

/** One graph's height at x; NaN where it has none. */
export function graphValue(env: Env, name: string, x: number): number {
	env.complexOk = false;
	env.depth = 0;
	try {
		const v = equation(env, name, x);
		return typeof v === "number" ? v : NaN;
	} catch { return NaN; }
}
export { isEquation, polar };
export type { ListV };
