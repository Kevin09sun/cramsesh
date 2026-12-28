/** The calculator used the way a person does: one key after another. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { COMMAND_TOKENS } from "../lib/calculator/commands.ts";
import { KEYS } from "../lib/calculator/keys.ts";
import { Calculator } from "../lib/calculator/machine.ts";
import { MENU_IDS, menuTabs } from "../lib/calculator/menus.ts";
import { rowText, type Row } from "../lib/calculator/parse.ts";
import { TESTS, WIZARDS } from "../lib/calculator/forms.ts";
import { tokens } from "./calculator-math.test.ts";

const make = () => { const waiting: (() => void)[] = []; const c = new Calculator((run) => { waiting.push(run); }); return Object.assign(c, { drain: (n = 100_000) => { while (waiting.length && n-- > 0) waiting.shift()!(); } }); };
type C = ReturnType<typeof make>;
/** "2nd sin 1 enter": key names, separated by spaces. */
const press = (c: C, keys: string) => { for (const k of keys.split(" ")) c.press(k); c.drain(); };
const pick = (c: C, label: string) => {
	for (const [t, tab] of c.tabs.entries()) { const i = tab.items.findIndex((x) => x.label === label || x.label === `${label}…`); if (i >= 0) { c.tapTab(t); c.tapItem(i); c.drain(); return; } }
	assert.fail(`no menu item ${label}`);
};
const last = (c: C): string => { const item = c.items.at(-1); return c.error ? `ERR:${c.error.code}` : !item ? "" : item.k === "entry" ? rowText(item.out ?? []) : item.k === "text" ? rowText(item.row) : [item.title, ...item.lines].join("|"); };
const lists = (c: C, l1: number[], l2: number[] = []) => { c.env.s.lists.L1 = l1; c.env.s.lists.L2 = l2; };
const setForm = (c: C, values: Record<string, string>) => {
	assert.equal(c.screen.on, "form");
	if (c.screen.on !== "form") return;
	for (const [label, text] of Object.entries(values)) {
		const i = c.screen.form.fields.findIndex((f) => f.label === label);
		assert.ok(i >= 0, `no field ${label} in ${c.screen.form.fields.map((f) => f.label)}`);
		const f = c.screen.form.fields[i]!;
		if (f.k === "pick") c.tapField(i, f.options.indexOf(text));
		else { c.tapField(i); if (f.k === "row" && !f.ed.empty) c.press("clear"); c.act({ put: tokens(text) }); }
	}
};
const button = (c: C, label: string) => { if (c.screen.on !== "form") return assert.fail(); c.tapField(c.screen.form.fields.findIndex((f) => f.k === "button" && f.label === label)); c.drain(); };

describe("calculator home screen", () => {
	it("types, answers and carries on from the last answer", () => {
		const c = make();
		press(c, "2 + 3 enter"); assert.equal(last(c), "5");
		press(c, "× 4 enter"); assert.equal(last(c), "20");
		press(c, "enter"); assert.equal(last(c), "80");
		press(c, "2nd neg ÷ 8 enter"); assert.equal(last(c), "10");
		press(c, "1 2 sto alpha math enter alpha math sq enter"); assert.equal(last(c), "144");
		press(c, "2nd enter"); assert.equal(rowText(c.line.row), "A²");
	});
	it("builds stacked fractions, powers and roots", () => {
		const c = make();
		press(c, "1 alpha x 2 right + 1 alpha x 3 enter"); assert.equal(last(c), "5/6");
		press(c, "2 ^ 3 right + 1 enter"); assert.equal(last(c), "9");
		press(c, "2nd sq 1 6 right + 1 enter"); assert.equal(last(c), "5");
		press(c, "2nd ln 0 right enter"); assert.equal(last(c), "1");
		press(c, "alpha x 1 down 4 enter"); assert.equal(last(c), "1/4");
	});
	it("types over, inserts and deletes", () => {
		const c = make();
		press(c, "1 2 3 left left 9 enter"); assert.equal(last(c), "193");
		press(c, "1 2 3 left left 2nd del 9 enter"); assert.equal(last(c), "1923");
		press(c, "1 2 3 left del enter"); assert.equal(last(c), "12");
	});
	it("reports mistakes and goes to them", () => {
		const c = make();
		press(c, "5 ÷ 0 enter"); assert.equal(last(c), "ERR:DIVIDE BY 0");
		press(c, "2"); assert.equal(rowText(c.line.row), "5/0");
		press(c, "clear 5 + enter"); assert.equal(last(c), "ERR:SYNTAX");
		press(c, "down enter"); assert.equal(rowText(c.line.row), "5+");
	});
	it("looks back through the history", () => {
		const c = make();
		press(c, "7 × 6 enter up enter + 1 enter"); assert.equal(last(c), "43");
		press(c, "up up up up enter enter"); assert.equal(last(c), "42");
	});
	it("takes a computer keyboard", () => {
		const c = make();
		for (const k of "sqrt(16)+sin(0)-3") c.type(k); c.type("Enter"); assert.equal(rowText(c.items.at(-1)!.k === "entry" ? (c.items.at(-1) as { row: Row }).row : []), "√(16)+sin(0)−3");
		for (const k of "-5+2") c.type(k); c.type("Enter"); assert.equal(last(c), "⁻3");
		for (const k of "2pi") c.type(k); c.type("Enter"); assert.equal(last(c), "6.283185307");
	});
	it("saves and comes back the same", () => {
		const c = make();
		press(c, "9 sto alpha math enter y= x sq 2nd mode 4 2"); lists(c, [1, 2]);
		const d = make(); d.load(c.save());
		assert.equal(rowText(d.line.row), "42"); assert.equal(d.env.s.vars.A, 9); assert.equal(rowText(d.env.s.eqs.Y1!.row), "X²"); assert.deepEqual(d.env.s.lists.L1, [1, 2]);
		d.load("nonsense"); assert.equal(d.env.s.vars.A, 9);
	});
});

