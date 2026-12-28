/**
 * What is on an entry line, and how it is read.
 *
 * A line is a row of tokens, as on the real calculator: one key press gives
 * one token ("sin(", "7", "→"), and a stacked template (fraction, exponent,
 * root) is one node with rows of its own. The reader turns a row into a tree
 * following the TI-84's order of operations.
 */

import { fail } from "./num.ts";

export type TemplateKind = "frac" | "mixed" | "pow" | "sqrt" | "root" | "abs" | "sum" | "nderiv" | "fnint" | "logb" | "exp" | "ten";
export interface Template { t: TemplateKind; s: Row[] }
/** Only ever in answers: a matrix drawn as a grid. */
export interface Grid { t: "grid"; rows: Row[][] }
export type Node = string | Template | Grid;
export type Row = Node[];

/** Slots each template starts with. */
export const SLOTS: Record<TemplateKind, number> = { frac: 2, mixed: 3, pow: 1, sqrt: 1, root: 2, abs: 1, sum: 4, nderiv: 3, fnint: 4, logb: 2, exp: 1, ten: 1 };

export const cloneRow = (row: Row): Row => row.map((node) => (typeof node === "string" ? node : node.t === "grid" ? node : { t: node.t, s: node.s.map(cloneRow) }));
/** Plain characters to tokens: digits, signs and letters only. */
export const chars = (text: string): Row => [...text];

const SPACED = new Set(["and", "or", "xor", "nPr", "nCr"]);
/** Commands that take values without brackets show a space after their name. */
const WORDS = new Set([
	"1-Var Stats", "2-Var Stats", "Med-Med", "LinReg(ax+b)", "LinReg(a+bx)", "QuadReg", "CubicReg", "QuartReg", "LnReg", "ExpReg", "PwrReg", "Logistic", "SinReg",
	"ZInterval", "TInterval", "2-SampTTest", "2-SampTInt", "2-SampFTest", "LinRegTTest", "LinRegTInt", "ClrList", "SetUpEditor", "Fix", "FnOn", "FnOff", "PlotsOn", "PlotsOff",
	"Horizontal", "Vertical", "DrawF", "DrawInv", "StorePic", "RecallPic", "StoreGDB", "RecallGDB", "If", "While", "Repeat", "Lbl", "Goto", "Pause", "Input", "Prompt", "Disp", "DelVar", "Archive", "UnArchive", "Wait",
	"BackgroundOn", "BorderColor",
]);
export function show(token: string): string {
	const at = token.indexOf("§");
	if (at >= 0) return token.slice(at + 1);
	// The keys say × and ÷; the screen shows them the way a TI-84 does.
	if (token === "×") return "*";
	if (token === "÷") return "/";
	if (SPACED.has(token)) return ` ${token} `;
	return WORDS.has(token) ? `${token} ` : token;
}
/** The row as plain text, for titles, programs' text output and tests. */
export function rowText(row: Row): string {
	return row.map((node) => {
		if (typeof node === "string") return show(node);
		if (node.t === "grid") return `[${node.rows.map((r) => `[${r.map(rowText).join(" ")}]`).join("")}]`;
		const s = node.s.map(rowText);
		switch (node.t) {
			case "frac": return `${s[0]}/${s[1]}`;
			case "mixed": return `${s[0]}_${s[1]}/${s[2]}`;
			case "pow": return `^(${s[0]})`;
			case "sqrt": return `√(${s[0]})`;
			case "root": return `${s[0]}ˣ√(${s[1]})`;
			case "abs": return `abs(${s[0]})`;
			case "sum": return `Σ(${s[3]},${s[0]},${s[1]},${s[2]})`;
			case "nderiv": return `nDeriv(${s[1]},${s[0]},${s[2]})`;
			case "fnint": return `fnInt(${s[2]},${s[3]},${s[0]},${s[1]})`;
			case "logb": return `logBASE(${s[1]},${s[0]})`;
			case "exp": return `e^(${s[0]})`;
			case "ten": return `10^(${s[0]})`;
		}
	}).join("");
}
export function rowHas(row: Row, test: (node: Node) => boolean): boolean {
	return row.some((node) => test(node) || (typeof node !== "string" && node.t !== "grid" && node.s.some((slot) => rowHas(slot, test))));
}

// ─── the tree ───────────────────────────────────────────────────────────────

