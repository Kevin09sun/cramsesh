/** The calculator's arithmetic, against answers a real TI-84 shows. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { randBin } from "../lib/calculator/dist.ts";
import { irr, npv } from "../lib/calculator/finance.ts";
import { Env } from "../lib/calculator/env.ts";
import { compute, showFor, showValue, store } from "../lib/calculator/eval.ts";
import { CalcError } from "../lib/calculator/num.ts";
import { readStatement, rowText, type Row } from "../lib/calculator/parse.ts";
import { FUNCTION_TOKENS } from "../lib/calculator/eval.ts";

const NAMES = [...FUNCTION_TOKENS, "Ans", "and", "or", "xor", "nPr", "nCr", "⁻¹", "ˣ√", "▸Frac", "▸Dec", "▸DMS", "▸Rect", "▸Polar", "Y1", "Y2", "L1", "L2", "L3", "[A]", "[B]", "Str1", "Xmin"]
	.sort((a, b) => b.length - a.length);
/** Typed text to tokens, longest name first. */
export function tokens(text: string): Row {
	const row: Row = [];
	while (text) {
		const name = NAMES.find((n) => text.startsWith(n)) ?? [...text][0]!;
		row.push(name);
		text = text.slice(name.length);
	}
	return row;
}
function run(env: Env, text: string): string {
	const row = tokens(text);
	try {
		const line = readStatement(row, () => false);
		assert.equal(line.t, "expr");
		if (line.t !== "expr") return "";
		const v = compute(env, row, line.e);
		if (line.to) store(env, line.to, v);
		env.s.ans = v;
		return rowText(showValue(env, v, " ", showFor(env, row, line.as, v)));
	} catch (error) {
		if (error instanceof CalcError) return `ERR:${error.code}`;
		throw error;
	}
}
const check = (cases: [string, string][], setup: (env: Env) => void = () => {}) => {
	const wrong: string[] = [];
	for (const [typed, shown] of cases) {
		const env = new Env();
		setup(env);
		const got = run(env, typed);
		if (got !== shown) wrong.push(`${typed} → ${got}, expected ${shown}`);
	}
	assert.deepEqual(wrong, []);
};

