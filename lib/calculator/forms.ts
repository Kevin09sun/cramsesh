/** Screens you fill in: settings, stat wizards, tests, finance. */

import { LineEditor } from "./editor.ts";
import type { Row } from "./parse.ts";

export type Field =
	| { k: "row"; label: string; ed: LineEditor; dirty: boolean; save?: (row: Row) => void }
	| { k: "pick"; label: string; options: string[]; at: number; hover: number; set?: (i: number) => void; swatches?: readonly string[] }
	| { k: "button"; label: string; run: () => void }
	| { k: "note"; label: string };
export interface Form { title: string; fields: Field[]; at: number; /** ALPHA ENTER on a field. */ solve?: (i: number) => void }

export const rowField = (label: string, row: Row, save?: (row: Row) => void): Field & { k: "row" } => ({ k: "row", label, ed: new LineEditor(row), dirty: false, save });
export const pickField = (label: string, options: string[], at: number, set?: (i: number) => void, swatches?: readonly string[]): Field & { k: "pick" } => ({ k: "pick", label, options, at: Math.max(0, at), hover: Math.max(0, at), set, swatches });
export const firstField = (fields: Field[]) => Math.max(0, fields.findIndex((f) => f.k !== "note"));

export interface Ask { label: string; start: string }
const ask = (label: string, start = ""): Ask => ({ label, start });
const XY = [ask("Xlist", "L1"), ask("Ylist", "L2"), ask("FreqList")];

/** What a wizard asks for, in the order the instruction takes it. */
export const WIZARDS: Record<string, { fields: Ask[]; tail?: boolean; run?: boolean; reg?: boolean }> = {
	"normalpdf(": { fields: [ask("x value"), ask("μ", "0"), ask("σ", "1")] },
	"normalcdf(": { fields: [ask("lower", "⁻1ᴇ99"), ask("upper", "1ᴇ99"), ask("μ", "0"), ask("σ", "1")] },
	"invNorm(": { fields: [ask("area"), ask("μ", "0"), ask("σ", "1")], tail: true },
	"invT(": { fields: [ask("area"), ask("df")] },
	"tpdf(": { fields: [ask("x value"), ask("df")] },
	"tcdf(": { fields: [ask("lower", "⁻1ᴇ99"), ask("upper", "1ᴇ99"), ask("df")] },
	"χ²pdf(": { fields: [ask("x value"), ask("df")] },
	"χ²cdf(": { fields: [ask("lower", "0"), ask("upper", "1ᴇ99"), ask("df")] },
	"Fpdf(": { fields: [ask("x value"), ask("dfNumer"), ask("dfDenom")] },
	"Fcdf(": { fields: [ask("lower", "0"), ask("upper", "1ᴇ99"), ask("dfNumer"), ask("dfDenom")] },
	"binompdf(": { fields: [ask("trials"), ask("p"), ask("x value")] },
	"binomcdf(": { fields: [ask("trials"), ask("p"), ask("x value")] },
	"invBinom(": { fields: [ask("area"), ask("trials"), ask("p")] },
	"poissonpdf(": { fields: [ask("λ"), ask("x value")] },
	"poissoncdf(": { fields: [ask("λ"), ask("x value")] },
	"geometpdf(": { fields: [ask("p"), ask("x value")] },
	"geometcdf(": { fields: [ask("p"), ask("x value")] },
	"ShadeNorm(": { fields: [ask("lower", "⁻1ᴇ99"), ask("upper", "1ᴇ99"), ask("μ", "0"), ask("σ", "1")], run: true },
	"Shade_t(": { fields: [ask("lower", "⁻1ᴇ99"), ask("upper", "1ᴇ99"), ask("df")], run: true },
	"Shadeχ²(": { fields: [ask("lower", "0"), ask("upper", "1ᴇ99"), ask("df")], run: true },
	"ShadeF(": { fields: [ask("lower", "0"), ask("upper", "1ᴇ99"), ask("dfNumer"), ask("dfDenom")], run: true },
	"seq(": { fields: [ask("Expr"), ask("Variable", "X"), ask("start", "1"), ask("end"), ask("step", "1")] },
	"randInt(": { fields: [ask("lower"), ask("upper"), ask("n")] },
	"randNorm(": { fields: [ask("μ"), ask("σ"), ask("n")] },
	"randBin(": { fields: [ask("n"), ask("p"), ask("simulations")] },
	"randIntNoRep(": { fields: [ask("lower"), ask("upper"), ask("n")] },
	"1-Var Stats": { fields: [ask("List", "L1"), ask("FreqList")], run: true },
	"2-Var Stats": { fields: XY, run: true },
	...Object.fromEntries(["Med-Med", "LinReg(ax+b)", "QuadReg", "CubicReg", "QuartReg", "LinReg(a+bx)", "LnReg", "ExpReg", "PwrReg", "Logistic"].map((t) => [t, { fields: XY, run: true, reg: true }])),
	SinReg: { fields: [ask("Iterations", "3"), ask("Xlist", "L1"), ask("Ylist", "L2"), ask("Period")], run: true, reg: true },
};