export type Ast =
	| { t: "num"; v: number }
	| { t: "const"; n: "π" | "e" | "i" }
	| { t: "var"; n: string }
	| { t: "list"; n: string }
	| { t: "mat"; n: string }
	| { t: "str"; n: string }
	| { t: "eq"; n: string }
	| { t: "sys"; n: string }
	| { t: "ans" }
	| { t: "text"; row: Row }
	| { t: "items"; items: Ast[] }
	| { t: "rows"; rows: Ast[][] }
	| { t: "idx"; of: Ast; args: Ast[] }
	| { t: "call"; f: string; args: Ast[] }
	| { t: "bin"; op: string; a: Ast; b: Ast }
	| { t: "neg"; a: Ast }
	| { t: "post"; op: string; a: Ast }
	| { t: "dms"; d: Ast; m: Ast; s: Ast };

export type Conversion = "▸Frac" | "▸Dec" | "▸DMS" | "▸Rect" | "▸Polar" | "▸F◂▸D" | "▸n/d◂▸Un/d";
const CONVERSIONS = new Set<string>(["▸Frac", "▸Dec", "▸DMS", "▸Rect", "▸Polar", "▸F◂▸D", "▸n/d◂▸Un/d"]);

export type Statement =
	| { t: "expr"; e: Ast; to: Ast | null; as: Conversion | null }
	| { t: "cmd"; name: string; args: Ast[]; /** The tokens after the name, for Lbl, Goto, prgm and Menu(. */ rest: Row };

export const LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZθ"];
const LETTER = new Set(LETTERS);
export const SYSTEM_VARS = [
	"Xmin", "Xmax", "Xscl", "Ymin", "Ymax", "Yscl", "Xres", "ΔX", "ΔY", "XFact", "YFact", "TraceStep", "Tmin", "Tmax", "Tstep", "θmin", "θmax", "θstep", "nMin", "nMax", "PlotStart", "PlotStep", "TblStart", "ΔTbl",
	"fin§N", "I%", "PV", "PMT", "FV", "P/Y", "C/Y",
	...["n", "x̄", "Sx", "σx", "ȳ", "Sy", "σy", "minX", "maxX", "minY", "maxY", "Σx", "Σx²", "Σy", "Σy²", "Σxy", "a", "b", "c", "d", "e", "r", "r²", "R²", "x₁", "y₁", "x₂", "y₂", "x₃", "y₃", "Q₁", "Med", "Q₃",
		"p", "z", "t", "χ²", "F", "df", "p̂", "p̂₁", "p̂₂", "s", "x̄₁", "x̄₂", "Sx₁", "Sx₂", "Sxp", "n₁", "n₂", "lower", "upper"].map((n) => `stat§${n}`),
];
const SYSTEM = new Set(SYSTEM_VARS);
export const isEquation = (token: string) => /^(Y\d|[XY]\dT|r\d|[uvw]|stat§RegEQ)$/.test(token);
export const isListName = (token: string) => /^L[1-6]$/.test(token);
export const isMatrixName = (token: string) => /^\[[A-J]\]$/.test(token);
export const isStringName = (token: string) => /^Str\d$/.test(token);
const OPERATORS = new Set(["+", "−", "×", "÷", "^", "ˣ√", "nPr", "nCr", "=", "≠", ">", "≥", "<", "≤", "and", "or", "xor"]);
const POSTFIX = new Set(["²", "³", "⁻¹", "!", "°", "ʳ", "ᵀ"]);
const isDigit = (node: Node | undefined): boolean => typeof node === "string" && /^[\d.]$/.test(node);

/** Whether a value can begin here, which makes "2X" or "3(4" a product. */
function startsValue(node: Node | undefined): boolean {
	if (node === undefined) return false;
	if (typeof node !== "string") return node.t !== "pow";
	return !(OPERATORS.has(node) || POSTFIX.has(node) || CONVERSIONS.has(node) || node === "⁻" || node === "→" || node === ")" || node === "]" || node === "}" || node === "," || node === ":" || node === "'");
}

class Reader {
	i = 0;
	constructor(readonly row: Row) {}
	/** A method, not a getter: the row moves on between two looks. */
	peek(): Node | undefined { return this.row[this.i]; }
	eat(token: string): boolean {
		if (this.row[this.i] !== token) return false;
		this.i++;
		return true;
	}
	get done() { return this.i >= this.row.length; }
	/** A closing bracket may be left off at the end of a line or before →. */
	close(token: string): void {
		if (!this.eat(token) && !this.done && this.peek() !== "→" && !CONVERSIONS.has(this.peek() as string)) fail("SYNTAX");
	}

