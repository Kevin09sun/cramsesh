/**
 * The calculator itself: keys go in, and what the screen shows comes out.
 * It knows nothing about the browser, so every key sequence can be tested.
 */

import { literal, placeOf, runEntry, type Ask, type Finished, type Host, type Place, type Running } from "./commands.ts";
import { blank, LineEditor, type Step } from "./editor.ts";
import { COLORS, Env, errorOf, GRAPH_H, GRAPH_W, isStr, NAMES_OF, PLOT_NAMES, SEQUENCE_NAMES, type Equation, type GraphType, type LineStyle, type Mode, type Plot, type Saved } from "./env.ts";
import { compute, graphValue, numberFrom, showValue } from "./eval.ts";
import { firstField, pickField, rowField, startRow, TESTS, WIZARDS, type Field, type Form } from "./forms.ts";
import { tvmSolve } from "./finance.ts";
import { activeNames, checkWindow, curves, functionRuns, plotShape, plotShapes, pointAt, pxToX, pxToY, setWindow, sweep, xToPx, yToPx, zoom, type Curve, type PlotShape } from "./graph.ts";
import { KEY_CODES, TYPED_FUNCTIONS } from "./keys.ts";
import { make } from "./matrix.ts";
import { itemKey, menuTabs, type Action, type Tab } from "./menus.ts";
import { CalcError, ERROR_HELP, fail, formatReal, r14, re, type ErrorCode, type Num } from "./num.ts";
import { findZero, integrate, lowest, slope, solveNear } from "./numeric.ts";
import { cloneRow, LETTERS, readExpr, rowHas, rowText, type Row, type TemplateKind } from "./parse.ts";

export type HomeItem =
	| { k: "entry"; row: Row; out: Row | null; paste: Row | null }
	| { k: "text"; row: Row; right: boolean }
	| { k: "report"; title: string; lines: string[] };
export type Screen =
	| { on: "home" }
	| { on: "form"; form: Form }
	| { on: "yedit"; at: number; part: "style" | "on" | "eq" }
	| { on: "graph" }
	| { on: "table"; row: number; col: number }
	| { on: "lists"; row: number; col: number }
	| { on: "matrix"; name: string; row: number; col: number }
	| { on: "program"; name: string; line: number };
export interface OpenMenu { id: string; tab: number; at: number }

export type CalcOp = "value" | "zero" | "minimum" | "maximum" | "intersect" | "dy/dx" | "∫f(x)dx";
export interface Tool {
	kind: "free" | "trace" | "calc" | "box" | "zoom" | "draw";
	/** Which curve or plot the cursor is on. */
	target: number;
	/** Where on it: the curve's variable, or which point of a plot. */
	t: number;
	/** The free cursor, in graph dots. */
	px: number;
	py: number;
	/** calc: which one, and what has been picked so far. */
	op?: CalcOp;
	picked: number[];
	curves: string[];
	result?: { label: string; x: number; y: number };
	what?: string;
	penDown?: boolean;
}
const CALC_STEPS: Record<CalcOp, string[]> = {
	value: [], zero: ["Left Bound?", "Right Bound?", "Guess?"], minimum: ["Left Bound?", "Right Bound?", "Guess?"], maximum: ["Left Bound?", "Right Bound?", "Guess?"],
	intersect: ["First curve?", "Second curve?", "Guess?"], "dy/dx": [""], "∫f(x)dx": ["Lower Limit?", "Upper Limit?"],
};

export interface YRow { label: string; name: string; kind: "eq" | "start" | "nMin" }
type Later = (run: () => void, ms: number) => unknown;
interface Kept { v: 1; saved: Saved; items: HomeItem[]; entries: Row[]; line: Row; remember: Record<string, Row> }

const put = (...row: Row): Action => ({ put: row });
const go = (name: string): Action => ({ do: name });
const stack = (kind: TemplateKind, ...plain: Row): Action => ({ stack: kind, plain });
const menu = (id: string): Action => ({ menu: id });

const MAIN: Record<string, Action> = {
	...Object.fromEntries([..."0123456789.,()+−×÷"].map((c) => [c, put(c)])),
	neg: put("⁻"), inv: put("⁻¹"), sq: put("²"), "^": stack("pow", "^"), sin: put("sin("), cos: put("cos("), tan: put("tan("), log: put("log("), ln: put("ln("), sto: put("→"), x: go("variable"),
	"y=": go("y="), window: go("window"), zoom: menu("zoom"), trace: go("trace"), graph: go("graph"), mode: go("mode"), del: go("del"), stat: menu("stat"), math: menu("math"), apps: menu("apps"), prgm: menu("prgm"), vars: menu("vars"),
	clear: go("clear"), on: go("on"), enter: go("enter"), up: go("up"), down: go("down"), left: go("left"), right: go("right"),
};
const SECOND: Record<string, Action> = {
	"y=": menu("plots"), window: go("tblset"), zoom: go("format"), trace: menu("calc"), graph: go("table"), mode: go("quit"), del: go("ins"), x: go("link"), stat: menu("list"), math: menu("test"), apps: menu("angle"), prgm: menu("draw"), vars: menu("distr"),
	inv: menu("matrix"), sin: put("sin⁻¹("), cos: put("cos⁻¹("), tan: put("tan⁻¹("), "^": put("π"), sq: stack("sqrt", "√("), ",": put("ᴇ"), "(": put("{"), ")": put("}"), "÷": put("e"), log: stack("ten", "10^("), "7": put("u"), "8": put("v"), "9": put("w"), "×": put("["),
	ln: stack("exp", "e^("), "1": put("L1"), "2": put("L2"), "3": put("L3"), "4": put("L4"), "5": put("L5"), "6": put("L6"), "−": put("]"), sto: go("rcl"), "+": menu("mem"), on: go("off"), "0": menu("catalog"), ".": put("i"), neg: put("Ans"), enter: go("entry"),
	up: go("up"), down: go("down"), left: go("line-start"), right: go("line-end"),
};
const ALPHA: Record<string, Action> = {
	"y=": menu("f1"), window: menu("f2"), zoom: menu("f3"), trace: menu("f4"), x: stack("frac", "÷"), "0": put(" "), ".": put(":"), neg: put("?"), "+": put("\""), enter: go("solve"), up: go("page-up"), down: go("page-down"),
	...Object.fromEntries(["math", "apps", "prgm", "inv", "sin", "cos", "tan", "^", "sq", ",", "(", ")", "÷", "log", "7", "8", "9", "×", "ln", "4", "5", "6", "−", "sto", "1", "2", "3"].map((id, i) => [id, put(LETTERS[i]!)])),
};
/** Keys that finish what was there with the last answer: "+3" is "Ans+3". */
const NEEDS_LEFT = new Set(["+", "−", "×", "÷", "^", "²", "³", "⁻¹", "!", "→", "nPr", "nCr", "°", "ʳ", "ᵀ", "▸Frac", "▸Dec", "▸DMS", "▸Rect", "▸Polar", "▸F◂▸D", "▸n/d◂▸Un/d", "=", "≠", ">", "≥", "<", "≤", "and", "or", "xor"]);
const MAX_ITEMS = 60;
export const LINE_STYLES: LineStyle[] = ["thick", "thin", "dotThick", "dotThin", "above", "below", "path", "animate"];

export class Calculator {
	env = new Env();
	screen: Screen = { on: "home" };
	menu: OpenMenu | null = null;
	/** Which key set the next press uses. */
	shift: "second" | "alpha" | null = null;
	locked = false;
	error: { code: ErrorCode; help: string; at: number; goto: (() => void) | null } | null = null;
	line = new LineEditor();
	items: HomeItem[] = [];
	/** While looking back through the history: which item, entry or answer. */
	back: { item: number; part: "row" | "out" } | null = null;
	entries: Row[] = [];
	private recall = 0;
	/** The line being typed on screens other than the home screen. */
	ed: LineEditor | null = null;
	/** One question asked in place, such as a program's name. */
	prompt: { label: string; ed: LineEditor; done: (row: Row) => void } | null = null;
	tool: Tool = { kind: "free", target: 0, t: 0, px: 132, py: 82, picked: [], curves: [] };
	cursorShown = false;
	/** Text a program placed with Output(. */
	placed: { line: number; column: number; row: Row }[] = [];
	private running: Running<Finished> | null = null;
	asking: Ask | null = null;
	private remember: Record<string, Row> = {};
	private typed = "";
	asleep = false;
	version = 0;
	private listeners = new Set<() => void>();
	private scene: { stamp: string; curves: Curve[]; plots: PlotShape[] } | null = null;

	constructor(private readonly later: Later = (run, ms) => setTimeout(run, ms)) {}

	// ─── for the screen ─────────────────────────────────────────────────────

	subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
	private changed(): void { this.version++; for (const listener of this.listeners) listener(); }
	get busy() { return this.running !== null && this.asking === null; }
	get status(): string {
		const m = this.env.s.mode;
		return [m.notation.toUpperCase(), m.fix === null ? "FLOAT" : `FIX${m.fix}`, m.answers === "Auto" ? "AUTO" : m.answers.toUpperCase(), m.complex === "Real" ? "REAL" : m.complex, m.angle.toUpperCase(), m.mathPrint ? "MP" : "CL"].join(" ");
	}
	get tabs(): Tab[] {
		// A program's own Menu( is shown and picked from like any other.
		if (this.asking?.io === "menu") return [{ title: this.asking.title, items: this.asking.items.map((label) => ({ label, act: { do: "" } })) }];
		return this.menu ? menuTabs(this.env, this.menu.id) : [];
	}
	/** The line keys go into right now, if there is one. */
	get editor(): LineEditor | null {
		if (this.prompt) return this.prompt.ed;
		switch (this.screen.on) {
			case "home": return this.asking?.io === "input" || !this.running ? this.line : null;
			case "form": { const f = this.screen.form.fields[this.screen.form.at]; return f?.k === "row" ? f.ed : null; }
			case "yedit": return this.screen.part === "eq" ? this.ed : null;
			default: return this.ed;
		}
	}
	format(x: number, digits?: number): string {
		return digits ? formatReal(Number(x.toPrecision(digits)), { notation: "Normal", fix: null }) : formatReal(x, this.env.numberFormat);
	}
	picture(): { curves: Curve[]; plots: PlotShape[] } {
		const stamp = `${this.env.graphStamp}|${this.env.s.mode.graph}|${this.env.s.mode.angle}`;
		if (this.scene?.stamp !== stamp) {
			try { this.scene = { stamp, curves: curves(this.env), plots: plotShapes(this.env) }; }
			catch (error) { errorOf(error); this.scene = { stamp, curves: [], plots: [] }; }
		}
		return this.scene;
	}

	// ─── saving ─────────────────────────────────────────────────────────────

