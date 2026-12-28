/** Every menu, and the catalog. An item types something, or does something. */

import { COMMAND_TOKENS, PLOT_TYPE_TOKENS } from "./commands.ts";
import { COLORS, FUNCTION_NAMES, PARAMETRIC_NAMES, POLAR_NAMES, type Env } from "./env.ts";
import { FUNCTION_TOKENS } from "./eval.ts";
import { show, type Row, type TemplateKind } from "./parse.ts";

export type Action =
	/** Type this where the cursor is. */
	| { put: Row }
	/** A stacked template, or its one-line form in CLASSIC mode. */
	| { stack: TemplateKind; plain: Row; filled?: Row[] }
	/** Another menu. */
	| { menu: string }
	/** Something the calculator does; see Calculator.perform. */
	| { do: string; with?: string };
export interface Item { label: string; act: Action; /** A colour to show beside the name. */ swatch?: string }
export interface Tab { title: string; items: Item[] }

const put = (label: string, row: Row = [label]): Item => ({ label, act: { put: row } });
const puts = (...tokens: string[]) => tokens.map((t) => put(show(t).trim(), [t]));
const act = (label: string, name: string, arg?: string): Item => ({ label, act: { do: name, with: arg } });
const sub = (label: string, menu: string): Item => ({ label: `${label}…`, act: { menu } });
const stack = (label: string, kind: TemplateKind, plain: Row, filled?: Row[]): Item => ({ label, act: { stack: kind, plain, filled } });
const stats = (...names: string[]) => names.map((n) => put(n, [`stat§${n}`]));

const FRACTIONS = [stack("n/d", "frac", ["÷"]), stack("Un/d", "mixed", ["+"]), ...puts("▸F◂▸D", "▸n/d◂▸Un/d")];
const COLOR_ITEMS: Item[] = COLORS.map(([name, hex], i) => ({ label: name.toUpperCase(), act: { put: [...String(i + 10)] }, swatch: hex }));
const listItems = (env: Env): Item[] => Object.keys(env.s.lists).sort((a, b) => Number(!/^L\d$/.test(a)) - Number(!/^L\d$/.test(b)) || a.localeCompare(b)).map((n) => put(n, /^L\d$/.test(n) ? [n] : ["ʟ", ...n]));
const MATRICES = [..."ABCDEFGHIJ"].map((c) => `[${c}]`);
const sized = (env: Env, name: string) => { const m = env.s.mats[name]; return m ? `${name}  ${m.length}×${m[0]!.length}` : name; };
const programItems = (env: Env, act2: (name: string) => Action): Item[] => env.s.programs.map((p) => p.name).sort().map((name) => ({ label: name, act: act2(name) }));
const DIGITS = [..."1234567890"];

export const REGRESSION_ITEMS = ["1-Var Stats", "2-Var Stats", "Med-Med", "LinReg(ax+b)", "QuadReg", "CubicReg", "QuartReg", "LinReg(a+bx)", "LnReg", "ExpReg", "PwrReg", "Logistic", "SinReg"];
export const TEST_ITEMS = ["Z-Test(", "T-Test(", "2-SampZTest(", "2-SampTTest", "1-PropZTest(", "2-PropZTest(", "ZInterval", "TInterval", "2-SampZInt(", "2-SampTInt", "1-PropZInt(", "2-PropZInt(", "χ²-Test(", "χ²GOF-Test(", "2-SampFTest", "LinRegTTest", "LinRegTInt", "ANOVA("];
const testLabel = (t: string) => (t.endsWith("(") && t !== "ANOVA(" ? `${t.slice(0, -1)}…` : t === "ANOVA(" ? t : `${t}…`);