describe("calculator, from the release review", () => {
	it("solves an equation as well as an expression", () => check([
		["solve(X²=2,X,1)", "1.414213562"], ["solve(cos(X)=X,X,1)", ".7390851332"], ["solve(X²−2,X,1)", "1.414213562"],
	]));
	it("answers at once when asked for too much", () => {
		const start = performance.now();
		check([
			["binompdf(1000000,.5)", "ERR:INVALID DIMENSION"], ["binomcdf(1000000,.5)", "ERR:INVALID DIMENSION"], ["1000000000nCr500000000", "ERR:OVERFLOW"], ["1000000000nPr500000000", "ERR:OVERFLOW"],
			["randBin(1000000000,0)", "0"], ["randBin(1000000000,1)", "1000000000"], ["invBinom(.5,1000000,.5)", "500000"], ["dim(binompdf(998,.5))", "999"],
			["npv(5,0,{1},{1000000000})", "ERR:DOMAIN"], ["npv(0,0,L1,L2)", "4994500500"], ["abs(npv(irr(⁻1,L1,L2),⁻1,L1,L2))<1ᴇ⁻6", "1"],
			["Σ(1,X,10000000000000000,10000000000000000)", "ERR:DOMAIN"], ["u(10000000000000000)", "ERR:DOMAIN"], ["bal(1000000000)", "ERR:DOMAIN"],
		], (env) => { env.s.lists.L1 = Array.from({ length: 999 }, (_, i) => i + 1); env.s.lists.L2 = env.s.lists.L1.map(() => 9999); env.s.sys.nMin = 1e16; env.s.eqs.u!.row = ["n"]; });
		assert.ok(performance.now() - start < 2000);
	});
	it("draws large random counts from the right spread", () => {
		const env = new Env();
		for (const [n, p] of [[5000, 0.05], [5000, 0.95], [100_000, 0.4]] as const) {
			const draws = Array.from({ length: 4000 }, () => randBin(() => env.random(), n, p)), mean = draws.reduce((a, b) => a + b) / draws.length;
			const spread = Math.sqrt(draws.reduce((a, b) => a + (b - mean) ** 2, 0) / draws.length), sd = Math.sqrt(n * p * (1 - p));
			assert.ok(Math.abs(mean - n * p) < 6 * sd / Math.sqrt(draws.length), `${n} ${p} mean ${mean}`);
			assert.ok(Math.abs(spread / sd - 1) < 0.08, `${n} ${p} spread ${spread} for ${sd}`);
		}
	});
	it("adds up a loan without rounding unless told to", () => check([["round(ΣPrn(1,60),2)", "⁻4930.14"]], (env) => {
		Object.assign(env.s.sys, { "fin§N": 360, "I%": 8, PV: 100000, FV: 0, "P/Y": 12, "C/Y": 12 });
		env.s.sys.PMT = -733.7645738793778;
	}));
	it("adds up repeated cash flows as if written out", () => {
		for (const p of [12, 0.0001, 0, -3]) {
			const plain = npv(p, -100, [30, 30, 30, 50, 50, 20]), short = npv(p, -100, [30, 99, 50, 20], [3, 0, 2, 1]);
			assert.ok(Math.abs(plain - short) < 1e-10, `${p}: ${plain} ${short}`);
			assert.ok(Math.abs(plain - [30, 30, 30, 50, 50, 20].reduce((s, v, i) => s + v / (1 + p / 100) ** (i + 1), -100)) < 1e-10);
		}
		assert.ok(Math.abs(irr(-100, [60, 60]) - irr(-100, [60], [2])) < 1e-10);
	});
	it("refuses dates that do not exist", () => check([["dbd(2.3124,3.0124)", "ERR:DOMAIN"], ["dbd(2.2924,3.0124)", "1"], ["dbd(2.2923,3.0123)", "ERR:DOMAIN"]]));
	it("keeps its defaults when what was saved is damaged", () => {
		const env = new Env();
		env.load({ lists: null, sys: { Xmin: null, Xmax: 5 }, mode: "x", ans: "x", plots: [{ on: 3 }], eqs: [] } as never);
		const base = new Env().s;
		assert.deepEqual([env.s.lists, env.s.sys.Xmin, env.s.sys.Xmax, env.s.mode, env.s.ans, env.s.plots, env.s.eqs], [base.lists, base.sys.Xmin, 5, base.mode, 0, base.plots, base.eqs]);
		env.load({ mode: { fix: -1 } } as never); assert.equal(env.s.mode.fix, null); env.load({ mode: { fix: 2 } } as never); assert.equal(env.s.mode.fix, 2);
	});
});