describe("calculator graphs", () => {
	const parabola = () => { const c = make(); press(c, "y= x sq − 4 graph"); return c; };
	it("draws, traces and jumps to a typed x", () => {
		const c = parabola();
		assert.equal(c.screen.on, "graph"); assert.equal(c.picture().curves.length, 1);
		press(c, "trace"); assert.deepEqual(c.readout.bottom, ["X=0", "Y=⁻4"]);
		press(c, "3 enter"); assert.deepEqual(c.readout.bottom, ["X=3", "Y=5"]);
	});
	it("finds zeros, turning points, slopes and areas", () => {
		const calc = (op: string, keys: string) => { const c = parabola(); press(c, "2nd trace"); pick(c, op); press(c, keys); return c.error ? c.error.code : c.readout.bottom.join(" "); };
		assert.equal(calc("zero", "0 enter 5 enter 1 enter"), "Zero X=2 Y=0");
		assert.equal(calc("minimum", "neg 3 enter 3 enter 1 enter"), "Minimum X=0 Y=⁻4");
		assert.equal(calc("value", "5 enter"), "X=5 Y=21");
		assert.equal(calc("dy/dx", "3 enter"), "dy/dx=6");
		assert.equal(calc("∫f(x)dx", "0 enter 3 enter"), "∫f(x)dx=⁻3");
		assert.equal(calc("zero", "5 enter 1 enter"), "BOUND");
		assert.equal(calc("zero", "3 enter 5 enter 4 enter"), "NO SIGN CHANGE");
	});
	it("finds where two curves cross", () => {
		const c = make(); press(c, "y= x sq down x + 2 graph 2nd trace"); pick(c, "intersect"); press(c, "enter enter 3 enter");
		assert.equal(c.readout.bottom.join(" "), "Intersection X=2 Y=4");
	});
	it("leaves a gap at an asymptote but not on a steep curve", () => {
		const c = make(); press(c, "y= 1 ÷ x graph"); assert.equal(c.picture().curves[0]!.runs.length, 2);
		const d = make(); press(d, "y= x ^ 3 right × 9 graph"); assert.equal(d.picture().curves[0]!.runs.length, 1);
		const e = make(); press(e, "y= tan x ) graph"); assert.ok(e.picture().curves[0]!.runs.length >= 6);
	});
	it("opens the right place after a graph mistake", () => {
		const c = make(); press(c, "y= x + graph"); assert.equal(c.error?.code, "SYNTAX");
		press(c, "2"); c.quit(); press(c, "y= clear window"); setForm(c, { Xmin: "20" }); press(c, "graph"); assert.equal(c.error?.code, "WINDOW RANGE");
	});
	it("zooms", () => {
		const c = parabola(); press(c, "zoom"); pick(c, "ZDecimal"); assert.equal(c.env.s.sys.Xmin, -6.6); assert.equal(c.env.s.sys.Ymax, 4.1);
		press(c, "zoom"); pick(c, "ZStandard"); press(c, "zoom"); pick(c, "Zoom In"); press(c, "enter"); assert.equal(c.env.s.sys.Xmax, 2.5);
		press(c, "zoom"); pick(c, "ZSquare"); assert.ok(Math.abs(c.env.sys("ΔX") - c.env.sys("ΔY")) < 1e-9);
	});
	it("handles parametric, polar and sequence graphs", () => {
		const c = make(); c.env.s.mode.graph = "Parametric"; press(c, "y= cos x ) down sin x ) graph trace"); assert.deepEqual(c.readout.bottom, ["T=0", "X=1", "Y=0"]);
		const d = make(); d.env.s.mode.graph = "Polar"; press(d, "y= 2 graph trace"); assert.deepEqual(d.readout.bottom, ["R=2", "θ=0"]);
		const e = make(); e.env.s.mode.graph = "Seq"; press(e, "y= down 2 2nd 7 ( x − 1 ) down 3 enter"); press(e, "graph trace right right"); assert.deepEqual(e.readout.bottom, ["n=3", "Y=12"]);
	});
	it("fills a table", () => {
		const c = parabola(); press(c, "2nd graph"); assert.deepEqual([0, 1, 2, 3].map((r) => c.tableValue(r, 1)), [-4, -3, 0, 5]);
		press(c, "2nd window"); setForm(c, { TblStart: "10", "ΔTbl": ".5" }); press(c, "2nd graph"); assert.equal(c.tableX(2), 11);
		press(c, "2nd window"); setForm(c, { Indpnt: "Ask" }); press(c, "2nd graph 7 enter"); assert.equal(c.tableValue(0, 1), 45);
	});
});