const MENUS: Record<string, (env: Env) => Tab[]> = {
	math: () => [
		{ title: "MATH", items: [...puts("▸Frac", "▸Dec", "³"), stack("³√(", "root", ["³√("], [["3"], []]), stack("ˣ√", "root", ["ˣ√"]), ...puts("fMin(", "fMax("), stack("nDeriv(", "nderiv", ["nDeriv("]), stack("fnInt(", "fnint", ["fnInt("]), stack("summation Σ(", "sum", ["Σ("]), stack("logBASE(", "logb", ["logBASE("]), put("piecewise("), act("Numeric Solver…", "solver")] },
		{ title: "NUM", items: [stack("abs(", "abs", ["abs("]), ...puts("round(", "iPart(", "fPart(", "int(", "min(", "max(", "lcm(", "gcd(", "remainder(", "▸n/d◂▸Un/d", "▸F◂▸D"), FRACTIONS[1]!, FRACTIONS[0]!] },
		{ title: "CMPLX", items: puts("conj(", "real(", "imag(", "angle(", "abs(", "▸Rect", "▸Polar") },
		{ title: "PROB", items: [...puts("rand", "nPr", "nCr", "!"), act("randInt(", "wizard", "randInt("), act("randNorm(", "wizard", "randNorm("), act("randBin(", "wizard", "randBin("), act("randIntNoRep(", "wizard", "randIntNoRep(")] },
		{ title: "FRAC", items: FRACTIONS },
	],
	test: () => [
		{ title: "TEST", items: puts("=", "≠", ">", "≥", "<", "≤") },
		{ title: "LOGIC", items: puts("and", "or", "xor", "not(") },
		{ title: "CONDITIONS", items: [["<", "<"], ["≤", "≤"], ["<", "≤"], ["≤", "<"]].map(([a, b]) => put(`□${a}X${b}□`, [a!, "X", "and", "X", b!])).concat(["<", "≤", ">", "≥", "=", "≠"].map((o) => put(`X${o}□`, ["X", o]))) },
	],
	angle: () => [{ title: "ANGLE", items: puts("°", "'", "ʳ", "▸DMS", "R▸Pr(", "R▸Pθ(", "P▸Rx(", "P▸Ry(") }],
	apps: () => [{ title: "APPLICATIONS", items: [sub("Finance", "finance")] }],
	finance: () => [
		{ title: "CALC", items: [act("TVM Solver…", "tvm"), ...puts("tvm_Pmt", "tvm_I%", "tvm_PV", "tvm_N", "tvm_FV", "npv(", "irr(", "bal(", "ΣPrn(", "ΣInt(", "▸Nom(", "▸Eff(", "dbd(", "Pmt_End", "Pmt_Bgn")] },
		{ title: "VARS", items: puts("fin§N", "I%", "PV", "PMT", "FV", "P/Y", "C/Y") },
	],
	distr: () => [
		{ title: "DISTR", items: ["normalpdf(", "normalcdf(", "invNorm(", "invT(", "tpdf(", "tcdf(", "χ²pdf(", "χ²cdf(", "Fpdf(", "Fcdf(", "binompdf(", "binomcdf(", "invBinom(", "poissonpdf(", "poissoncdf(", "geometpdf(", "geometcdf("].map((t) => act(t, "wizard", t)) },
		{ title: "DRAW", items: ["ShadeNorm(", "Shade_t(", "Shadeχ²(", "ShadeF("].map((t) => act(t, "wizard", t)) },
	],
	list: (env) => [
		{ title: "NAMES", items: listItems(env) },
		{ title: "OPS", items: [...puts("SortA(", "SortD(", "dim(", "Fill("), act("seq(", "wizard", "seq("), ...puts("cumSum(", "ΔList(", "Select(", "augment(", "List▸matr(", "Matr▸list(", "ʟ")] },
		{ title: "MATH", items: puts("min(", "max(", "mean(", "median(", "sum(", "prod(", "stdDev(", "variance(") },
	],
	stat: () => [
		{ title: "EDIT", items: [act("Edit…", "lists"), ...puts("SortA(", "SortD(", "ClrList", "SetUpEditor")] },
		{ title: "CALC", items: REGRESSION_ITEMS.map((t) => act(t, "wizard", t)) },
		{ title: "TESTS", items: TEST_ITEMS.map((t) => (t === "ANOVA(" ? put(t) : act(testLabel(t), "test", t))) },
	],
	matrix: (env) => [
		{ title: "NAMES", items: MATRICES.map((n) => put(sized(env, n), [n])) },
		{ title: "MATH", items: puts("det(", "ᵀ", "dim(", "Fill(", "identity(", "randM(", "augment(", "Matr▸list(", "List▸matr(", "cumSum(", "ref(", "rref(", "rowSwap(", "row+(", "*row(", "*row+(") },
		{ title: "EDIT", items: MATRICES.map((n) => act(sized(env, n), "matrix", n)) },
	],
	vars: () => [
		{ title: "VARS", items: [sub("Window", "vars-window"), sub("Zoom", "vars-zoom"), sub("GDB", "vars-gdb"), sub("Picture", "vars-pic"), sub("Statistics", "vars-stat"), sub("Table", "vars-table"), sub("String", "vars-string")] },
		{ title: "Y-VARS", items: [sub("Function", "vars-function"), sub("Parametric", "vars-parametric"), sub("Polar", "vars-polar"), sub("Sequence", "vars-sequence"), sub("On/Off", "vars-onoff")] },
		{ title: "COLOR", items: COLOR_ITEMS },
	],
	"vars-window": () => [
		{ title: "X/Y", items: puts("Xmin", "Xmax", "Xscl", "Ymin", "Ymax", "Yscl", "Xres", "ΔX", "ΔY", "XFact", "YFact", "TraceStep") },
		{ title: "T/θ", items: puts("Tmin", "Tmax", "Tstep", "θmin", "θmax", "θstep") },
		{ title: "U/V/W", items: puts("nMin", "nMax", "PlotStart", "PlotStep") },
	],
	"vars-zoom": () => [{ title: "ZOOM", items: puts("XFact", "YFact", "ZoomSto", "ZoomRcl", "ZPrevious") }],
	"vars-gdb": () => [{ title: "GDB", items: DIGITS.flatMap((d) => [put(`StoreGDB ${d}`, ["StoreGDB", d]), put(`RecallGDB ${d}`, ["RecallGDB", d])]) }],
	"vars-pic": () => [{ title: "PICTURE", items: DIGITS.flatMap((d) => [put(`StorePic ${d}`, ["StorePic", d]), put(`RecallPic ${d}`, ["RecallPic", d])]) }],
	"vars-table": () => [{ title: "TABLE", items: puts("TblStart", "ΔTbl") }],
	"vars-string": () => [{ title: "STRING", items: DIGITS.map((d) => put(`Str${d}`)) }],
	"vars-stat": () => [
		{ title: "XY", items: stats("n", "x̄", "Sx", "σx", "ȳ", "Sy", "σy", "minX", "maxX", "minY", "maxY") },
		{ title: "Σ", items: stats("Σx", "Σx²", "Σy", "Σy²", "Σxy") },
		{ title: "EQ", items: stats("RegEQ", "a", "b", "c", "d", "e", "r", "r²", "R²") },
		{ title: "TEST", items: stats("p", "z", "t", "χ²", "F", "df", "p̂", "p̂₁", "p̂₂", "s", "x̄₁", "Sx₁", "n₁", "x̄₂", "Sx₂", "n₂", "Sxp", "lower", "upper") },
		{ title: "PTS", items: stats("Q₁", "Med", "Q₃") },
	],
	"vars-function": () => [{ title: "FUNCTION", items: puts(...FUNCTION_NAMES) }],
	"vars-parametric": () => [{ title: "PARAMETRIC", items: puts(...PARAMETRIC_NAMES) }],
	"vars-polar": () => [{ title: "POLAR", items: puts(...POLAR_NAMES) }],
	"vars-sequence": () => [{ title: "SEQUENCE", items: puts("u", "v", "w") }],
	"vars-onoff": () => [{ title: "ON/OFF", items: puts("FnOn", "FnOff") }],
	prgm: (env) => [
		{ title: "EXEC", items: programItems(env, (name) => ({ put: ["prgm", ...name] })) },
		{ title: "EDIT", items: programItems(env, (name) => ({ do: "program", with: name })) },
		{ title: "NEW", items: [act("Create New", "new-program")] },
	],
	"prgm-edit": (env) => [
		{ title: "CTL", items: puts("If", "Then", "Else", "For(", "While", "Repeat", "End", "Pause", "Lbl", "Goto", "Wait", "IS>(", "DS<(", "Menu(", "prgm", "Return", "Stop", "DelVar", "GraphStyle(", "GraphColor(") },
		{ title: "I/O", items: puts("Input", "Prompt", "Disp", "DispGraph", "DispTable", "Output(", "getKey", "ClrHome", "ClrTable", "expr(", "eval(", "toString(", "String▸Equ(", "Equ▸String(") },
		{ title: "COLOR", items: COLOR_ITEMS },
		{ title: "EXEC", items: programItems(env, (name) => ({ put: ["prgm", ...name] })) },
	],
	draw: () => [
		{ title: "DRAW", items: [act("ClrDraw", "clear-drawing"), ...["Line(", "Horizontal", "Vertical", "Tangent("].map((t) => act(t, "draw", t)), ...puts("DrawF", "Shade(", "DrawInv"), ...["Circle(", "Text(", "Pen"].map((t) => act(t, "draw", t))] },
		{ title: "POINTS", items: [...["Pt-On(", "Pt-Off(", "Pt-Change("].map((t) => act(t, "draw", t)), ...puts("Pxl-On(", "Pxl-Off(", "Pxl-Change(", "pxl-Test(")] },
		{ title: "STO", items: puts("StorePic", "RecallPic", "StoreGDB", "RecallGDB") },
		{ title: "BACKGROUND", items: puts("BackgroundOn", "BackgroundOff") },
	],
	zoom: () => [
		{ title: "ZOOM", items: [act("ZBox", "zbox"), act("Zoom In", "zoom-at", "Zoom In"), act("Zoom Out", "zoom-at", "Zoom Out"), ...["ZDecimal", "ZSquare", "ZStandard", "ZTrig"].map((t) => act(t, "zoom", t)), act("ZInteger", "zoom-at", "ZInteger"), ...["ZoomStat", "ZoomFit", "ZQuadrant1", "ZFrac1/2", "ZFrac1/3", "ZFrac1/4", "ZFrac1/5", "ZFrac1/8", "ZFrac1/10"].map((t) => act(t, "zoom", t))] },
		{ title: "MEMORY", items: [...["ZPrevious", "ZoomSto", "ZoomRcl"].map((t) => act(t, "zoom", t)), act("SetFactors…", "factors")] },
	],
	calc: () => [{ title: "CALCULATE", items: ["value", "zero", "minimum", "maximum", "intersect", "dy/dx", "∫f(x)dx"].map((t) => act(t, "calc", t)) }],
	plots: (env) => [{ title: "STAT PLOTS", items: [...env.s.plots.map((p, i) => act(`Plot${i + 1}…${p.on ? "On" : "Off"}`, "plot", String(i))), ...puts("PlotsOff", "PlotsOn")] }],
	mem: () => [{ title: "MEMORY", items: [act("About", "about"), sub("Mem Management/Delete", "delete"), act("Clear Entries", "clear-entries"), ...puts("ClrAllLists", "Archive", "UnArchive"), sub("Reset", "reset")] }],
	reset: () => [{ title: "RESET ALL MEMORY?", items: [act("No", "quit"), act("Reset", "reset")] }],
	delete: (env) => [{ title: "DELETE", items: [
		...Object.keys(env.s.vars).filter((n) => /^[A-Zθ]$/.test(n)).sort().map((n) => act(n, "delete", `var ${n}`)), ...Object.keys(env.s.lists).filter((n) => env.s.lists[n]!.length || !/^L\d$/.test(n)).map((n) => act(/^L\d$/.test(n) ? n : `ʟ${n}`, "delete", `list ${n}`)),
		...Object.keys(env.s.mats).map((n) => act(n, "delete", `mat ${n}`)), ...Object.keys(env.s.strs).map((n) => act(n, "delete", `str ${n}`)), ...env.s.programs.map((p) => act(`prgm${p.name}`, "delete", `prgm ${p.name}`)), ...Object.keys(env.s.pictures).map((n) => act(`Pic${n}`, "delete", `pic ${n}`)),
	] }],
	f1: () => [{ title: "FRAC", items: FRACTIONS }],
	f2: () => [{ title: "FUNC", items: [stack("abs(", "abs", ["abs("]), stack("Σ(", "sum", ["Σ("]), stack("nDeriv(", "nderiv", ["nDeriv("]), stack("fnInt(", "fnint", ["fnInt("]), stack("logBASE(", "logb", ["logBASE("]), stack("ˣ√", "root", ["ˣ√"]), ...puts("nPr", "nCr", "!")] }],
	f3: (env) => [{ title: "MTRX", items: MATRICES.map((n) => put(sized(env, n), [n])) }],
	f4: () => [{ title: "YVAR", items: puts(...FUNCTION_NAMES) }],
	catalog: () => [{ title: "CATALOG", items: CATALOG }],
};
export const MENU_IDS = Object.keys(MENUS);
export const menuTabs = (env: Env, id: string): Tab[] => MENUS[id]!(env);

/** Letters first by name, then everything that starts with a symbol. */
const sortKey = (label: string) => (/^[a-zA-Zθχσ]/.test(label) ? `0${label.toLowerCase()}` : `1${label}`);
const CATALOG: Item[] = [...new Set([
	...FUNCTION_TOKENS, ...COMMAND_TOKENS, ...PLOT_TYPE_TOKENS, "and", "or", "xor", "nPr", "nCr", "!", "°", "ʳ", "ᵀ", "³", "²", "⁻¹", "ˣ√", "=", "≠", ">", "≥", "<", "≤", "+", "−", "×", "÷", "^", "Ans", "π", "ʟ",
	"▸Frac", "▸Dec", "▸DMS", "▸Rect", "▸Polar", "▸F◂▸D", "▸n/d◂▸Un/d",
])].filter((t) => t !== "randSeed").map((t) => put(show(t).trim(), [t])).sort((a, b) => sortKey(a.label).localeCompare(sortKey(b.label)));

/** 1–9, 0, then A–Z: the key that picks each item. */
export const itemKey = (i: number): string => (i < 9 ? String(i + 1) : i === 9 ? "0" : i < 36 ? String.fromCharCode(55 + i) : " ");