	save(): string {
		const kept: Kept = { v: 1, saved: this.env.s, items: this.items, entries: this.entries, line: this.line.row, remember: this.remember };
		return JSON.stringify(kept);
	}
	load(text: string): void {
		try {
			const kept = JSON.parse(text) as Kept;
			if (kept.v !== 1) return;
			const list = <T>(v: T[]): T[] => (Array.isArray(v) ? v : []);
			const items = list(kept.items).filter((item) => (item?.k === "report" ? Array.isArray(item.lines) : Array.isArray(item?.row))), line = new LineEditor(list(kept.line));
			this.env.load(kept.saved);
			Object.assign(this, { items, line, entries: list(kept.entries).filter(Array.isArray), remember: Object.fromEntries(Object.entries(kept.remember ?? {}).filter(([, row]) => Array.isArray(row))) });
			this.changed();
		} catch { /* unreadable: start fresh */ }
	}

	// ─── keys ───────────────────────────────────────────────────────────────

	press(id: string): void {
		this.typed = "";
		this.key(id);
		this.changed();
	}
	private key(id: string): void {
		if (this.asleep) { if (id === "on") this.asleep = false; return; }
		if (this.busy) {
			if (id === "on") this.stop("BREAK"); else this.env.lastKey = KEY_CODES[id] ?? 0;
			return;
		}
		if (id === "2nd") { this.shift = this.shift === "second" ? null : "second"; return; }
		if (id === "alpha") {
			if (this.shift === "second") { this.locked = true; this.shift = "alpha"; }
			else if (this.shift === "alpha") { this.locked = false; this.shift = null; }
			else this.shift = "alpha";
			return;
		}
		const shift = this.shift;
		this.shift = this.locked ? "alpha" : null;
		const table = shift === "second" ? SECOND : shift === "alpha" ? ALPHA : MAIN;
		const action = table[id] ?? MAIN[id];
		if (this.error && shift === null && (id === "1" || (id === "2" && this.error.goto))) return this.answerError(Number(id) - 1);
		// In a menu, digits and letters pick an item.
		if (this.menu && this.pickByKey(id, shift === "alpha", action)) return;
		if (action) this.act(action);
	}
	private pickByKey(id: string, alpha: boolean, action: Action | undefined): boolean {
		const { menu: open } = this;
		const items = this.tabs[open!.tab]!.items;
		if (open!.id === "catalog") {
			const letter = (alpha ? action : ALPHA[id]) as { put?: Row } | undefined;
			const want = letter?.put?.[0];
			if (typeof want !== "string" || !/^[A-Zθ]$/.test(want)) return false;
			const at = items.findIndex((item) => item.label.toUpperCase().startsWith(want));
			if (at >= 0) open!.at = at;
			return true;
		}
		const pressed = alpha ? ((action as { put?: Row })?.put?.[0] as string) : id;
		const at = items.findIndex((_, i) => itemKey(i) === pressed);
		if (at < 0) return false;
		this.choose(at);
		return true;
	}