describe("calculator statistics", () => {
	it("edits lists", () => {
		const c = make(); press(c, "stat 1 5 enter 7 enter 9 enter right 1 enter"); assert.deepEqual(c.env.s.lists.L1, [5, 7, 9]); assert.deepEqual(c.env.s.lists.L2, [1]);
		press(c, "left up del"); assert.deepEqual(c.env.s.lists.L1, [7, 9]);
		press(c, "up clear"); assert.deepEqual(c.env.s.lists.L1, []);
	});
	it("gives 1-Var Stats and regressions", () => {
		const c = make(); lists(c, [1, 2, 3, 4, 5], [2, 4, 5, 4, 5]);
		press(c, "stat right 1"); button(c, "Calculate");
		assert.equal(last(c), "1-Var Stats|x̄=3|Σx=15|Σx²=55|Sx=1.58113883|σx=1.414213562|n=5|minX=1|Q₁=1.5|Med=3|Q₃=4.5|maxX=5");
		press(c, "stat right 4"); setForm(c, { "Store RegEQ": "Y1" }); button(c, "Calculate");
		assert.equal(last(c), "LinReg(ax+b)|y=ax+b|a=.6|b=2.2|r²=.6|r=.7745966692"); assert.equal(rowText(c.env.s.eqs.Y1!.row), ".6X+2.2");
	});
	it("fits every kind of curve to data made from it", () => {
		const xs = [1, 2, 3, 4, 5, 6, 7, 8], made: Record<string, [(x: number) => number, number[]]> = {
			"LinReg(a+bx)": [(x) => 3 + 2 * x, [3, 2]], QuadReg: [(x) => 2 * x * x - 3 * x + 1, [2, -3, 1]], CubicReg: [(x) => x ** 3 - 2 * x + 5, [1, 0, -2, 5]], QuartReg: [(x) => x ** 4 - x ** 2 + 2, [1, 0, -1, 0, 2]],
			LnReg: [(x) => 2 + 3 * Math.log(x), [2, 3]], ExpReg: [(x) => 3 * 1.5 ** x, [3, 1.5]], PwrReg: [(x) => 2 * x ** 1.5, [2, 1.5]], Logistic: [(x) => 50 / (1 + 20 * Math.exp(-0.9 * x)), [20, 0.9, 50]], SinReg: [(x) => 3 * Math.sin(0.8 * x + 0.5) + 4, [3, 0.8, 0.5, 4]], "Med-Med": [(x) => 2 * x + 1, [2, 1]],
		};
		for (const [kind, [f, coef]] of Object.entries(made)) {
			const c = make(); lists(c, xs, xs.map(f)); c.line.set([kind]); press(c, "enter");
			const got = coef.map((_, i) => c.env.s.sys[`stat§${"abcde"[i]}`]!);
			coef.forEach((v, i) => assert.ok(Math.abs(got[i]! - v) < 1e-6, `${kind}: ${got} for ${coef} ${c.error?.code}`));
		}
	});
	it("runs the tests from their forms", () => {
		const run = (name: string, values: Record<string, string>, l1: number[] = [], l2: number[] = []) => { const c = make(); lists(c, l1, l2); press(c, "stat right right"); pick(c, name); setForm(c, values); button(c, "Calculate"); return last(c); };
		assert.match(run("T-Test", { Inpt: "Stats", "μ₀": "100", "x̄": "105", Sx: "10", n: "25", "μ": ">μ₀" }), /^T-Test\|μ>100\|t=2\.5\|p=\.0098270876\|df=24/);
		assert.match(run("1-PropZInt", { x: "60", n: "100" }), /^1-PropZInt\|\(\.50398\d+,\.69601\d+\)\|p̂=\.6\|n=100$/);
		assert.match(run("Z-Test", { "μ₀": "0", "σ": "1" }, [1, 2, 3]), /z=3\.464101615/);
		assert.match(run("2-SampTTest", {}, [1, 2, 3, 4], [2, 3, 4, 6]), /^2-SampTTest\|μ₁≠μ₂\|t=⁻1\.16774/);
		assert.match(run("χ²GOF-Test", { df: "2" }, [10, 20, 30], [20, 20, 20]), /χ²=10\|p=\.0067379/);
		assert.match(run("LinRegTTest", {}, [1, 2, 3, 4, 5], [2, 4, 5, 4, 5]), /t=2\.121320344\|p=\.1240270627\|df=3/);
	});
	it("asks for distribution values and pastes them", () => {
		const c = make(); press(c, "2nd vars 2"); setForm(c, { lower: "90", upper: "110", "μ": "100", "σ": "15" }); button(c, "Paste");
		assert.equal(rowText(c.line.row), "normalcdf(90,110,100,15)"); press(c, "enter"); assert.equal(last(c), ".4950149249");
	});
	it("draws stat plots", () => {
		const c = make(); lists(c, [1, 2, 3, 4, 20], [2, 4, 5, 4, 5]);
		for (const type of ["Scatter", "Line", "Histogram", "Box+outliers", "Box", "Normal prob"]) {
			press(c, "2nd y= 1"); setForm(c, { "": "On", Type: type }); press(c, "zoom"); pick(c, "ZoomStat");
			assert.equal(c.error, null, type); assert.equal(c.screen.on, "graph"); assert.equal(c.picture().plots.length, 1); press(c, "trace right"); assert.ok(c.readout.bottom[0], type);
		}
	});
});