	binary(ops: string[], next: () => Ast): Ast {
		let a = next();
		for (;;) {
			const op = this.peek();
			if (typeof op !== "string" || !ops.includes(op)) return a;
			this.i++;
			a = { t: "bin", op, a, b: next() };
		}
	}
	expr = (): Ast => this.binary(["or", "xor"], this.and);
	private and = (): Ast => this.binary(["and"], this.relation);
	private relation = (): Ast => this.binary(["=", "≠", ">", "≥", "<", "≤"], this.sum);
	private sum = (): Ast => this.binary(["+", "−"], this.product);
	private product = (): Ast => {
		let a = this.choose();
		for (;;) {
			if (this.eat("×")) a = { t: "bin", op: "×", a, b: this.choose() };
			else if (this.eat("÷")) a = { t: "bin", op: "÷", a, b: this.choose() };
			else if (startsValue(this.peek())) a = { t: "bin", op: "×", a, b: this.choose() };
			else return a;
		}
	};
	private choose = (): Ast => this.binary(["nPr", "nCr"], this.negated);
	private negated = (): Ast => (this.eat("⁻") ? { t: "neg", a: this.negated() } : this.power());
	private power = (): Ast => {
		let a = this.postfix();
		for (;;) {
			const op = this.peek();
			if (op !== "^" && op !== "ˣ√") return a;
			this.i++;
			a = { t: "bin", op, a, b: this.exponent() };
		}
	};
	private exponent = (): Ast => (this.eat("⁻") ? { t: "neg", a: this.exponent() } : this.postfix());
	private postfix = (): Ast => {
		let a = this.primary();
		for (;;) {
			const node = this.peek();
			if (typeof node === "object" && node.t === "pow") {
				this.i++;
				a = { t: "bin", op: "^", a, b: readExpr(node.s[0]!) };
			} else if (node === "°" && isDigit(this.row[this.i + 1])) {
				// 5°30'15"
				this.i++;
				const m = this.number();
				if (!this.eat("'")) return fail("SYNTAX");
				let s: Ast = { t: "num", v: 0 };
				if (isDigit(this.peek())) { s = this.number(); if (!this.eat("\"")) return fail("SYNTAX"); }
				a = { t: "dms", d: a, m, s };
			} else if (typeof node === "string" && POSTFIX.has(node)) {
				this.i++;
				a = { t: "post", op: node, a };
			} else return a;
		}
	};
	private number(): Ast {
		let text = "";
		while (isDigit(this.peek())) text += this.row[this.i++] as string;
		if (this.peek() === "ᴇ") {
			this.i++;
			text = `${text || "1"}e${this.eat("⁻") ? "-" : ""}`;
			if (!isDigit(this.peek()) || this.peek() === ".") return fail("SYNTAX");
			while (isDigit(this.peek()) && this.peek() !== ".") text += this.row[this.i++] as string;
		}
		const v = Number(text);
		return Number.isNaN(v) || text === "" ? fail("SYNTAX") : Math.abs(v) >= 1e100 ? fail("OVERFLOW") : { t: "num", v };
	}
	args(close = ")"): Ast[] {
		const out: Ast[] = [];
		if (this.eat(close)) return out;
		do out.push(this.expr()); while (this.eat(","));
		this.close(close);
		return out;
	}
	private indexed(of: Ast): Ast {
		return this.eat("(") ? { t: "idx", of, args: this.args() } : of;
	}
	private primary = (): Ast => {
		const node = this.peek();
		if (node === undefined) return fail("SYNTAX");
		if (typeof node !== "string") { this.i++; return template(node); }
		if (isDigit(node) || node === "ᴇ") return this.number();
		this.i++;
		if (LETTER.has(node) || node === "n") return { t: "var", n: node };
		if (node === "π" || node === "e" || node === "i") return { t: "const", n: node };
		if (node === "Ans") return this.indexed({ t: "ans" });
		if (isListName(node)) return this.indexed({ t: "list", n: node });
		if (node === "ʟ") return this.indexed({ t: "list", n: this.listName() });
		if (isMatrixName(node)) return this.indexed({ t: "mat", n: node });
		if (isStringName(node)) return { t: "str", n: node };
		if (isEquation(node)) return this.indexed({ t: "eq", n: node });
		if (SYSTEM.has(node)) return { t: "sys", n: node };
		if (node === "rand") return this.eat("(") ? { t: "call", f: "rand", args: this.args() } : { t: "call", f: "rand", args: [] };
		if (node.startsWith("tvm_")) return { t: "call", f: node, args: this.eat("(") ? this.args() : [] };
		if (node === "getKey" || node === "getDate" || node === "getTime" || node === "startTmr") return { t: "call", f: node, args: [] };
		if (node === "(") { const e = this.expr(); this.close(")"); return e; }
		if (node === "{") {
			const items = this.args("}");
			return items.length ? this.indexed({ t: "items", items }) : fail("SYNTAX");
		}
		if (node === "[") {
			const rows: Ast[][] = [];
			while (this.eat("[")) { rows.push(this.args("]")); this.eat(","); }
			this.close("]");
			return rows.length ? { t: "rows", rows } : fail("SYNTAX");
		}
		if (node === "\"") {
			const row: Row = [];
			while (!this.done && this.peek() !== "\"" && this.peek() !== "→") row.push(this.row[this.i++]!);
			this.eat("\"");
			return { t: "text", row };
		}
		if (node.endsWith("(")) return { t: "call", f: node, args: this.args() };
		return fail("SYNTAX");
	};
	listName(): string {
		let name = "";
		while (name.length < 5) {
			const node = this.peek();
			if (typeof node !== "string" || !(LETTER.has(node) || (name && /^\d$/.test(node)))) break;
			name += node;
			this.i++;
		}
		return name || fail("SYNTAX");
	}
}