describe("calculator arithmetic", () => {
	it("follows the TI order of operations", () => check([
		["2+3×4", "14"], ["⁻3²", "⁻9"], ["(⁻3)²", "9"], ["2^3^2", "64"], ["1÷2(4)", "2"], ["2π", "6.283185307"], ["6÷2(1+2)", "9"], ["5×⁻3", "⁻15"], ["2^⁻2", ".25"],
		["5−⁻3", "8"], ["5nCr2×2", "20"], ["3!²", "36"], ["√(16", "4"], ["2√(9)", "6"], ["3ˣ√27", "3"], ["2⁻¹", ".5"], ["(1+2", "3"], ["1=1 ".trim(), "1"], ["2>3or1<2", "1"], ["5−", "ERR:SYNTAX"], ["2−−3", "ERR:SYNTAX"],
	]));
	it("shows numbers as the calculator does", () => check([
		["1÷3", ".3333333333"], ["2÷3", ".6666666667"], ["1÷300", ".0033333333"], [".001", ".001"], [".0001", "1ᴇ⁻4"], ["10^(10)", "1ᴇ10"], ["9999999999", "9999999999"], ["12345678901", "1.23456789ᴇ10"],
		["100000×100000", "1ᴇ10"], [".1+.2", ".3"], [".1+.2−.3", "0"], ["1ᴇ5", "100000"], ["10^(100)", "ERR:OVERFLOW"], ["1÷0", "ERR:DIVIDE BY 0"], ["√(2)²", "2"], ["69!", "1.711224524ᴇ98"], ["70!", "ERR:OVERFLOW"], [".5!", ".8862269255"], ["0^0", "ERR:DOMAIN"],
	]));
	it("handles fixed, scientific and engineering notation", () => {
		check([["1÷3", ".33"], ["2", "2.00"], ["1234.567", "1234.57"]], (e) => { e.s.mode.fix = 2; });
		check([["12345", "1.2345ᴇ4"], ["0", "0ᴇ0"]], (e) => { e.s.mode.notation = "Sci"; });
		check([["12345", "12.345ᴇ3"], [".00012", "120ᴇ⁻6"]], (e) => { e.s.mode.notation = "Eng"; });
	});
	it("does trigonometry in radians and degrees", () => {
		check([["sin(π)", "0"], ["cos(π)", "⁻1"], ["sin(π÷6)", ".5"], ["tan(π÷2)", "ERR:DOMAIN"], ["tan(π÷4)", "1"], ["sin⁻¹(1)", "1.570796327"], ["sin⁻¹(2)", "ERR:DOMAIN"], ["sin(30°)", ".5"], ["cosh(1)", "1.543080635"], ["R▸Pr(3,4)", "5"]]);
		check([["sin(30)", ".5"], ["cos(60)", ".5"], ["tan(90)", "ERR:DOMAIN"], ["tan⁻¹(1)", "45"], ["cos(πʳ)", "⁻1"], ["30.5▸DMS", "30°30'0\""], ["5°30'15\"", "5.504166667"], ["P▸Rx(2,60)", "1"]], (e) => { e.s.mode.angle = "Degree"; });
	});
	it("gives complex answers only when asked", () => {
		check([["√(⁻1)", "ERR:NONREAL ANSWERS"], ["i²", "⁻1"], ["(1+i)(1−i)", "2"], ["(⁻8)^(1÷3)", "⁻2"], ["ln(⁻1)", "ERR:NONREAL ANSWERS"], ["(3+4i)÷(1−2i)", "⁻1+2i"], ["abs(3+4i)", "5"], ["conj(2+i)", "2−i"], ["e^(iπ)", "⁻1"]]);
		check([["√(⁻4)", "2i"], ["(⁻1)^.5", "i"]], (e) => { e.s.mode.complex = "a+bi"; });
	});
	it("works with fractions", () => {
		check([[".75▸Frac", "3/4"], [".3333333333333▸Frac", "1/3"], ["π▸Frac", "3.141592654"], ["⁻1.5▸Frac", "⁻3/2"]]);
		const env = new Env();
		const half: Row = [{ t: "frac", s: [["1"], ["2"]] }, "+", { t: "frac", s: [["1"], ["3"]] }];
		const line = readStatement(half, () => false);
		if (line.t !== "expr") throw new Error();
		const v = compute(env, half, line.e);
		assert.equal(rowText(showValue(env, v, " ", showFor(env, half, null, v))), "5/6");
	});
	it("covers MATH, NUM and PROB", () => check([
		["nDeriv(X^3,X,2)", "12.000001"], ["fnInt(X²,X,0,3)", "9"], ["fnInt(1÷X,X,1,e)", "1"], ["fnInt(√(X),X,0,1)", ".6666666667"], ["fMin(X²−4X,X,0,10)", "2"], ["fMax(sin(X),X,0,3)", "1.570796327"], ["solve(X²−2,X,1)", "1.414213562"], ["Σ(K²,K,1,10)", "385"],
		["logBASE(8,2)", "3"], ["round(π,3)", "3.142"], ["iPart(⁻2.7)", "⁻2"], ["int(⁻2.7)", "⁻3"], ["fPart(2.75)", ".75"], ["lcm(12,18)", "36"], ["gcd(12,18)", "6"], ["remainder(17,5)", "2"], ["min({3,1,2})", "1"], ["max(3,7)", "7"],
		["10nPr3", "720"], ["52nCr5", "2598960"], ["5!", "120"], ["abs({⁻1,2})", "{1 2}"], ["sin(", "ERR:SYNTAX"], ["sin(1,2)", "ERR:ARGUMENT"], ["piecewise(1,2>3,5,1=1)", "5"],
	]));
	it("handles lists", () => check([
		["{1,2,3}+1", "{2 3 4}"], ["{1,2}{3,4}", "{3 8}"], ["{1,2}+{1,2,3}", "ERR:DIMENSION MISMATCH"], ["seq(X²,X,1,5)", "{1 4 9 16 25}"], ["sum({1,2,3,4})", "10"], ["prod({2,3,4})", "24"], ["cumSum({1,2,3})", "{1 3 6}"], ["ΔList({1,4,9})", "{3 5}"],
		["mean({1,2,3,4})", "2.5"], ["median({5,1,3})", "3"], ["stdDev({1,2,3,4})", "1.290994449"], ["variance({1,2,3,4})", "1.666666667"], ["dim({4,5,6})", "3"], ["augment({1},{2,3})", "{1 2 3}"], ["L1", "ERR:INVALID DIMENSION"], ["mean({1,2},{3,1})", "1.25"],
	]));
	it("handles matrices", () => check([
		["[[1,2][3,4]]×[[1,0][0,1]]", "[[1 2][3 4]]"], ["det([[1,2][3,4]])", "⁻2"], ["[[1,2][3,4]]⁻¹", "[[⁻2 1][1.5 ⁻.5]]"], ["rref([[1,2,3][4,5,6]])", "[[1 0 ⁻1][0 1 2]]"], ["[[1,2][2,4]]⁻¹", "ERR:SINGULAR MATRIX"], ["[[1,2][3,4]]ᵀ", "[[1 3][2 4]]"], ["identity(2)", "[[1 0][0 1]]"], ["[[1,1][1,0]]^10", "[[89 55][55 34]]"], ["ref([[1,2][3,4]])", "[[1 1.333333333][0 1]]"],
	]));
	it("matches the DISTR menu", () => check([
		["normalcdf(⁻1,1)", ".6826894921"], ["normalcdf(⁻1ᴇ99,1.96)", ".9750021049"], ["normalcdf(90,110,100,15)", ".4950149249"], ["normalpdf(0)", ".3989422804"], ["invNorm(.975)", "1.959963985"], ["invNorm(.9,100,15)", "119.2232735"],
		["tcdf(⁻2,2,10)", ".9266119652"], ["invT(.975,10)", "2.228138852"], ["χ²cdf(0,3.841458821,1)", ".95"], ["Fcdf(0,4.964602744,1,10)", ".95"], ["binompdf(10,.5,5)", ".24609375"], ["binomcdf(10,.5,5)", ".623046875"], ["binompdf(2,.5)", "{.25 .5 .25}"],
		["poissonpdf(3,2)", ".2240418077"], ["poissoncdf(3,2)", ".4231900811"], ["geometpdf(.2,3)", ".128"], ["geometcdf(.2,3)", ".488"], ["invBinom(.5,10,.5)", "5"], ["normalcdf(5,1ᴇ99)", "2.866515719ᴇ⁻7"],
	]));
	it("stores and recalls", () => {
		const env = new Env();
		assert.equal(run(env, "5→A"), "5");
		assert.equal(run(env, "2A+1"), "11");
		assert.equal(run(env, "Ans×2"), "22");
		assert.equal(run(env, "{4,5,6}→L1"), "{4 5 6}");
		assert.equal(run(env, "9→L1(2)"), "9");
		assert.equal(run(env, "L1"), "{4 9 6}");
		assert.equal(run(env, "\"X²+1\"→Y1"), "X²+1");
		assert.equal(run(env, "Y1(3)"), "10");
		assert.equal(run(env, "Y1({1,2})"), "{2 5}");
		assert.equal(run(env, "[[1,2][3,4]]→[A]"), "[[1 2][3 4]]");
		assert.equal(run(env, "[A](2,1)"), "3");
		assert.equal(run(env, "0→rand"), "0");
		assert.equal(run(env, "rand"), ".9435974025");
		assert.equal(run(env, "\"HELLO\"→Str1"), "HELLO");
		assert.equal(run(env, "sub(Str1,2,3)"), "ELL");
		assert.equal(run(env, "expr(\"2+3\")"), "5");
		assert.equal(run(env, "\"Y1(X)\"→Y1"), "Y1(X)");
		assert.equal(run(env, "Y1(1)"), "ERR:MEMORY");
	});
	it("runs sequences and finance", () => {
		const env = new Env();
		env.s.eqs.u = { ...env.s.eqs.u!, row: ["u", "(", "n", "−", "1", ")", "+", "u", "(", "n", "−", "2", ")"] };
		env.s.seqStart.u = [1, 1];
		assert.equal(run(env, "u(10)"), "55");
		assert.equal(run(env, "u(50)"), "1.258626903ᴇ10");
		Object.assign(env.s.sys, { "fin§N": 360, "I%": 6, PV: 100000, FV: 0, "P/Y": 12, "C/Y": 12 });
		assert.equal(run(env, "tvm_Pmt"), "⁻599.5505252");
		assert.equal(run(env, "npv(10,⁻100,{60,60})"), "4.132231405");
		assert.equal(run(env, "irr(⁻100,{60,60})"), "13.06623863");
	});
});