describe("calculator programs", () => {
	const program = (c: C, lines: string[]) => { c.env.s.programs = [{ name: "P", lines: lines.map(programRow) }]; c.line.set(["prgm", "P"]); press(c, "enter"); };
	const WORDS = [...COMMAND_TOKENS].sort((a, b) => b.length - a.length);
	const programRow = (text: string): Row => { const row: Row = []; let quoted = false; while (text) { const w = quoted ? undefined : WORDS.find((x) => text.startsWith(x)); if (w) { row.push(w); text = text.slice(w.length).trimStart(); continue; } if (text[0] === "\"") quoted = !quoted; if (quoted || text[0] === "\"") { row.push(text[0]!); text = text.slice(1); continue; } const stop = Math.min(...[text.indexOf("\""), text.indexOf(":")].filter((i) => i >= 0).map((i) => i + (text[i] === ":" ? 1 : 0)), text.length); row.push(...tokens(text.slice(0, stop))); text = text.slice(stop); } return row; };
	const shown = (c: C) => c.items.filter((i) => i.k === "text").map((i) => rowText((i as { row: Row }).row)).join("|");
	it("loops, branches and prints", () => {
		const c = make(); program(c, ["0→S", "For(I,1,10)", "If I>5", "Then", "S+I→S", "Else", "S−1→S", "End", "End", "Disp \"SUM\",S"]); assert.equal(shown(c), "SUM|35|Done");
		const d = make(); program(d, ["0→N", "While N<3", "N+1→N", "End", "Repeat N=0", "N−1→N", "End", "Lbl A", "N+1→N", "If N<4:Goto A", "Disp N"]); assert.equal(shown(d), "4|Done");
	});
	it("asks for input, shows menus and waits", () => {
		const c = make(); program(c, ["Input \"R?\",R", "Prompt B", "Disp R×B", "Pause", "Menu(\"PICK\",\"ONE\",1,\"TWO\",2)", "Lbl 1:Disp \"A\":Stop", "Lbl 2:Disp \"B\""]);
		press(c, "6 enter 7 enter"); assert.match(shown(c), /42$/); assert.equal(c.asking?.io, "pause");
		press(c, "enter"); assert.equal(c.asking?.io, "menu"); press(c, "2"); assert.match(shown(c), /B\|Done$/);
	});
	it("stops an endless loop with ON and shows where a mistake is", () => {
		const c = make(); c.env.s.programs = [{ name: "P", lines: [["While", "1"], ["End"]] }]; c.line.set(["prgm", "P"]); c.press("enter"); c.drain(2); assert.ok(c.busy); c.press("on"); assert.equal(c.error?.code, "BREAK"); c.drain(5); assert.ok(!c.busy);
		const d = make(); program(d, ["1→A", "1÷0"]); assert.equal(d.error?.code, "DIVIDE BY 0"); press(d, "2"); assert.deepEqual([d.screen.on, (d.screen as { line: number }).line], ["program", 1]);
	});
	it("is written on the calculator itself", () => {
		const c = make(); press(c, "prgm right right 1 math ^ enter"); assert.equal(c.screen.on, "program");
		press(c, "prgm right 3"); press(c, "4 2 enter 5 2nd mode prgm 1 enter"); assert.equal(last(c), "42");
	});
});