	/** A key on a real keyboard. Returns whether the calculator used it. */
	type(char: string): boolean {
		const direct: Record<string, string> = {
			Enter: "enter", ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right", Delete: "del", F1: "y=", F2: "window", F3: "zoom", F4: "trace", F5: "graph", "+": "+", "*": "×", "/": "÷", "^": "^", ",": ",", ")": ")", ".": ".",
		};
		const id = direct[char] ?? (/^\d$/.test(char) ? char : null);
		if (id) {
			if (this.shift !== "second") { this.shift = null; this.locked = false; }
			this.press(id);
			return true;
		}
		if (this.busy || this.asleep) return false;
		if (char === "Backspace") { this.typed = ""; this.backspace(); this.changed(); return true; }
		if (char === "-") {
			// A minus sign where a value should start is the (−) key.
			const ed = this.editor, before = ed?.here[ed.i - 1];
			const start = !ed || ed.i === 0 || (typeof before === "string" && (/^[+−×÷^(,{[=≠<>≤≥→"⁻ᴇ]$/.test(before) || before.endsWith("(")));
			this.act(put(start ? "⁻" : "−"));
		} else if (char === "(") {
			const word = this.typed.toLowerCase(), name = Object.keys(TYPED_FUNCTIONS).sort((a, b) => b.length - a.length).find((n) => word.endsWith(n));
			if (word.endsWith("sqrt")) { this.erase(4); this.act(stack("sqrt", "√(")); }
			else if (name) { this.erase(name.length); this.act(put(TYPED_FUNCTIONS[name]!)); }
			else this.act(put("("));
			this.typed = "";
		} else if (/^[a-zA-Z]$/.test(char)) {
			if (this.menu) { this.pickByKey(ALPHA_KEY[char.toUpperCase()]!, true, put(char.toUpperCase())); this.changed(); return true; }
			this.act(put(char.toUpperCase()));
			this.typed += char;
			if (this.typed.endsWith("pi")) { this.erase(2); this.act(put("π")); this.typed = ""; }
			else if (this.typed.toLowerCase().endsWith("ans")) { this.erase(3); this.act(put("Ans")); this.typed = ""; }
			this.changed();
			return true;
		} else if ("=<>!\"[]{}:?°' ".includes(char)) this.act(put(char));
		else return false;
		if (char !== "(") this.typed = "";
		this.changed();
		return true;
	}
	private erase(n: number): void { for (let i = 0; i < n; i++) this.editor?.backspace(); }
	/** Escape: one step back. False on a clear home screen, so the window can
	 *  close instead. */
	escape(): boolean {
		if (this.busy) this.stop("BREAK");
		else if (this.error || this.menu || this.prompt || this.running || this.screen.on !== "home" || this.back) this.quit();
		else if (!this.line.empty) this.line.clear();
		else return false;
		this.changed();
		return true;
	}
	private backspace(): void {
		if (this.menu || this.error) return;
		if (this.screen.on === "program" && this.ed && this.ed.i === 0 && this.ed.path.length === 0) return this.joinLines();
		if (this.startCell()) return;
		this.editor?.backspace();
		this.edited();
	}

	act(action: Action): void {
		if ("menu" in action) { this.leaveError(); this.openMenu(action.menu === "prgm" && this.screen.on === "program" ? "prgm-edit" : action.menu); return; }
		if ("do" in action) { this.perform(action.do, action.with); return; }
		this.leaveError();
		if ("put" in action) return this.insert(action.put);
		const flat = !this.env.s.mode.mathPrint;
		if (flat) return this.insert(action.plain);
		const node = blank(action.stack);
		if (action.filled) node.s = cloneRow([{ t: node.t, s: action.filled }]).map((n) => (n as typeof node).s)[0]!;
		this.insert([node]);
	}
	private leaveError(): void { this.error = null; }

	private insert(row: Row): void {
		const fromMenu = this.menu !== null;
		this.menu = null;
		if (this.back) this.back = null;
		if (this.asking?.io === "pause" || this.asking?.io === "menu") return;
		if (this.screen.on === "graph" && !this.startGraphEntry(row, fromMenu)) { if (!fromMenu) return; this.quit(); }
		else if (this.screen.on === "table" && !(this.env.s.tableAsk.x && this.screen.col === 0)) { if (!fromMenu) return; this.quit(); }
		if (!this.prompt && (this.screen.on === "lists" || this.screen.on === "matrix" || this.screen.on === "table") && !this.ed) this.ed = new LineEditor();
		if (this.screen.on === "form") {
			const f = this.screen.form.fields[this.screen.form.at];
			if (f?.k !== "row") { if (fromMenu) this.quit(); else return; }
			// The first key replaces what a setting held.
			else if (!f.dirty && f.ed.i === f.ed.row.length && f.ed.path.length === 0 && !NEEDS_LEFT.has(row[0] as string)) f.ed.clear();
		}
		if (this.screen.on === "yedit" && this.screen.part !== "eq") this.screen.part = "eq";
		const ed = this.editor;
		if (!ed) return;
		if (ed === this.line && this.asking === null && !this.prompt && ed.empty) {
			const first = row[0];
			if ((typeof first === "string" && NEEDS_LEFT.has(first)) || (typeof first === "object" && first.t === "pow")) ed.put(["Ans"]);
		}
		// ")" with nothing open steps out of a root or an exponent.
		if (row.length === 1 && row[0] === ")" && ed.path.length > 0 && ed.i === ed.here.length) {
			const open = ed.here.reduce<number>((n, node) => n + (typeof node !== "string" ? 0 : node.endsWith("(") ? 1 : node === ")" ? -1 : 0), 0);
			if (open <= 0) { ed.right(); return; }
		}
		ed.put(row);
		this.edited();
	}
	/** After any change to a line: settings that follow along live. */
	private edited(): void {
		if (this.screen.on === "form") { const f = this.screen.form.fields[this.screen.form.at]; if (f?.k === "row") f.dirty = true; }
		if (this.screen.on === "yedit" && this.ed && !this.prompt) this.saveY();
		if (this.screen.on === "program" && this.ed && !this.prompt) this.saveLine();
	}

	// ─── menus ──────────────────────────────────────────────────────────────

	openMenu(id: string): void {
		if (this.running && this.asking?.io !== "input") return;
		this.commitCell();
		this.menu = { id, tab: 0, at: 0 };
	}
	/** Pick an item: a tap, its number, or ENTER. */
	choose(i: number): void {
		if (this.asking?.io === "menu") { this.menu = null; this.reply(i); return; }
		const item = this.tabs[this.menu?.tab ?? 0]?.items[i];
		if (!item) return;
		if ("put" in item.act || "stack" in item.act) { this.act(item.act); this.menu = null; return; }
		this.menu = null;
		this.act(item.act);
	}
	tapItem(i: number): void { this.choose(i); this.changed(); }
	tapTab(i: number): void { if (this.menu) { this.menu.tab = i; this.menu.at = 0; this.changed(); } }
	private menuMove(name: string): boolean {
		if (this.asking?.io === "menu") {
			const n = this.asking.items.length, m = (this.menu ??= { id: "asked", tab: 0, at: 0 });
			if (name === "up" || name === "down") m.at = (m.at + (name === "up" ? n - 1 : 1)) % n;
			else if (name === "enter") this.choose(m.at);
			return true;
		}
		const { menu: m } = this;
		if (!m) return false;
		const tabs = this.tabs, n = tabs[m.tab]!.items.length;
		switch (name) {
			case "up": if (n) m.at = (m.at + n - 1) % n; return true;
			case "down": if (n) m.at = (m.at + 1) % n; return true;
			case "page-up": m.at = Math.max(0, m.at - 8); return true;
			case "page-down": m.at = Math.max(0, Math.min(n - 1, m.at + 8)); return true;
			case "left": m.tab = (m.tab + tabs.length - 1) % tabs.length; m.at = 0; return true;
			case "right": m.tab = (m.tab + 1) % tabs.length; m.at = 0; return true;
			case "enter": this.choose(m.at); return true;
			case "clear": this.menu = null; return true;
			default: return false;
		}
	}

	// ─── everything a key or menu item can do ───────────────────────────────

	private perform(name: string, arg = ""): void {
		// With ALPHA on, ENTER only means SOLVE where there is something to solve.
		if (name === "solve" && (this.prompt || this.menu || this.screen.on !== "form" || !this.screen.form.solve)) name = "enter";
		if (name.startsWith("page-") && !this.menu && !["table", "lists", "program"].includes(this.screen.on)) name = name.slice(5);
		if (this.error) {
			if (name === "up" || name === "down") { this.error.at = this.error.goto ? 1 - this.error.at : 0; return; }
			if (name === "enter") return this.answerError(this.error.at);
			if (name !== "quit") { this.error = null; if (name === "clear") return; }
		}
		if (this.menuMove(name)) return;
		if (this.asking) {
			if (this.asking.io === "pause" && name === "enter") return this.reply(undefined);
			if (this.asking.io === "input" && name === "enter") { const row = cloneRow(this.line.row); if (row.length === 0 && !this.asking.text) return; this.items.push({ k: "text", row: [...this.asking.prompt, ...row], right: false }); this.line.clear(); return this.reply(row); }
			if (name === "on") return this.stop("BREAK");
			if (!["quit", "left", "right", "del", "ins", "clear", "variable", "line-start", "line-end"].includes(name)) return;
		}
		if (this.prompt && this.promptKey(name)) return;
		switch (name) {
			case "quit": return this.quit();
			case "off": this.quit(); this.asleep = true; return;
			case "on": case "link": return;
			case "ins": return this.insertKey();
			case "variable": return this.insert([this.screen.on === "program" ? "X" : { Function: "X", Parametric: "T", Polar: "θ", Seq: "n" }[this.env.s.mode.graph]]);
			case "y=": this.commitCell(); return this.openY();
			case "window": return this.openWindow();
			case "graph": return this.openGraph();
			case "trace": return this.openGraph("trace");
			case "table": return this.openTable();
			case "mode": return this.openMode();
			case "tblset": return this.openTableSetup();
			case "format": return this.openFormat();
			case "plot": return this.openPlot(Number(arg));
			case "lists": this.commitCell(); this.ed = null; for (const n of this.env.s.editorLists) this.env.s.lists[n] ??= []; this.screen = { on: "lists", row: 0, col: 0 }; return;
			case "matrix": this.env.s.mats[arg] ??= [[0]]; this.ed = null; this.screen = { on: "matrix", name: arg, row: -1, col: 0 }; return;
			case "zoom": return this.guard(() => { zoom(this.env, arg); if (arg !== "ZoomSto") this.openGraph(); });
			case "zoom-at": this.openGraph(); if (!this.error) this.useTool({ kind: "zoom", what: arg }); return;
			case "zbox": this.openGraph(); if (!this.error) this.useTool({ kind: "box" }); return;
			case "factors": return this.openForm("ZOOM FACTORS", ["XFact", "YFact"].map((n) => this.numberField(n, n)));
			case "calc": return this.openCalc(arg as CalcOp);
			case "draw": return this.openDraw(arg);
			case "clear-drawing": this.env.clearDrawings(); if (this.screen.on !== "graph") this.done("ClrDraw"); return;
			case "wizard": return this.openWizard(arg);
			case "test": return this.openTest(arg, 1);
			case "tvm": return this.openTvm();
			case "solver": return this.openSolver();
			case "new-program": return this.ask("Name=", (row) => this.openProgram(rowText(row).slice(0, 8)), true);
			case "program": return this.openProgram(arg);
			case "rcl": return this.ask("Rcl ", (row) => this.recallInto(row));
			case "about": this.quit(); this.items.push({ k: "report", title: "Cramsesh calculator", lines: ["Works like a TI-84 Plus CE.", "Not made or endorsed by Texas Instruments."] }); return;
			case "clear-entries": this.entries = []; this.items = []; this.quit(); return;
			case "reset": this.env.reset(); this.entries = []; this.items = []; this.remember = {}; this.line.clear(); this.quit(); this.items.push({ k: "text", row: [..."Mem Cleared"], right: true }); return;
			case "delete": this.remove(arg); this.openMenu("delete"); return;
		}
		switch (this.screen.on) {
			case "home": return this.homeKey(name);
			case "form": return this.formKey(this.screen.form, name);
			case "yedit": return this.yKey(this.screen, name);
			case "graph": return this.graphKey(name);
			case "table": return this.tableKey(this.screen, name);
			case "lists": return this.listKey(this.screen, name);
			case "matrix": return this.matrixKey(this.screen, name);
			case "program": return this.programKey(this.screen, name);
		}
	}
	/** Moving and deleting inside a line, the same everywhere. */
	private lineKey(ed: LineEditor | null, name: string): boolean {
		if (!ed) return false;
		switch (name) {
			case "left": return ed.left();
			case "right": return ed.right();
			case "up": return ed.vertical(-1);
			case "down": return ed.vertical(1);
			case "line-start": ed.home(); return true;
			case "line-end": ed.end(); return true;
			case "del": ed.del(); this.edited(); return true;
			default: return false;
		}
	}
	private insertKey(): void {
		const s = this.screen;
		if (s.on === "lists" && !this.ed) {
			if (s.row < 0) { this.ask("Name=", (row) => { const n = rowText(row).replace("ʟ", "").slice(0, 5); if (!n) return; this.env.s.lists[n] ??= []; const names = this.env.s.editorLists.filter((x) => x !== n); names.splice(s.col, 0, n); this.env.s.editorLists = names; this.screen = { on: "lists", row: 0, col: s.col }; }, true); return; }
			const list = this.columnList(s.col);
			if (s.row < list.length) { this.env.s.lists[this.env.s.editorLists[s.col]!] = [...list.slice(0, s.row), 0, ...list.slice(s.row)]; this.env.touch(); }
			return;
		}
		const ed = this.editor;
		if (ed) ed.insert = !ed.insert;
	}
	private guard(run: () => void): void { try { run(); } catch (error) { this.showError(errorOf(error)); } }

	quit(): void {
		if (this.running) this.halt();
		this.commitCell();
		this.menu = null; this.error = null; this.prompt = null; this.back = null; this.ed = null;
		this.shift = null; this.locked = false;
		this.screen = { on: "home" };
	}
	private showError(error: CalcError, goto?: () => void): void {
		const place: Place | undefined = placeOf.get(error);
		const jump = place?.program ? () => this.openProgram(place.program!, place.line) : goto ?? null;
		this.menu = null;
		this.error = { code: error.code, help: ERROR_HELP[error.code], at: 0, goto: jump };
	}
	private answerError(i: number): void { const { goto } = this.error!; this.error = null; if (i === 1 && goto) goto(); else this.quit(); }
	tapError(i: number): void { this.answerError(i); this.changed(); }

	private ask(label: string, done: (row: Row) => void, letters = false): void {
		this.menu = null;
		this.prompt = { label, ed: new LineEditor(), done };
		if (letters) { this.shift = "alpha"; this.locked = true; }
	}
	private promptKey(name: string): boolean {
		const p = this.prompt!;
		if (name === "enter") { if (p.ed.empty) return true; this.prompt = null; this.shift = null; this.locked = false; this.guard(() => p.done(cloneRow(p.ed.row))); return true; }
		if (name === "clear") { if (p.ed.empty) this.prompt = null; else p.ed.clear(); return true; }
		if (this.lineKey(p.ed, name)) return true;
		if (["up", "down", "left", "right", "del", "ins"].includes(name)) return true;
		if (name === "quit") return false;
		this.prompt = null;
		return false;
	}

	// ─── home screen ────────────────────────────────────────────────────────

	private homeKey(name: string): void {
		if (this.back) return this.historyKey(name);
		if (this.lineKey(this.line, name)) return;
		switch (name) {
			case "enter": return this.enter();
			case "clear": if (this.line.empty) { this.items = []; this.placed = []; } else this.line.clear(); return;
			case "up": case "page-up": { const at = this.items.findLastIndex((i) => i.k === "entry"); if (at >= 0) this.back = { item: at, part: (this.items[at] as { out: Row | null }).out ? "out" : "row" }; return; }
			case "entry": {
				if (this.entries.length === 0) return;
				this.recall = this.recall % this.entries.length + 1;
				this.line.set(this.entries.at(-this.recall)!);
			}
		}
	}
	private historyKey(name: string): void {
		const at = this.back!, item = this.items[at.item] as HomeItem & { k: "entry" };
		const seek = (from: number, by: number) => { for (let i = from; i >= 0 && i < this.items.length; i += by) if (this.items[i]!.k === "entry") return i; return -1; };
		if (name === "up") {
			if (at.part === "out") { at.part = "row"; return; }
			const i = seek(at.item - 1, -1);
			if (i >= 0) this.back = { item: i, part: (this.items[i] as { out: Row | null }).out ? "out" : "row" };
		} else if (name === "down") {
			if (at.part === "row" && item.out) { at.part = "out"; return; }
			const i = seek(at.item + 1, 1);
			this.back = i >= 0 ? { item: i, part: "row" } : null;
		} else if (name === "enter") { this.line.put(at.part === "out" ? item.paste! : item.row); this.back = null; }
		else if (name === "del" || name === "clear") { this.items.splice(at.item, 1); this.back = null; }
		else this.back = null;
	}
	/** A tap on an old entry or answer types it again. */
	tapHistory(i: number, part: "row" | "out"): void {
		const item = this.items[i];
		if (item?.k !== "entry" || this.running || this.menu || this.error) return;
		const row = part === "out" ? item.paste : item.row;
		if (row) this.line.put(row);
		this.back = null;
		this.changed();
	}
	placeCursor(path: Step[], i: number): void { if (!this.menu && !this.error) { this.editor?.placeAt(path, i); this.changed(); } }

	private enter(): void {
		const row = this.line.empty ? this.entries.at(-1) : cloneRow(this.line.row);
		if (!row) return;
		this.line.clear();
		this.recall = 0;
		this.entries = [...this.entries.filter((e) => JSON.stringify(e) !== JSON.stringify(row)), row].slice(-40);
		const entry: HomeItem = { k: "entry", row, out: null, paste: null };
		this.items.push(entry);
		this.start(row, entry, () => { this.line.set(row); this.screen = { on: "home" }; });
	}
	private start(row: Row, entry: (HomeItem & { k: "entry" }) | null, goto?: () => void): void {
		this.placed = [];
		this.running = runEntry(this.env, this.host, row);
		this.finish = ({ value, show }) => {
			if (value !== null && entry) {
				const shown = isStr(value) ? value.str : showValue(this.env, value, " ", show);
				const at = this.items.indexOf(entry), done = { ...entry, out: shown, paste: isStr(value) ? value.str : showValue(this.env, value, ",", show) };
				if (at >= 0) this.items[at] = done; else this.items.push(done);
			} else if (entry && !this.reported) this.items.push({ k: "text", row: [..."Done"], right: true });
			this.items = this.items.slice(-MAX_ITEMS);
		};
		this.reported = false;
		this.failed = goto;
		this.pump(undefined);
	}
	private finish: (end: Finished) => void = () => {};
	private failed: (() => void) | undefined;
	private reported = false;
	private done(token: string): void { this.quit(); this.items.push({ k: "entry", row: [token], out: null, paste: null }, { k: "text", row: [..."Done"], right: true }); }

	/** Run until something is asked for, or for a moment, then let the screen
	 *  catch up: an endless loop never freezes the page. */
	private pump(reply: Row | number | undefined): void {
		const { running } = this;
		if (!running) return;
		const until = performance.now() + 12;
		try {
			for (;;) {
				const step = running.next(reply);
				reply = undefined;
				if (this.running !== running) return;
				if (step.done) { this.running = null; this.asking = null; this.finish(step.value); return; }
				const ask = step.value;
				if (ask.io === "tick") {
					if (performance.now() < until) continue;
					this.later(() => { this.pump(undefined); this.changed(); }, 0);
					return;
				}
				if (ask.io === "wait") { this.later(() => { if (this.running === running) { this.pump(undefined); this.changed(); } }, ask.ms); return; }
				this.asking = ask;
				if (ask.io === "pause" && ask.value) this.items.push({ k: "text", row: ask.value, right: true });
				if (ask.io === "menu") this.menu = { id: "asked", tab: 0, at: 0 };
				if (ask.io === "input") { this.screen = { on: "home" }; this.line.clear(); }
				return;
			}
		} catch (error) {
			this.running = null;
			this.asking = null;
			this.showError(errorOf(error), this.failed);
		}
	}
	private reply(value: Row | number | undefined): void { this.asking = null; this.pump(value); }
	private halt(): void { this.running = null; this.asking = null; this.menu = null; this.line.clear(); }
	private stop(code: ErrorCode): void { this.halt(); this.showError(new CalcError(code), this.failed); }

	private host: Host = {
		print: (row, right) => { if (this.screen.on !== "home") this.screen = { on: "home" }; this.items.push({ k: "text", row, right }); if (this.items.length > 200) this.items.splice(0, 100); },
		report: (title, lines) => { this.reported = true; this.screen = { on: "home" }; this.items.push({ k: "report", title, lines }); },
		output: (line, column, row) => { this.screen = { on: "home" }; this.placed = [...this.placed.filter((p) => p.line !== line || p.column !== column), { line, column, row }]; },
		clear: () => { this.items = []; this.placed = []; this.screen = { on: "home" }; },
		showGraph: () => { this.screen = { on: "graph" }; this.useTool({ kind: "free" }); this.cursorShown = false; },
		showTable: () => { this.screen = { on: "table", row: 0, col: 0 }; },
	};
	/** Run an instruction a form put together, showing only its result. */
	private runForm(row: Row): void {
		this.quit();
		this.start(row, null);
	}

	private recallInto(row: Row): void {
		const { s } = this.env, token = row[0] as string;
		const known = s.eqs[token]?.row ?? s.strs[token] ?? (token === "stat§RegEQ" ? s.regEq : undefined);
		const program = token === "prgm" ? this.env.program(rowText(row.slice(1))) : undefined;
		if (program && this.screen.on === "program") { for (const line of program.lines) { this.ed!.put(line); this.edited(); this.newLine(); } return; }
		this.editor?.put(known ?? showValue(this.env, compute(this.env, row, readExpr(row)), ","));
		this.edited();
	}
	private remove(what: string): void {
		const [kind, name] = what.split(" ") as [string, string], { s } = this.env;
		if (kind === "var") delete s.vars[name];
		else if (kind === "list") { if (/^L\d$/.test(name)) s.lists[name] = []; else { delete s.lists[name]; s.editorLists = s.editorLists.filter((n) => n !== name); } }
		else if (kind === "mat") delete s.mats[name];
		else if (kind === "str") delete s.strs[name];
		else if (kind === "prgm") s.programs = s.programs.filter((p) => p.name !== name);
		else delete s.pictures[name];
		this.env.touch();
	}

	// ─── forms ──────────────────────────────────────────────────────────────

	private openForm(title: string, fields: Field[], solve?: Form["solve"]): void {
		this.commitCell();
		this.menu = null; this.ed = null;
		this.screen = { on: "form", form: { title, fields, at: firstField(fields), solve } };
	}
	private numberField(label: string, name: string): Field {
		return rowField(label, literalShort(this.env.sys(name)), (row) => this.env.setSys(name, numberFrom(this.env, row)));
	}
	private formKey(form: Form, name: string): void {
		const f = form.fields[form.at]!;
		if (f.k === "row" && name !== "up" && name !== "down" && this.lineKey(f.ed, name)) return;
		if (f.k === "row" && (name === "up" || name === "down") && f.ed.vertical(name === "up" ? -1 : 1)) return;
		switch (name) {
			case "up": return this.formMove(form, -1);
			case "down": return this.formMove(form, 1);
			case "left": case "right": if (f.k === "pick") f.hover = (f.hover + (name === "left" ? f.options.length - 1 : 1)) % f.options.length; return;
			case "clear": if (f.k === "row") { if (f.ed.empty) return this.quit(); f.ed.clear(); f.dirty = true; } else this.quit(); return;
			case "solve": if (this.commitField(f)) this.guard(() => form.solve?.(form.at)); return;
			case "enter":
				if (f.k === "pick") { this.setPick(f, f.hover); return; }
				if (f.k === "button") { this.guard(f.run); return; }
				return this.formMove(form, 1);
		}
	}
	private setPick(f: Field & { k: "pick" }, i: number): void { f.at = f.hover = i; f.set?.(i); }
	private commitField(f: Field): boolean {
		if (f.k !== "row" || !f.dirty || !f.save) return true;
		if (f.ed.empty) return true;
		try { f.save(cloneRow(f.ed.row)); f.dirty = false; return true; }
		catch (error) { const keep = this.screen; this.showError(errorOf(error), () => { this.screen = keep; }); return false; }
	}
	private formMove(form: Form, by: number): void {
		const f = form.fields[form.at]!;
		if (!this.commitField(f)) return;
		let at = form.at + by;
		while (form.fields[at]?.k === "note") at += by;
		if (!form.fields[at]) return;
		form.at = at;
		const next = form.fields[at]!;
		if (next.k === "row") next.ed.end();
	}
	tapField(i: number, option?: number): void {
		if (this.screen.on !== "form" || this.error || this.menu) return;
		const { form } = this.screen, f = form.fields[i];
		if (!f || f.k === "note" || (i !== form.at && !this.commitField(form.fields[form.at]!))) return;
		form.at = i;
		if (f.k === "pick" && option !== undefined) this.setPick(f, option);
		if (f.k === "button") this.guard(f.run);
		this.changed();
	}
	/** Everything filled in so far, saved. */
	private commitForm(): boolean { return this.screen.on !== "form" || this.screen.form.fields.every((f) => this.commitField(f)); }

	private pickMode<K extends keyof Mode>(key: K, values: readonly Mode[K][], labels: string[]): Field {
		return pickField("", labels, values.indexOf(this.env.s.mode[key]), (i) => { this.env.s.mode[key] = values[i]!; this.env.redraw(); });
	}
	private openMode(): void {
		const fix = [null, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
		this.openForm("MODE", [
			this.pickMode("mathPrint", [true, false], ["MATHPRINT", "CLASSIC"]), this.pickMode("notation", ["Normal", "Sci", "Eng"], ["NORMAL", "SCI", "ENG"]), this.pickMode("fix", fix, ["FLOAT", ...fix.slice(1).map(String)]),
			this.pickMode("angle", ["Radian", "Degree"], ["RADIAN", "DEGREE"]), this.pickMode("graph", ["Function", "Parametric", "Polar", "Seq"], ["FUNCTION", "PARAMETRIC", "POLAR", "SEQ"]),
			pickField("", ["THICK", "DOT-THICK", "THIN", "DOT-THIN"], 0, (i) => { for (const e of Object.values(this.env.s.eqs)) e.style = (["thick", "dotThick", "thin", "dotThin"] as const)[i]!; this.env.redraw(); }),
			this.pickMode("simul", [false, true], ["SEQUENTIAL", "SIMUL"]), this.pickMode("complex", ["Real", "a+bi", "re^θi"], ["REAL", "a+bi", "re^(θi)"]), this.pickMode("screen", ["Full", "Horizontal", "Graph-Table"], ["FULL", "HORIZONTAL", "GRAPH-TABLE"]),
			this.pickMode("fractionType", ["n/d", "Un/d"], ["n/d", "Un/d"]), this.pickMode("answers", ["Auto", "Dec", "Frac-Approx"], ["ANSWERS: AUTO", "DEC", "FRAC-APPROX"]),
			this.pickMode("diagnostics", [false, true], ["STAT DIAGNOSTICS: OFF", "ON"]), this.pickMode("wizards", [true, false], ["STAT WIZARDS: ON", "OFF"]),
		]);
	}
	private openFormat(): void {
		const { format } = this.env.s;
		const pick = <K extends keyof typeof format>(key: K, values: (typeof format)[K][], labels: string[]) => pickField("", labels, values.indexOf(format[key]), (i) => { format[key] = values[i]!; this.env.graphStamp++; });
		this.openForm("FORMAT", [pick("polar", [false, true], ["RectGC", "PolarGC"]), pick("coords", [true, false], ["CoordOn", "CoordOff"]), pick("grid", ["Off", "Dot", "Line"], ["GridOff", "GridDot", "GridLine"]), pick("axes", [true, false], ["AxesOn", "AxesOff"]), pick("labels", [false, true], ["LabelOff", "LabelOn"]), pick("expr", [true, false], ["ExprOn", "ExprOff"])]);
	}
	private openWindow(): void {
		const xy = ["Xmin", "Xmax", "Xscl", "Ymin", "Ymax", "Yscl"];
		const names = { Function: [...xy, "Xres", "ΔX", "TraceStep"], Parametric: ["Tmin", "Tmax", "Tstep", ...xy], Polar: ["θmin", "θmax", "θstep", ...xy], Seq: ["nMin", "nMax", "PlotStart", "PlotStep", ...xy] }[this.env.s.mode.graph];
		this.openForm("WINDOW", names.map((n) => this.numberField(n, n)));
	}
	private openTableSetup(): void {
		const { tableAsk } = this.env.s;
		this.openForm("TABLE SETUP", [this.numberField("TblStart", "TblStart"), this.numberField("ΔTbl", "ΔTbl"), pickField("Indpnt", ["Auto", "Ask"], Number(tableAsk.x), (i) => { tableAsk.x = i === 1; }), pickField("Depend", ["Auto", "Ask"], Number(tableAsk.y), (i) => { tableAsk.y = i === 1; })]);
	}
	private openPlot(index: number): void {
		const plot = this.env.s.plots[index]!, redraw = () => this.env.redraw();
		const types: Plot["type"][] = ["scatter", "line", "histogram", "boxOutliers", "box", "normal"];
		const listField = (label: string, key: "x" | "y" | "freq") => rowField(label, /^\d/.test(plot[key]) ? [...plot[key]] : /^L\d$/.test(plot[key]) ? [plot[key]] : ["ʟ", ...plot[key]], (row) => {
			const name = rowText(row).replace("ʟ", "");
			if (!(name in this.env.s.lists) && !(key === "freq" && Number(name) >= 0)) fail("UNDEFINED");
			plot[key] = name;
			redraw();
		});
		const build = (): Field[] => [
			// The cursor waits on "On", so ENTER turns the plot on.
			{ ...pickField("", ["On", "Off"], plot.on ? 0 : 1, (i) => { plot.on = i === 0; redraw(); }), hover: 0 },
			pickField("Type", ["Scatter", "Line", "Histogram", "Box+outliers", "Box", "Normal prob"], types.indexOf(plot.type), (i) => { plot.type = types[i]!; redraw(); if (this.screen.on === "form") this.screen.form.fields = build(); }),
			listField("Xlist", "x"), ...(plot.type === "scatter" || plot.type === "line" ? [listField("Ylist", "y")] : plot.type === "normal" ? [] : [listField("Freq", "freq")]),
			...(["scatter", "line", "boxOutliers", "normal"].includes(plot.type) ? [pickField("Mark", ["□", "+", "·"], ["□", "+", "·"].indexOf(plot.mark), (i) => { plot.mark = (["□", "+", "·"] as const)[i]!; redraw(); })] : []),
			pickField("Color", COLORS.map((c) => c[0]), plot.color, (i) => { plot.color = i; redraw(); }, COLORS.map((c) => c[1])),
		];
		this.openForm(PLOT_NAMES[index]!, build());
	}

	/** Values typed into a wizard before come back the next time. */
	private askField(tool: string, a: { label: string; start: string }): Field & { k: "row" } {
		const key = `${tool}|${a.label}`;
		return rowField(a.label, this.remember[key] ?? startRow(a.start), (row) => { this.remember[key] = row; });
	}
	private readonly regField = () => rowField("Store RegEQ", []);
	private joined(name: string, args: Row[]): Row {
		while (args.length && args.at(-1)!.length === 0) args.pop();
		if (args.some((a) => a.length === 0)) return fail("ARGUMENT");
		return [name, ...args.flatMap((a, i): Row => (i ? [",", ...a] : a)), ...(name.endsWith("(") ? [")"] : [])];
	}
	private openWizard(name: string): void {
		const spec = WIZARDS[name]!;
		const target = this.screen, typing = this.editor !== null && (target.on === "home" || target.on === "yedit");
		if (!this.env.s.mode.wizards || (!spec.run && !typing) || target.on === "program") return this.insert([name]);
		const fields = spec.fields.map((a) => this.askField(name, a));
		const reg = spec.reg ? this.regField() : null;
		const tail = spec.tail ? pickField("Tail", ["LEFT", "CENTER", "RIGHT"], 0) : null;
		const ed = this.ed;
		const row = () => {
			const args = fields.map((f) => cloneRow(f.ed.row));
			if (tail && tail.at > 0) args.push(["\"", ...tail.options[tail.at]!, "\""]);
			if (reg && !reg.ed.empty) {
				// The equation comes last, after whichever lists were given.
				const given = args.filter((a) => a.length > 0);
				return this.joined(name, [...given, reg.ed.row]);
			}
			return this.joined(name, args);
		};
		this.openForm(name.replace(/\($/, ""), [...fields, ...(tail ? [tail] : []), ...(reg ? [reg] : []), {
			k: "button", label: spec.run ? (name.startsWith("Shade") ? "Draw" : "Calculate") : "Paste", run: () => {
				if (!this.commitForm()) return;
				const typed = row();
				if (spec.run) return this.runForm(typed);
				this.screen = target;
				this.ed = ed;
				this.insert(typed);
			},
		}]);
	}
	private openTest(name: string, input: number): void {
		const spec = TESTS[name]!;
		const before = spec.before.map((a) => this.askField(name, a));
		const middle = (input === 1 || !spec.stats ? spec.data ?? [] : spec.stats).map((a) => this.askField(name, a));
		const tail = spec.tail ? pickField(spec.tail[0], ["≠", "<", ">"].map((t) => `${t}${spec.tail![1]}`), 0) : null;
		const level = spec.level ? this.askField(name, { label: "C-Level", start: ".95" }) : null;
		const pooled = spec.pooled ? pickField("Pooled", ["No", "Yes"], 0) : null;
		const reg = spec.reg ? this.regField() : null;
		const run = (draw: boolean) => {
			if (!this.commitForm()) return;
			const args = [...before, ...middle].map((f) => cloneRow(f.ed.row));
			if (tail) args.push([["0"], ["⁻", "1"], ["1"]][tail.at]!);
			if (level) args.push(cloneRow(level.ed.row));
			if (pooled) args.push([String(pooled.at)]);
			if (draw) args.push(["1"]);
			if (reg && !reg.ed.empty) args.push(cloneRow(reg.ed.row));
			this.runForm(this.joined(name, args));
		};
		this.openForm(name.replace(/\($/, ""), [
			...(spec.stats ? [pickField("Inpt", ["Data", "Stats"], input === 1 ? 0 : 1, (i) => { this.commitForm(); this.openTest(name, i === 0 ? 1 : 0); })] : []),
			...before, ...middle, ...(tail ? [tail] : []), ...(level ? [level] : []), ...(pooled ? [pooled] : []), ...(reg ? [reg] : []),
			{ k: "button", label: "Calculate", run: () => run(false) }, ...(spec.draw ? [{ k: "button" as const, label: "Draw", run: () => run(true) }] : []),
		]);
	}
	private openTvm(): void {
		const { env } = this, names = ["fin§N", "I%", "PV", "PMT", "FV"] as const;
		const labels = ["N", "I%", "PV", "PMT", "FV"];
		const solve = (i: number) => {
			const name = names[i];
			if (!name) return;
			const v = tvmSolve(name, { N: env.sys("fin§N"), I: env.sys("I%"), PV: env.sys("PV"), PMT: env.sys("PMT"), FV: env.sys("FV"), PY: env.sys("P/Y"), CY: env.sys("C/Y"), begin: env.s.sys.begin === 1 });
			env.s.sys[name] = r14(v);
			this.openTvm();
			if (this.screen.on === "form") { this.screen.form.at = i; this.screen.form.fields[i]!.label = `■${labels[i]}`; }
		};
		const which = pickField("Solve for", labels, 3);
		this.openForm("TVM SOLVER", [...names.map((n, i) => this.numberField(labels[i]!, n)), this.numberField("P/Y", "P/Y"), this.numberField("C/Y", "C/Y"), pickField("PMT:", ["END", "BEGIN"], env.s.sys.begin === 1 ? 1 : 0, (i) => { env.s.sys.begin = i; }), which, { k: "button", label: "SOLVE", run: () => { if (this.commitForm()) solve(which.at); } }], solve);
	}
	private openSolver(): void {
		const [e1, e2] = ["E1", "E2"].map((label) => this.askField("solver", { label, start: label === "E2" ? "0" : "" })) as [Field & { k: "row" }, Field & { k: "row" }];
		this.openForm("NUMERIC SOLVER", [{ k: "note", label: "Solve E1 = E2" }, e1, e2, { k: "button", label: "OK", run: () => {
			if (!this.commitForm()) return;
			const [a, b] = [cloneRow(e1.ed.row), cloneRow(e2.ed.row)], exprs = [readExpr(a), readExpr(b)] as const;
			const letters = LETTERS.filter((l) => rowHas([...a, ...b], (n) => n === l));
			if (letters.length === 0) return fail("INVALID");
			const { env } = this;
			const fields = letters.map((l) => rowField(l, literalShort(re(env.s.vars[l] ?? 0)), (row) => { env.s.vars[l] = numberFrom(env, row); }));
			const bound = rowField("bound", ["{", ..."⁻1ᴇ99,1ᴇ99", "}"]), which = pickField("Solve for", letters, 0);
			const solve = (i: number) => {
				const l = letters[i];
				if (!l) return;
				const range = compute(env, bound.ed.row, readExpr(cloneRow(bound.ed.row)));
				const [lo, hi] = Array.isArray(range) ? range.map(re) : fail("DATA TYPE");
				const f = (x: number) => env.withVar(l, x, () => re(compute(env, a, exprs[0]) as Num) - re(compute(env, b, exprs[1]) as Num));
				const x = r14(solveNear(f, re(env.s.vars[l] ?? 0), lo, hi));
				env.s.vars[l] = x;
				fields[i]!.ed.set([...this.format(x)]);
				fields[i]!.dirty = false;
				fields[i]!.label = `■${l}`;
				this.env.touch();
			};
			this.openForm("SOLVER", [{ k: "note", label: `${rowText(a)}=${rowText(b)}` }, ...fields, bound, which, { k: "button", label: "SOLVE", run: () => { if (this.commitForm()) solve(which.at); } }], (i) => solve(i - 1));
		} }]);
	}

	// ─── Y= ─────────────────────────────────────────────────────────────────

	get yRows(): YRow[] {
		const { graph } = this.env.s.mode;
		if (graph === "Seq") return [{ label: "nMin=", name: "nMin", kind: "nMin" }, ...SEQUENCE_NAMES.flatMap((n): YRow[] => [{ label: `${n}(n)=`, name: n, kind: "eq" }, { label: `${n}(nMin)=`, name: n, kind: "start" }])];
		return NAMES_OF[graph].map((n) => ({ label: `${n}=`, name: n, kind: "eq" }));
	}
	yRow(row: YRow): Row {
		if (row.kind === "eq") return this.env.s.eqs[row.name]!.row;
		if (row.kind === "nMin") return literalShort(this.env.sys("nMin"));
		const start = this.env.s.seqStart[row.name]!;
		return start.length === 0 ? [] : ["{", ...start.flatMap((x, i): Row => [...(i ? [","] : []), ...literal(re(x))]), "}"];
	}
	private openY(at = 0): void { this.menu = null; this.screen = { on: "yedit", at, part: "eq" }; this.focusY(at); }
	private focusY(at: number): void {
		if (this.screen.on !== "yedit") return;
		this.screen.at = at;
		this.ed = at < 0 ? null : new LineEditor(this.yRow(this.yRows[at]!));
		if (at < 0) this.screen.part = "on";
	}
	private saveY(): void {
		if (this.screen.on !== "yedit" || !this.ed || this.screen.at < 0) return;
		const row = this.yRows[this.screen.at]!;
		if (row.kind === "eq") this.env.setEquation(row.name, this.ed.row);
	}
	/** Starting values are read when the cursor leaves them. */
	private commitStart(): boolean {
		if (this.screen.on !== "yedit" || !this.ed || this.screen.at < 0) return true;
		const row = this.yRows[this.screen.at]!;
		if (row.kind === "eq") return true;
		try {
			if (row.kind === "nMin") this.env.setSys("nMin", numberFrom(this.env, cloneRow(this.ed.row)));
			else if (this.ed.empty) this.env.s.seqStart[row.name] = [];
			else { const v = compute(this.env, this.ed.row, readExpr(cloneRow(this.ed.row))); this.env.s.seqStart[row.name] = Array.isArray(v) ? v : [v as Num]; }
			this.env.redraw();
			return true;
		} catch (error) { const at = this.screen.at; this.showError(errorOf(error), () => this.openY(at)); return false; }
	}
	private yKey(s: Screen & { on: "yedit" }, name: string): void {
		const rows = this.yRows, row = rows[s.at];
		if (s.at < 0) {
			// The three plot names along the top.
			const k = -1 - s.at;
			if (name === "left" && k > 0) s.at++;
			else if (name === "right" && k < 2) s.at--;
			else if (name === "down") { s.part = "eq"; this.focusY(0); }
			else if (name === "enter") { const plot = this.env.s.plots[k]!; plot.on = !plot.on; this.env.redraw(); }
			return;
		}
		if (s.part === "eq" && name !== "up" && name !== "down" && name !== "left" && this.lineKey(this.ed, name)) return;
		if (s.part === "eq" && (name === "up" || name === "down") && this.ed!.vertical(name === "up" ? -1 : 1)) return;
		switch (name) {
			case "left":
				if (s.part === "eq") { if (!this.ed!.left() && row!.kind === "eq") s.part = "on"; } else if (s.part === "on") s.part = "style";
				return;
			case "right": if (s.part === "style") s.part = "on"; else if (s.part === "on") { s.part = "eq"; this.ed!.home(); } return;
			case "up": if (this.commitStart()) this.focusY(s.at - 1); return;
			case "down": if (this.commitStart() && s.at + 1 < rows.length) this.focusY(s.at + 1); return;
			case "clear": if (s.part === "eq") { if (this.ed!.empty) return this.quit(); this.ed!.clear(); this.saveY(); } return;
			case "enter":
				if (s.part === "on") return this.toggleY(row!.name);
				if (s.part === "style") return this.openStyle(row!.name);
				if (this.commitStart() && s.at + 1 < rows.length) this.focusY(s.at + 1);
		}
	}
	private toggleY(name: string): void { const on = !this.env.s.eqs[name]!.on; for (const n of this.partner(name)) this.env.s.eqs[n]!.on = on; this.env.redraw(); }
	/** Parametric halves switch and are styled together. */
	private partner(name: string): string[] { return /^[XY]\dT$/.test(name) ? [`X${name[1]}T`, `Y${name[1]}T`] : [name]; }
	private openStyle(name: string): void {
		const eq = this.env.s.eqs[name]!, at = this.screen.on === "yedit" ? this.screen.at : 0;
		const set = (change: Partial<Equation>) => { for (const n of this.partner(name)) Object.assign(this.env.s.eqs[n]!, change); this.env.redraw(); };
		this.openForm(name, [
			pickField("Color", COLORS.map((c) => c[0]), eq.color, (i) => set({ color: i }), COLORS.map((c) => c[1])),
			pickField("Line", ["Thick", "Thin", "Dots", "Fine dots", "Shade above", "Shade below", "Path", "Animate"], LINE_STYLES.indexOf(eq.style), (i) => set({ style: LINE_STYLES[i]! })),
			{ k: "button", label: "OK", run: () => this.openY(at) },
		]);
	}
	tapY(at: number, part: "style" | "on" | "eq"): void {
		if (this.screen.on !== "yedit" || this.menu || this.error || !this.commitStart()) return;
		if (at < 0) { const plot = this.env.s.plots[-1 - at]!; plot.on = !plot.on; this.env.redraw(); }
		else {
			const row = this.yRows[at]!;
			this.screen.part = "eq";
			if (at !== this.screen.at) this.focusY(at);
			if (row.kind === "eq" && part === "on") this.toggleY(row.name);
			if (row.kind === "eq" && part === "style") this.openStyle(row.name);
		}
		this.changed();
	}

	// ─── graph ──────────────────────────────────────────────────────────────

	private openGraph(kind?: "trace"): void {
		if (!this.commitForm() || !this.commitStart()) return;
		this.commitCell();
		this.menu = null; this.ed = null; this.prompt = null;
		try {
			checkWindow(this.env);
			for (const name of activeNames(this.env)) for (const n of this.env.s.mode.graph === "Parametric" ? this.partner(name) : [name]) {
				try { readExpr(this.env.s.eqs[n]!.row); } catch (error) { this.showError(errorOf(error), () => this.openY(this.yRows.findIndex((r) => r.name === n && r.kind === "eq"))); return; }
			}
			this.env.s.plots.forEach((p, i) => { if (p.on) plotShape(this.env, i); });
			curves(this.env);
		} catch (error) {
			const e = errorOf(error);
			this.showError(e, e.code === "STAT PLOT" || e.code === "STAT" ? () => this.openPlot(Math.max(0, this.env.s.plots.findIndex((p) => p.on))) : () => this.openWindow());
			return;
		}
		const fresh = this.screen.on !== "graph" || this.tool.kind !== "free";
		this.screen = { on: "graph" };
		if (fresh || !kind) { this.useTool({ kind: "free" }); this.cursorShown = false; }
		if (kind === "trace" && this.targets.length) { this.useTool({ kind: "trace" }); this.startTarget(0); }
	}
	private useTool(next: Partial<Tool> & { kind: Tool["kind"] }): void {
		this.tool = { target: 0, t: 0, px: (GRAPH_W - 1) / 2, py: (GRAPH_H - 1) / 2, picked: [], curves: [], ...next };
		this.cursorShown = true;
		this.ed = null;
	}
	/** What TRACE can sit on: plots first, then curves. */
	get targets(): ({ plot: PlotShape } | { curve: string })[] {
		return [...(this.tool.kind === "calc" ? [] : this.picture().plots.map((plot) => ({ plot }))), ...activeNames(this.env).map((curve) => ({ curve }))];
	}
	private startTarget(i: number): void {
		const { tool } = this, target = this.targets[i];
		if (!target) return;
		const was = this.targets[tool.target];
		tool.target = i;
		if ("plot" in target) { tool.t = 0; return; }
		if (was && "curve" in was && i !== 0 && tool.t !== 0) return;
		const [from, to] = sweep(this.env);
		tool.t = this.env.s.mode.graph === "Function" ? r14((from + to) / 2) : from;
	}
	/** Where the cursor is, in graph units. */
	get cursor(): { x: number; y: number; label: string } {
		const { tool, env } = this;
		if (tool.result) return tool.result;
		if (tool.kind === "trace" || tool.kind === "calc") {
			const target = this.targets[tool.target];
			if (target && "plot" in target) return target.plot.stops[tool.t] ?? { x: 0, y: 0, label: "" };
			if (target) { const [x, y] = pointAt(env, target.curve, tool.t); return { x, y, label: "" }; }
		}
		return { x: r14(pxToX(env, tool.px)), y: r14(pxToY(env, tool.py)), label: "" };
	}
	/** The lines of text over the graph. */
	get readout(): { top: string; prompt: string; bottom: string[]; entry: LineEditor | null } {
		const { tool, env } = this, { format, mode } = env.s;
		const none = { top: "", prompt: "", bottom: [], entry: null };
		if (this.screen.on !== "graph") return none;
		const short = (v: number) => (Number.isFinite(v) ? formatReal(Number(v.toPrecision(8)), mode.notation === "Normal" && mode.fix === null ? { notation: "Normal", fix: null } : env.numberFormat) : "");
		const target = tool.kind === "trace" || tool.kind === "calc" ? this.targets[tool.target] : undefined;
		const top = !target || !format.expr ? "" : "plot" in target ? `${target.plot.name}` : `${target.curve}=${rowText(env.s.eqs[target.curve]!.row)}`;
		const steps = tool.op ? CALC_STEPS[tool.op] : [];
		const prompt = tool.result ? "" : tool.kind === "calc" ? steps[tool.picked.length] ?? "" : tool.kind === "box" ? (tool.picked.length ? "Opposite corner?" : "First corner?") : tool.kind === "zoom" ? `${tool.what}: pick the center` : tool.kind === "draw" ? DRAW_HELP[tool.what!]?.[tool.picked.length / 2] ?? "" : "";
		if (tool.kind === "free" && !this.cursorShown) return { ...none, entry: this.ed };
		const c = this.cursor;
		if (this.ed) return { top, prompt, bottom: [`${{ Function: "X", Parametric: "T", Polar: "θ", Seq: "n" }[mode.graph]}=`], entry: this.ed };
		if (tool.result) return { top, prompt, bottom: resultText(tool.result, short), entry: null };
		if (!format.coords) return { top, prompt, bottom: [], entry: null };
		if (c.label) return { top, prompt, bottom: [c.label], entry: null };
		const place = format.polar || mode.graph === "Polar" ? [`R=${short(Math.hypot(c.x, c.y))}`, `θ=${short(mode.graph === "Polar" && target ? tool.t : (Math.atan2(c.y, c.x) * (env.degrees ? 180 / Math.PI : 1)))}`] : [`X=${short(c.x)}`, `Y=${short(c.y)}`];
		if (target && mode.graph === "Parametric") place.unshift(`T=${short(tool.t)}`);
		if (target && mode.graph === "Seq") place[0] = `n=${short(tool.t)}`;
		return { top, prompt, bottom: place, entry: null };
	}
	private moveOnCurve(by: number): void {
		const { tool, env } = this, target = this.targets[tool.target];
		if (!target) return;
		tool.result = undefined;
		if ("plot" in target) { const n = target.plot.stops.length; tool.t = (tool.t + by + n) % n; }
		else {
			const [from, to, step] = sweep(env);
			tool.t = r14(tool.t + by * step);
			if (env.s.mode.graph !== "Function") tool.t = Math.min(to, Math.max(from, tool.t));
			else if (tool.t < from || tool.t > to) this.pan(tool.t);
		}
		this.keepXY();
	}
	/** Tracing past the edge brings the window along. */
	private pan(x: number): void {
		const { sys } = this.env.s, half = (sys.Xmax! - sys.Xmin!) / 2;
		setWindow(this.env, { Xmin: r14(x - half), Xmax: r14(x + half) });
	}
	private keepXY(): void { const c = this.cursor; if (Number.isFinite(c.x)) this.env.s.vars.X = r14(c.x); if (Number.isFinite(c.y)) this.env.s.vars.Y = r14(c.y); }

	private graphKey(name: string): void {
		const { tool, env } = this;
		if (this.ed) {
			if (name === "enter") {
				const row = cloneRow(this.ed.row);
				this.ed = null;
				if (row.length === 0) return;
				return this.guard(() => {
					const x = numberFrom(env, row);
					tool.t = x;
					tool.result = undefined;
					if (env.s.mode.graph === "Function" && (x < env.s.sys.Xmin! || x > env.s.sys.Xmax!)) { if (tool.kind === "calc") fail("INVALID"); this.pan(x); }
					if (tool.op === "value") { const y = graphValue(env, this.curveName(), x); tool.result = { label: "", x, y }; }
					this.keepXY();
					if (tool.kind === "calc" && tool.op !== "value") this.calcNext();
				});
			}
			if (name === "clear") { this.ed = null; return; }
			if (this.lineKey(this.ed, name) || ["left", "right", "del"].includes(name)) return;
			this.ed = null;
		}
		const on = tool.kind === "trace" || tool.kind === "calc";
		switch (name) {
			case "left": case "right": {
				const by = name === "left" ? -1 : 1;
				if (on) this.moveOnCurve(by); else this.moveFree(by, 0);
				return;
			}
			case "up": case "down": {
				const by = name === "up" ? -1 : 1, n = this.targets.length;
				if (!on) return this.moveFree(0, by);
				if (tool.kind === "calc" && tool.picked.length > 0 && tool.op !== "intersect") return;
				if (n) { tool.result = undefined; this.startTarget((tool.target - by + n) % n); this.keepXY(); }
				return;
			}
			case "clear": if (tool.kind === "free") return this.quit(); this.useTool({ kind: "free" }); this.cursorShown = false; return;
			case "del": return;
			case "enter": this.guard(() => this.graphEnter());
		}
	}
	private moveFree(dx: number, dy: number): void {
		const { tool } = this;
		if (!this.cursorShown) { this.cursorShown = true; return; }
		tool.px = Math.max(0, Math.min(GRAPH_W - 1, tool.px + dx * (this.held > 4 ? 4 : 1)));
		tool.py = Math.max(0, Math.min(GRAPH_H - 1, tool.py + dy * (this.held > 4 ? 4 : 1)));
		if (tool.penDown) this.penTo();
		this.keepXY();
	}
	/** How long an arrow has been held: the free cursor speeds up. */
	held = 0;
	/** A tap or drag on the graph moves the cursor there. */
	tapGraph(px: number, py: number): void {
		if (this.screen.on !== "graph" || this.menu || this.error || this.asking) return;
		const { tool, env } = this;
		this.ed = null;
		if (tool.kind === "trace" || tool.kind === "calc") {
			const target = this.targets[tool.target];
			if (!target) return;
			if ("plot" in target) {
				const near = target.plot.stops.map((s, i) => [Math.hypot(xToPx(env, s.x) - px, yToPx(env, s.y) - py), i] as const).sort((a, b) => a[0] - b[0])[0];
				if (near) tool.t = near[1];
			} else if (env.s.mode.graph === "Function") tool.t = Number(pxToX(env, px).toPrecision(5));
			else {
				const [from, to, step] = sweep(env);
				let best = Infinity;
				for (let i = 0; i <= Math.min(5000, (to - from) / step); i++) { const [x, y] = pointAt(env, target.curve, from + i * step), d = Math.hypot(xToPx(env, x) - px, yToPx(env, y) - py); if (d < best) { best = d; tool.t = r14(from + i * step); } }
			}
			tool.result = undefined;
		} else {
			this.cursorShown = true;
			tool.px = Math.max(0, Math.min(GRAPH_W - 1, Math.round(px)));
			tool.py = Math.max(0, Math.min(GRAPH_H - 1, Math.round(py)));
			if (tool.penDown) this.penTo();
		}
		this.keepXY();
		this.changed();
	}
	private startGraphEntry(row: Row, fromMenu: boolean): boolean {
		const { tool } = this;
		if (this.ed) return true;
		if (fromMenu && tool.kind !== "calc" && tool.kind !== "trace") return false;
		if (tool.kind === "draw" && tool.what === "Text(") { this.env.drawings.push({ d: "text", x: tool.px, y: tool.py, text: rowText(row), color: 2 }); tool.px += 7 * rowText(row).length; this.env.graphStamp++; return false; }
		if ((tool.kind !== "trace" && tool.kind !== "calc") || !this.targets[tool.target] || "plot" in this.targets[tool.target]!) return false;
		this.ed = new LineEditor();
		return true;
	}
	private curveName(): string { const t = this.targets[this.tool.target]; return t && "curve" in t ? t.curve : fail("INVALID"); }

	private openCalc(op: CalcOp): void {
		this.openGraph();
		if (this.error) return;
		const { graph } = this.env.s.mode;
		if (activeNames(this.env).length === 0 || (graph !== "Function" && op !== "value" && op !== "dy/dx")) { this.showError(new CalcError("INVALID"), () => this.openY()); return; }
		this.useTool({ kind: "calc", op });
		this.startTarget(0);
		if (op === "value") this.ed = new LineEditor();
	}
	/** ENTER during CALC: take this point and ask for the next, or answer. */
	private calcNext(): void {
		const { tool, env } = this, op = tool.op!;
		if (tool.result || op === "value") return;
		tool.picked.push(tool.t);
		tool.curves.push(this.curveName());
		const [a, b] = tool.picked as [number, number], name = tool.curves[0]!;
		if (op !== "intersect" && op !== "dy/dx" && tool.picked.length === 2 && b <= a) { tool.picked.pop(); tool.curves.pop(); return fail("BOUND"); }
		if (op === "intersect" && tool.picked.length === 1) {
			const n = this.targets.length;
			if (n < 2) { tool.picked.pop(); tool.curves.pop(); return fail("INVALID"); }
			tool.target = (tool.target + 1) % n;
			return;
		}
		if (tool.picked.length < CALC_STEPS[op].length) return;
		const f = (x: number) => graphValue(env, name, x);
		const guess = tool.picked[2] ?? a;
		try {
			if (op === "zero") { const x = r14(findZero(f, a, b, guess) ?? fail("NO SIGN CHANGE")); tool.result = { label: "Zero", x, y: Math.abs(f(x)) < 1e-11 ? 0 : f(x) }; }
			else if (op === "minimum" || op === "maximum") { const x = r14(lowest(op === "minimum" ? f : (t) => -f(t), a, b)); tool.result = { label: op === "minimum" ? "Minimum" : "Maximum", x, y: f(x) }; }
			else if (op === "intersect") {
				const g = (x: number) => graphValue(env, tool.curves[1]!, x), { Xmin, Xmax } = env.s.sys as Record<string, number>;
				const x = r14(findZero((t) => f(t) - g(t), Xmin!, Xmax!, guess) ?? fail("NO SIGN CHANGE"));
				tool.result = { label: "Intersection", x, y: f(x) };
			} else if (op === "dy/dx") {
				const h = 1e-3;
				const [p, q] = [pointAt(env, name, a + h), pointAt(env, name, a - h)];
				const d = env.s.mode.graph === "Function" ? slope(f, a) : (p[1] - q[1]) / (p[0] - q[0]);
				if (!Number.isFinite(d)) return fail("DOMAIN");
				const [x, y] = pointAt(env, name, a);
				env.s.ans = r14(d);
				tool.result = { label: `dy/dx=${this.format(r14(d), 8)}`, x, y };
			} else {
				const area = r14(integrate(f, a, b)), base = yToPx(env, 0);
				for (const run of functionRuns(env, f, Math.max(0, xToPx(env, a)), Math.min(GRAPH_W - 1, xToPx(env, b)))) env.drawings.push({ d: "area", pts: [[run[0]![0], base], ...run, [run.at(-1)![0], base]], color: env.s.eqs[name]!.color });
				env.s.ans = Math.abs(area) < 1e-12 ? 0 : area;
				tool.result = { label: `∫f(x)dx=${this.format(env.s.ans, 8)}`, x: b, y: f(b) };
			}
			this.keepXY();
		} catch (error) { tool.picked = []; tool.curves = []; tool.result = undefined; throw error; }
	}
	private graphEnter(): void {
		const { tool, env } = this;
		const c = this.cursor;
		if (tool.kind === "calc") return this.calcNext();
		if (tool.kind === "zoom") { zoom(env, tool.what!, [c.x, c.y]); return this.useTool({ ...tool, px: 132, py: 82 }); }
		if (tool.kind === "box") {
			if (tool.picked.length === 0) { tool.picked = [tool.px, tool.py]; return; }
			const [px, py] = tool.picked as [number, number];
			if (px === tool.px || py === tool.py) return fail("ZOOM");
			const xs = [px, tool.px].map((v) => r14(pxToX(env, v))).sort((a, b) => a - b), ys = [py, tool.py].map((v) => r14(pxToY(env, v))).sort((a, b) => a - b);
			setWindow(env, { Xmin: xs[0]!, Xmax: xs[1]!, Ymin: ys[0]!, Ymax: ys[1]! });
			this.useTool({ kind: "free" });
			this.cursorShown = false;
			return;
		}
		if (tool.what === "Tangent(") { this.stamp(["Tangent(", this.curveName(), ",", ...literal(c.x), ")"]); return; }
		if (tool.kind === "draw") return this.drawEnter();
	}
	private openDraw(what: string): void {
		// From the home screen these are typed, with their values.
		if (this.screen.on !== "graph" && what !== "Pen") return this.insert([what]);
		this.openGraph();
		if (!this.error) this.useTool({ kind: "draw", what });
		if (what === "Tangent(" && activeNames(this.env).length) { this.tool.kind = "trace"; this.startTarget(0); }
	}
	private penTo(): void {
		const { tool, env } = this, last = env.drawings.at(-1);
		if (last?.d === "line" && last.dash === false) last.pts.push([tool.px, tool.py]); else env.drawings.push({ d: "line", pts: [[tool.px, tool.py]], color: 0, dash: false });
		env.graphStamp++;
	}
	/** Do a drawing instruction and keep the same tool in hand. */
	private stamp(row: Row): void {
		const keep = { ...this.tool, picked: [], result: undefined };
		runEntry(this.env, this.host, row).next();
		this.useTool(keep);
	}
	private drawEnter(): void {
		const { tool, env } = this, c = this.cursor, what = tool.what!, n = (x: number) => literal(x);
		const run = (row: Row) => this.stamp(row);
		switch (what) {
			case "Pen": tool.penDown = !tool.penDown; if (tool.penDown) { env.drawings.push({ d: "line", pts: [[tool.px, tool.py]], color: 0, dash: false }); env.graphStamp++; } return;
			case "Horizontal": return run([what, ...n(c.y)]);
			case "Vertical": return run([what, ...n(c.x)]);
			case "Pt-On(": case "Pt-Off(": case "Pt-Change(": return run([what, ...n(c.x), ",", ...n(c.y), ")"]);
			case "Line(": case "Circle(": {
				if (tool.picked.length === 0) { tool.picked = [c.x, c.y]; return; }
				const [x, y] = tool.picked as [number, number];
				if (what === "Line(") return run([what, ...n(x), ",", ...n(y), ",", ...n(c.x), ",", ...n(c.y), ")"]);
				return run([what, ...n(x), ",", ...n(y), ",", ...n(Math.hypot(c.x - x, c.y - y)), ")"]);
			}
		}
	}

	// ─── table ──────────────────────────────────────────────────────────────

	private asked: number[] = [];
	private openTable(): void { if (!this.commitForm() || !this.commitStart()) return; this.commitCell(); this.menu = null; this.ed = null; this.screen = { on: "table", row: 0, col: 0 }; }
	get tableNames(): string[] {
		const names = activeNames(this.env);
		return this.env.s.mode.graph === "Parametric" ? names.flatMap((n) => this.partner(n)) : names;
	}
	tableX(row: number): number | null {
		if (this.env.s.tableAsk.x) return this.asked[row] ?? null;
		return r14(this.env.sys("TblStart") + row * this.env.sys("ΔTbl"));
	}
	tableValue(row: number, col: number): number | null {
		const x = this.tableX(row);
		if (x === null || col === 0) return x;
		const name = this.tableNames[col - 1];
		return name ? r14(graphValue(this.env, name, x)) : null;
	}
	private tableKey(s: Screen & { on: "table" }, name: string): void {
		const ask = this.env.s.tableAsk.x;
		if (this.ed) {
			if (name === "enter") { const row = cloneRow(this.ed.row); this.ed = null; if (row.length) this.guard(() => { this.asked[Math.min(s.row, this.asked.length)] = numberFrom(this.env, row); s.row++; }); return; }
			if (name === "clear") { this.ed = null; return; }
			if (this.lineKey(this.ed, name)) return;
			this.ed = null;
		}
		switch (name) {
			case "up": s.row = ask ? Math.max(0, s.row - 1) : s.row - 1; return;
			case "down": s.row = ask ? Math.min(this.asked.length, s.row + 1) : s.row + 1; return;
			case "page-up": s.row = ask ? 0 : s.row - 7; return;
			case "page-down": s.row = ask ? this.asked.length : s.row + 7; return;
			case "left": s.col = Math.max(0, s.col - 1); return;
			case "right": s.col = Math.min(this.tableNames.length, s.col + 1); return;
			case "del": if (ask) this.asked.splice(s.row, 1); return;
			case "clear": return this.quit();
		}
	}
	tapTable(row: number, col: number): void { if (this.screen.on === "table" && !this.menu && !this.error) { this.ed = null; this.screen.row = row; this.screen.col = col; this.changed(); } }

	// ─── list and matrix editors ────────────────────────────────────────────

	columnList(col: number): Num[] { return this.env.s.lists[this.env.s.editorLists[col] ?? ""] ?? []; }
	/** Start changing the value under the cursor. */
	private startCell(): boolean {
		const s = this.screen;
		if (this.ed || this.prompt) return false;
		if (s.on === "lists" && s.row >= 0 && s.row < this.columnList(s.col).length) { this.ed = new LineEditor(showValue(this.env, this.columnList(s.col)[s.row]!, ",")); return true; }
		if (s.on === "matrix") { const m = this.env.s.mats[s.name]!; this.ed = new LineEditor(literalShort(s.row < 0 ? (s.col === 0 ? m.length : m[0]!.length) : m[s.row]![s.col]!)); return true; }
		return false;
	}
	/** Put a half-typed cell in place before going elsewhere. */
	private commitCell(): boolean {
		const { ed, screen: s } = this;
		if (!ed || (s.on !== "lists" && s.on !== "matrix")) return true;
		this.ed = null;
		if (ed.empty) return true;
		try {
			const row = cloneRow(ed.row), v = compute(this.env, row, readExpr(row));
			if (s.on === "lists") {
				const name = this.env.s.editorLists[s.col]!;
				if (s.row < 0) { if (!Array.isArray(v)) return fail("DATA TYPE"); this.env.s.lists[name] = v; }
				else { if (typeof v !== "number" && !("im" in v)) return fail("DATA TYPE"); this.env.s.lists[name] = Object.assign([...this.columnList(s.col)], { [s.row]: v }); }
				this.env.touch();
			} else {
				if (typeof v !== "number") return fail("DATA TYPE");
				const m = this.env.s.mats[s.name]!;
				if (s.row < 0) this.env.s.mats[s.name] = make(s.col === 0 ? v : m.length, s.col === 0 ? m[0]!.length : v, (r, c) => m[r]?.[c] ?? 0);
				else this.env.s.mats[s.name] = m.map((line, r) => (r === s.row ? line.map((x, c) => (c === s.col ? v : x)) : line));
			}
			return true;
		} catch (error) { this.showError(errorOf(error), () => { this.screen = s; this.ed = ed; }); return false; }
	}
	private listKey(s: Screen & { on: "lists" }, name: string): void {
		const names = this.env.s.editorLists, list = this.columnList(s.col);
		if (this.ed) {
			if (name === "clear") { if (this.ed.empty) this.ed = null; else this.ed.clear(); return; }
			if (name !== "enter" && name !== "up" && name !== "down" && this.lineKey(this.ed, name)) return;
		} else if (name === "clear") { if (s.row < 0) { this.env.s.lists[names[s.col]!] = []; this.env.touch(); } return; }
		const editing = this.ed !== null;
		if (!this.commitCell()) return;
		const size = this.columnList(s.col).length;
		switch (name) {
			case "enter": if (editing || s.row >= list.length) { if (editing) s.row = Math.min(size, s.row + 1); } else if (s.row < 0) this.ed = new LineEditor(); else this.startCell(); return;
			case "down": s.row = Math.min(size, s.row + 1); return;
			case "up": s.row = Math.max(-1, s.row - 1); return;
			case "page-down": s.row = Math.min(size, s.row + 7); return;
			case "page-up": s.row = Math.max(0, s.row - 7); return;
			case "left": case "right": {
				const col = s.col + (name === "left" ? -1 : 1);
				if (col < 0 || col >= names.length) return;
				s.col = col;
				s.row = Math.min(s.row, this.columnList(col).length);
				return;
			}
			case "del":
				if (s.row < 0) { if (names.length > 1) { this.env.s.editorLists = names.filter((_, i) => i !== s.col); s.col = Math.min(s.col, names.length - 2); } }
				else { this.env.s.lists[names[s.col]!] = list.filter((_, i) => i !== s.row); this.env.touch(); }
		}
	}
	private matrixKey(s: Screen & { on: "matrix" }, name: string): void {
		if (this.ed) {
			if (name === "clear") { if (this.ed.empty) this.ed = null; else this.ed.clear(); return; }
			if (name !== "enter" && name !== "up" && name !== "down" && this.lineKey(this.ed, name)) return;
		}
		if (!this.commitCell()) return;
		const m = this.env.s.mats[s.name]!, rows = m.length, cols = s.row < 0 ? 2 : m[0]!.length;
		switch (name) {
			case "enter": case "right":
				if (s.col + 1 < cols) s.col++;
				else if (s.row + 1 < rows) { s.row++; s.col = 0; }
				return;
			case "left": if (s.col > 0) s.col--; else if (s.row >= 0) { s.row--; s.col = s.row < 0 ? 1 : cols - 1; } return;
			case "up": if (s.row >= 0) { s.row--; if (s.row < 0) s.col = Math.min(s.col, 1); } return;
			case "down": if (s.row + 1 < rows) { s.row++; s.col = Math.min(s.col, m[0]!.length - 1); } return;
			case "clear": return this.quit();
		}
	}
	tapCell(row: number, col: number): void {
		const s = this.screen;
		if ((s.on !== "lists" && s.on !== "matrix") || this.menu || this.error || !this.commitCell()) return;
		s.col = col;
		s.row = s.on === "lists" ? Math.min(row, this.columnList(col).length) : row;
		this.changed();
	}

	// ─── programs ───────────────────────────────────────────────────────────

	private openProgram(name: string, line = 0): void {
		if (!/^[A-Zθ][A-Z0-9θ]*$/.test(name)) return fail("SYNTAX");
		if (!this.env.program(name)) this.env.s.programs.push({ name, lines: [[]] });
		this.menu = null; this.error = null; this.prompt = null; this.shift = null; this.locked = false;
		this.screen = { on: "program", name, line };
		this.ed = new LineEditor(this.env.program(name)!.lines[line] ?? []);
	}
	private lines(change: (lines: Row[]) => Row[]): void {
		if (this.screen.on !== "program") return;
		const program = this.env.program(this.screen.name)!;
		// A new list each time: what was read before is remembered by identity.
		program.lines = change([...program.lines]);
	}
	private saveLine(): void { if (this.screen.on === "program") { const { line } = this.screen, row = cloneRow(this.ed!.row); this.lines((all) => { all[line] = row; return all; }); } }
	private toLine(line: number, end = false): void { if (this.screen.on !== "program") return; const row = this.env.program(this.screen.name)!.lines[line]; if (!row) return; this.screen.line = line; this.ed = new LineEditor(row); if (!end) this.ed.home(); }
	private newLine(): void {
		if (this.screen.on !== "program") return;
		const { line } = this.screen, ed = this.ed!;
		const cut = ed.path.length ? ed.row.length : ed.i, [head, tail] = [cloneRow(ed.row.slice(0, cut)), cloneRow(ed.row.slice(cut))];
		this.lines((all) => { all.splice(line, 1, head, tail); return all; });
		this.toLine(line + 1);
	}
	private joinLines(): void {
		if (this.screen.on !== "program" || this.screen.line === 0) return;
		const { line } = this.screen, before = this.env.program(this.screen.name)!.lines[line - 1]!.length, row = cloneRow(this.ed!.row);
		this.lines((all) => { all.splice(line - 1, 2, [...all[line - 1]!, ...row]); return all; });
		this.toLine(line - 1);
		this.ed!.placeAt([], before);
	}
	private programKey(s: Screen & { on: "program" }, name: string): void {
		const ed = this.ed!, count = this.env.program(s.name)!.lines.length;
		if (name === "del" && ed.path.length === 0 && ed.i === ed.row.length && s.line + 1 < count) { const at = ed.i; this.toLine(s.line + 1); this.joinLines(); this.ed!.placeAt([], at); return; }
		if (this.lineKey(ed, name)) return;
		switch (name) {
			case "enter": return this.newLine();
			case "up": if (s.line > 0) this.toLine(s.line - 1); return;
			case "down": if (s.line + 1 < count) this.toLine(s.line + 1); return;
			case "page-up": return this.toLine(Math.max(0, s.line - 7));
			case "page-down": return this.toLine(Math.min(count - 1, s.line + 7));
			case "left": if (s.line > 0) this.toLine(s.line - 1, true); return;
			case "right": if (s.line + 1 < count) this.toLine(s.line + 1); return;
			case "clear": ed.clear(); this.saveLine(); return;
		}
	}
	tapLine(line: number): void { if (this.screen.on === "program" && !this.menu && !this.error) { this.toLine(line, true); this.changed(); } }
}

const ALPHA_KEY: Record<string, string> = Object.fromEntries(Object.entries(ALPHA).flatMap(([id, a]) => ("put" in a && typeof a.put[0] === "string" ? [[a.put[0], id]] : [])));
const DRAW_HELP: Record<string, string[]> = {
	"Line(": ["First point?", "Second point?"], "Circle(": ["Center?", "Point on the circle?"], Horizontal: ["Move, then ENTER"], Vertical: ["Move, then ENTER"], "Text(": ["Move, then type"], Pen: ["ENTER starts and stops the pen"], "Pt-On(": ["Move, then ENTER"], "Pt-Off(": ["Move, then ENTER"], "Pt-Change(": ["Move, then ENTER"],
};
const resultText = (r: { label: string; x: number; y: number }, short: (v: number) => string): string[] => [...(r.label ? [r.label] : []), ...(r.label.includes("=") ? [] : [`X=${short(r.x)}`, `Y=${short(r.y)}`])];
/** A setting as it is shown: 10 digits, which read back closely enough. */
const literalShort = (x: number): Row => [...formatReal(x, { notation: "Normal", fix: null })];