/** A test asks for data in lists, or for the numbers that sum it up. */
export interface TestForm {
	before: Ask[];
	data?: Ask[];
	stats?: Ask[];
	/** Always asked, after either of those. */
	after?: Ask[];
	/** The two sides of the alternative, "μ" and "μ₀" for example. */
	tail?: [left: string, right: string];
	pooled?: boolean;
	level?: boolean;
	reg?: boolean;
	draw?: boolean;
}
const ONE = [ask("List", "L1"), ask("Freq", "1")], TWO = [ask("List1", "L1"), ask("List2", "L2"), ask("Freq1", "1"), ask("Freq2", "1")];
const TWO_T = [ask("x̄1"), ask("Sx1"), ask("n1"), ask("x̄2"), ask("Sx2"), ask("n2")], TWO_Z = [ask("x̄1"), ask("n1"), ask("x̄2"), ask("n2")];
export const TESTS: Record<string, TestForm> = {
	"Z-Test(": { before: [ask("μ₀", "0"), ask("σ", "1")], data: ONE, stats: [ask("x̄"), ask("n")], tail: ["μ", "μ₀"], draw: true },
	"T-Test(": { before: [ask("μ₀", "0")], data: ONE, stats: [ask("x̄"), ask("Sx"), ask("n")], tail: ["μ", "μ₀"], draw: true },
	"2-SampZTest(": { before: [ask("σ1", "1"), ask("σ2", "1")], data: TWO, stats: TWO_Z, tail: ["μ1", "μ2"], draw: true },
	"2-SampTTest": { before: [], data: TWO, stats: TWO_T, tail: ["μ1", "μ2"], pooled: true, draw: true },
	"1-PropZTest(": { before: [ask("p₀"), ask("x"), ask("n")], tail: ["prop", "p₀"], draw: true },
	"2-PropZTest(": { before: [ask("x1"), ask("n1"), ask("x2"), ask("n2")], tail: ["p1", "p2"], draw: true },
	ZInterval: { before: [ask("σ", "1")], data: ONE, stats: [ask("x̄"), ask("n")], level: true },
	TInterval: { before: [], data: ONE, stats: [ask("x̄"), ask("Sx"), ask("n")], level: true },
	"2-SampZInt(": { before: [ask("σ1", "1"), ask("σ2", "1")], data: TWO, stats: TWO_Z, level: true },
	"2-SampTInt": { before: [], data: TWO, stats: TWO_T, level: true, pooled: true },
	"1-PropZInt(": { before: [ask("x"), ask("n")], level: true },
	"2-PropZInt(": { before: [ask("x1"), ask("n1"), ask("x2"), ask("n2")], level: true },
	"χ²-Test(": { before: [ask("Observed", "[A]"), ask("Expected", "[B]")], draw: true },
	"χ²GOF-Test(": { before: [ask("Observed", "L1"), ask("Expected", "L2"), ask("df")], draw: true },
	"2-SampFTest": { before: [], data: TWO, stats: [ask("Sx1"), ask("n1"), ask("Sx2"), ask("n2")], tail: ["σ1", "σ2"], draw: true },
	LinRegTTest: { before: [ask("Xlist", "L1"), ask("Ylist", "L2"), ask("Freq", "1")], tail: ["β & ρ", "0"], reg: true },
	LinRegTInt: { before: [ask("Xlist", "L1"), ask("Ylist", "L2"), ask("Freq", "1")], level: true, reg: true },
};
/** "L1" and "[A]" are one key each; numbers are typed digit by digit. */
export const startRow = (text: string): Row => (/^(L\d|\[[A-J]\])$/.test(text) ? [text] : [...text]);