describe("calculator saves", () => {
	it("opens whatever was kept, and keeps the good parts", () => {
		for (const text of ['{"v":1,"saved":{}}', '{"v":1}', '{"v":1,"saved":{},"items":[null,{"k":"entry"}],"entries":[3],"line":4}', "null", "nonsense"]) {
			const c = make(); assert.doesNotThrow(() => { c.load(text); press(c, "2 + 3 enter"); }, text); assert.equal(last(c), "5", text); assert.deepEqual([c.items.length, c.entries.length], [1, 1], text);
		}
		const a = make(); press(a, "6 × 7 enter"); const b = make(); b.load(a.save()); assert.equal(last(b), "42"); press(b, "+ 1 enter"); assert.equal(last(b), "43");
	});
	it("leaves rows with frequency 0 out of 2-Var Stats and limits SinReg", () => {
		const c = make(); Object.assign(c.env.s.lists, { L1: [1, 2, 99], L2: [3, 4, -99], L3: [1, 1, 0] });
		c.line.set(["2-Var Stats", "L1", ",", "L2", ",", "L3"]); c.press("enter"); c.drain(5);
		assert.match(last(c), /minX=1\|maxX=2\|minY=3\|maxY=4/);
		const d = make(); Object.assign(d.env.s.lists, { L1: [1, 2, 3, 4, 5], L2: [1, 3, 1, 3, 1] }); d.line.set(["SinReg", "9", "9", ",", "L1", ",", "L2"]); d.press("enter"); d.drain(5); assert.equal(d.error?.code, "DOMAIN");
	});
});

describe("every calculator key and menu item", () => {
	it("does something without breaking", () => {
		const screens = ["2nd mode", "y=", "graph", "trace", "2nd graph", "stat 1", "mode", "window", "2nd inv right right 1"];
		for (const start of screens) for (const shift of ["", "2nd ", "alpha "]) for (const key of KEYS) {
			const c = make(); press(c, start); assert.doesNotThrow(() => press(c, `${shift}${key.id} enter left right up down del clear 2nd mode 2nd mode`.replace("2nd 2nd", "2nd")), `${start} / ${shift}${key.id}`);
		}
	});
	it("opens and picks every menu item", () => {
		for (const id of MENU_IDS) { const probe = make(); probe.env.s.programs = [{ name: "P", lines: [[]] }]; menuTabs(probe.env, id).forEach((tab, t) => tab.items.forEach((item, i) => { const c = make(); c.env.s.programs = [{ name: "P", lines: [[]] }]; c.openMenu(id); c.tapTab(t); assert.doesNotThrow(() => { c.tapItem(i); c.drain(50); c.press("enter"); c.drain(50); }, `${id} ${item.label}`); })); }
	});
	it("knows every wizard and test it offers", () => {
		const items = MENU_IDS.flatMap((id) => menuTabs(make().env, id).flatMap((t) => t.items)).map((i) => i.act);
		for (const a of items) if ("do" in a) { if (a.do === "wizard") assert.ok(WIZARDS[a.with!], a.with); if (a.do === "test") assert.ok(TESTS[a.with!], a.with); }
	});
});