function template(node: Template | Grid): Ast {
	if (node.t === "grid") return { t: "rows", rows: node.rows.map((row) => row.map(readExpr)) };
	const s = node.s.map((slot) => (slot.length ? slot : fail("SYNTAX")));
	const at = (i: number) => readExpr(s[i]!);
	const call = (f: string, ...slots: number[]): Ast => ({ t: "call", f, args: slots.map(at) });
	switch (node.t) {
		case "frac": return { t: "bin", op: "÷", a: at(0), b: at(1) };
		case "mixed": return { t: "bin", op: "+", a: at(0), b: { t: "bin", op: "÷", a: at(1), b: at(2) } };
		case "pow": return fail("SYNTAX");
		case "sqrt": return call("√(", 0);
		case "root": return { t: "bin", op: "ˣ√", a: at(0), b: at(1) };
		case "abs": return call("abs(", 0);
		case "sum": return call("Σ(", 3, 0, 1, 2);
		case "nderiv": return call("nDeriv(", 1, 0, 2);
		case "fnint": return call("fnInt(", 2, 3, 0, 1);
		case "logb": return call("logBASE(", 1, 0);
		case "exp": return call("e^(", 0);
		case "ten": return call("10^(", 0);
	}
}

const cache = new WeakMap<Row, Ast>();
/** A whole row as one value. Remembered per row: rows are never edited in
 *  place once they are stored. */
export function readExpr(row: Row): Ast {
	const known = cache.get(row);
	if (known) return known;
	const reader = new Reader(row);
	const e = reader.expr();
	if (!reader.done) return fail("SYNTAX");
	cache.set(row, e);
	return e;
}

/** Split at ":" outside quotes. */
export function splitStatements(row: Row): Row[] {
	const out: Row[] = [[]];
	let quoted = false;
	for (const node of row) {
		if (node === "\"") quoted = !quoted;
		else if (node === "→") quoted = false;
		if (node === ":" && !quoted) out.push([]);
		else out.at(-1)!.push(node);
	}
	return out;
}

export function readStatement(row: Row, isCommand: (token: string) => boolean): Statement {
	const first = row[0];
	if (typeof first === "string" && isCommand(first)) {
		const rest = row.slice(1);
		// These take names, not values.
		if (first === "prgm" || first === "Lbl" || first === "Goto") return { t: "cmd", name: first, args: [], rest };
		const reader = new Reader(rest);
		const args: Ast[] = [];
		if (!reader.done && !(first.endsWith("(") && !first.startsWith("LinReg(") && reader.eat(")"))) {
			do args.push(reader.expr()); while (reader.eat(","));
			if (first.endsWith("(") && !first.startsWith("LinReg(")) reader.close(")");
		}
		if (!reader.done) return fail("SYNTAX");
		return { t: "cmd", name: first, args, rest };
	}
	const reader = new Reader(row);
	const e = reader.expr();
	let as: Conversion | null = null, to: Ast | null = null;
	if (CONVERSIONS.has(reader.peek() as string)) as = row[reader.i++] as Conversion;
	if (reader.eat("→")) {
		to = reader.peek() === "rand" ? (reader.i++, { t: "call", f: "rand", args: [] }) : reader.expr();
		// "→AB" would read as a product: a target is one name.
		if (to.t === "bin" || to.t === "num") return fail("SYNTAX");
	}
	if (!reader.done) return fail("SYNTAX");
	return { t: "expr", e, to, as };
}
