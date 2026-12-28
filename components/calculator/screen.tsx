"use client";

import { useEffect, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { COLORS, PLOT_NAMES } from "@/lib/calculator/env";
import { showValue } from "@/lib/calculator/eval";
import type { Field } from "@/lib/calculator/forms";
import type { Calculator, Screen as Shown } from "@/lib/calculator/machine";
import { itemKey } from "@/lib/calculator/menus";
import { rowText, type Row } from "@/lib/calculator/parse";
import { GraphCanvas } from "./graph-canvas";
import { RowView, type Typing } from "./row-view";

/** What the calculator's screen shows, one part per kind of screen. */

type On<K extends Shown["on"]> = Shown & { on: K };
const cursorMark = (calc: Calculator) => (calc.shift === "second" ? "↑" : calc.shift === "alpha" ? "A" : "");
const typingIn = (calc: Calculator, ed: Typing["ed"] | null): Typing | undefined => (ed ? { ed, mark: cursorMark(calc), onPlace: (path, i) => calc.placeCursor(path, i) } : undefined);

/** Keep what was just typed or picked in view. */
function useKeepInView(calc: Calculator, selector: string) {
	const ref = useRef<HTMLDivElement>(null);
	const { version } = calc;
	useLayoutEffect(() => {
		const box = ref.current, el = box?.querySelector<HTMLElement>(selector);
		if (!box) return;
		if (!el) return;
		const a = box.getBoundingClientRect(), b = el.getBoundingClientRect();
		if (b.top < a.top) box.scrollTop -= a.top - b.top + 4;
		else if (b.bottom > a.bottom) box.scrollTop += b.bottom - a.bottom + 4;
	}, [version, selector]);
	return ref;
}

export function Screen({ calc }: { calc: Calculator }) {
	if (calc.asleep) return <div className="ti-screen off" role="img" aria-label="The calculator is off. Press on." />;
	return (
		<div className="ti-screen" data-testid="calculator-screen">
			<div className="ti-status"><span>{calc.status}</span>{calc.busy ? <i role="img" aria-label="Working" /> : null}</div>
			<Body calc={calc} />
		</div>
	);
}

function Body({ calc }: { calc: Calculator }) {
	const { screen } = calc, split = calc.env.s.mode.screen;
	if (calc.error) return <div className="ti-body"><ErrorView calc={calc} /></div>;
	if (calc.menu && calc.tabs.length) return <div className="ti-body"><MenuView calc={calc} /></div>;
	if (split !== "Full" && screen.on !== "form" && screen.on !== "program") {
		const graph = <GraphView calc={calc} />;
		if (split === "Graph-Table" && (screen.on === "graph" || screen.on === "table")) return <div className="ti-body side"><div className="ti-split">{graph}</div><div className="ti-split"><TableView calc={calc} s={screen.on === "table" ? screen : { on: "table", row: 0, col: -1 }} narrow /></div></div>;
		if (split === "Horizontal") return <div className="ti-body over"><div className="ti-split">{graph}</div><div className="ti-split">{screen.on === "graph" ? <HomeView calc={calc} still /> : <Main calc={calc} short />}</div></div>;
	}
	return <div className="ti-body"><Main calc={calc} /></div>;
}
function Main({ calc, short }: { calc: Calculator; short?: boolean }): ReactNode {
	const { screen } = calc;
	if (calc.prompt && screen.on !== "home") return <PromptView calc={calc} />;
	switch (screen.on) {
		case "home": return <HomeView calc={calc} />;
		case "form": return <FormView calc={calc} s={screen} />;
		case "yedit": return <YView calc={calc} s={screen} />;
		case "graph": return <GraphView calc={calc} />;
		case "table": return <TableView calc={calc} s={screen} rows={short ? 3 : undefined} />;
		case "lists": return <ListsView calc={calc} s={screen} rows={short ? 2 : undefined} />;
		case "matrix": return <MatrixView calc={calc} s={screen} rows={short ? 2 : undefined} />;
		case "program": return <ProgramView calc={calc} s={screen} />;
	}
}

// ─── home ───────────────────────────────────────────────────────────────────

function HomeView({ calc, still }: { calc: Calculator; still?: boolean }) {
	const ref = useRef<HTMLDivElement>(null);
	const { version, back } = calc;
	useLayoutEffect(() => {
		const box = ref.current;
		if (!box) return;
		const picked = box.querySelector<HTMLElement>(".picked");
		if (picked) picked.scrollIntoView({ block: "nearest" }); else box.scrollTop = box.scrollHeight;
	}, [version]);
	const { asking, prompt } = calc;
	const line = prompt ? <>{prompt.label}<RowView row={prompt.ed.row} typing={typingIn(calc, prompt.ed)} /></>
		: asking?.io === "input" ? <><RowView row={asking.prompt} /><RowView row={calc.line.row} typing={typingIn(calc, calc.line)} /></>
		: calc.busy || asking ? null
		: <RowView row={calc.line.row} typing={back || still ? undefined : typingIn(calc, calc.line)} />;
	return (
		<div className="ti-scroll" ref={ref} aria-live="polite" data-testid="calculator-home">
			{calc.items.map((item, i) => {
				if (item.k === "text") return <div key={i} className={`ti-line${item.right ? " right" : ""}`}><RowView row={item.row} /></div>;
				if (item.k === "report") return <div key={i} className="ti-report"><b>{item.title}</b>{item.lines.map((l, j) => <div key={j} className="ti-line">{l}</div>)}</div>;
				const on = (part: "row" | "out") => (back?.item === i && back.part === part ? " picked" : "");
				return (
					<div key={i}>
						<div className={`ti-line tap${on("row")}`} onClick={() => calc.tapHistory(i, "row")}><RowView row={item.row} /></div>
						{item.out && <div className={`ti-line right tap${on("out")}`} data-testid="calculator-answer" onClick={() => calc.tapHistory(i, "out")}><RowView row={item.out} /></div>}
					</div>
				);
			})}
			<div className={`ti-line${calc.items.length ? " rule" : ""}`}>{line}</div>
			{calc.placed.map((p) => <span key={`${p.line}-${p.column}`} className="ti-placed" style={{ top: `calc(4 * var(--u) + ${(p.line - 1) * 1.1}em)`, left: `calc(6 * var(--u) + ${(p.column - 1) * 0.6}em)` }}>{rowText(p.row)}</span>)}
		</div>
	);
}
function PromptView({ calc }: { calc: Calculator }) {
	const p = calc.prompt!;
	return <div className="ti-scroll"><div className="ti-line">{p.label}<RowView row={p.ed.row} typing={typingIn(calc, p.ed)} /></div></div>;
}

// ─── errors and menus ───────────────────────────────────────────────────────

function ErrorView({ calc }: { calc: Calculator }) {
	const e = calc.error!;
	const choice = (i: number, label: string) => <button type="button" className="ti-item" aria-selected={e.at === i} role="option" onClick={() => calc.tapError(i)}><b>{i + 1}:</b>{label}</button>;
	return <div className="ti-error" role="alert"><b>ERROR: {e.code}</b>{choice(0, "Quit")}{e.goto && choice(1, "Goto")}<p>{e.help}</p></div>;
}
function MenuView({ calc }: { calc: Calculator }) {
	const { menu, tabs } = calc, tab = tabs[menu!.tab]!;
	const ref = useKeepInView(calc, '.ti-item[aria-selected="true"]');
	const strip = useRef<HTMLDivElement>(null);
	const at = menu!.tab;
	useEffect(() => { strip.current?.children[at]?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [at]);
	return (
		<>
			<div className="ti-tabs" role="tablist" ref={strip}>{tabs.map((t, i) => <button key={i} type="button" role="tab" aria-selected={i === at} onClick={() => calc.tapTab(i)}>{t.title}</button>)}</div>
			<div className="ti-scroll ti-items" role="listbox" ref={ref}>
				{tab.items.map((item, i) => <button key={i} type="button" className="ti-item" role="option" aria-selected={i === menu!.at} onClick={() => calc.tapItem(i)}><b>{menu!.id === "catalog" ? (i === menu!.at ? "▸" : " ") : `${itemKey(i)}:`}</b>{item.swatch && <span className="ti-swatch" style={{ background: item.swatch }} />}{item.label}</button>)}
			</div>
		</>
	);
}

// ─── settings, wizards, tests ───────────────────────────────────────────────

function FormView({ calc, s }: { calc: Calculator; s: On<"form"> }) {
	const { form } = s, ref = useKeepInView(calc, ".ti-field.on");
	return (
		<>
			<div className="ti-title">{form.title}</div>
			<div className="ti-scroll" ref={ref}>{form.fields.map((f, i) => <FieldView key={i} calc={calc} f={f} i={i} on={i === form.at} />)}</div>
		</>
	);
}
function FieldView({ calc, f, i, on }: { calc: Calculator; f: Field; i: number; on: boolean }) {
	const label = f.label ? <span>{f.label}{/[=:?]$/.test(f.label) ? "" : f.k === "row" ? "=" : f.k === "pick" ? ":" : ""}</span> : null;
	if (f.k === "note") return <div className="ti-field" style={{ cursor: "default" }}>{f.label}</div>;
	if (f.k === "button") return <div className={`ti-field${on ? " on" : ""}`}><button type="button" className="ti-go" onClick={() => calc.tapField(i)}>{f.label}</button></div>;
	if (f.k === "row") return <div className={`ti-field${on ? " on" : ""}`} onPointerDown={() => { if (!on) calc.tapField(i); }}>{label}<span><RowView row={f.ed.row} typing={on ? typingIn(calc, f.ed) : undefined} /></span></div>;
	return (
		<div className={`ti-field${on ? " on" : ""}`}>
			{label}
			{f.options.map((option, o) => f.swatches
				? <button key={o} type="button" className={`dot${o === f.at ? " at" : ""}${o === f.hover ? " hover opt" : ""}`} style={{ background: f.swatches[o] }} aria-label={option} aria-pressed={o === f.at} onClick={() => calc.tapField(i, o)} />
				: <button key={o} type="button" className={`opt${o === f.at ? " at" : ""}${o === f.hover ? " hover" : ""}`} aria-pressed={o === f.at} onClick={() => calc.tapField(i, o)}>{option}</button>)}
		</div>
	);
}

// ─── Y= ─────────────────────────────────────────────────────────────────────

function YView({ calc, s }: { calc: Calculator; s: On<"yedit"> }) {
	const { env } = calc, ref = useKeepInView(calc, ".ti-y.on");
	return (
		<>
			<div className="ti-plots">{PLOT_NAMES.map((name, i) => <button key={name} type="button" className={`${env.s.plots[i]!.on ? "on" : ""}${s.at === -1 - i ? " hot" : ""}`} aria-pressed={env.s.plots[i]!.on} onClick={() => calc.tapY(-1 - i, "on")}>{name}</button>)}</div>
			<div className="ti-scroll" style={{ paddingLeft: 0, paddingRight: 0 }} ref={ref}>
				{calc.yRows.map((row, i) => {
					const here = s.at === i, eq = row.kind === "eq" ? env.s.eqs[row.name] : undefined, on = eq?.on && eq.row.length > 0;
					return (
						<div key={row.label} className={`ti-y${here ? " on" : ""}`} onPointerDown={() => { if (!here || s.part !== "eq") calc.tapY(i, "eq"); }}>
							{eq
								? <button type="button" aria-label={`Colour and line of ${row.name}`} className={`style${here && s.part === "style" ? " hot" : ""}`} style={{ background: COLORS[eq.color]![1] }} onPointerDown={(e) => e.stopPropagation()} onClick={() => calc.tapY(i, "style")} />
								: <span className="style" />}
							<span className="name">{row.label.slice(0, -1)}{eq
								? <button type="button" aria-label={`Graph ${row.name}`} aria-pressed={eq.on} style={on ? { background: "#111", color: "#fff" } : undefined} className={here && s.part === "on" ? "hot" : undefined} onPointerDown={(e) => e.stopPropagation()} onClick={() => calc.tapY(i, "on")}>=</button>
								: "="}</span>
							<span><RowView row={here && calc.ed ? calc.ed.row : calc.yRow(row)} typing={here && s.part === "eq" ? typingIn(calc, calc.ed) : undefined} /></span>
						</div>
					);
				})}
			</div>
		</>
	);
}

// ─── graph ──────────────────────────────────────────────────────────────────

function GraphView({ calc }: { calc: Calculator }) {
	const { top, prompt, bottom, entry } = calc.readout, { border } = calc.env.s.sys;
	// BorderColor 1–4: the CE's four frame shades.
	const frame: CSSProperties | undefined = border ? { border: `calc(3 * var(--u)) solid ${["#c4c7cc", "#cfe6f5", "#d6ead9", "#fff"][border - 1] ?? "#c4c7cc"}` } : undefined;
	return (
		<div className="ti-graph" style={frame}>
			<GraphCanvas calc={calc} />
			{top && <div className="ti-over top">{top}</div>}
			{(prompt || bottom.length > 0 || entry) && <div className="ti-over bottom" data-testid="calculator-readout">{prompt && <span className="ask">{prompt}</span>}{entry ? <span>{bottom[0]}<RowView row={entry.row} typing={{ ed: entry, mark: cursorMark(calc) }} /></span> : bottom.map((t, i) => <span key={i}>{t}</span>)}</div>}
		</div>
	);
}

// ─── table, lists, matrices ─────────────────────────────────────────────────

/** A window of rows and columns that follows the cursor. */
function useWindow(at: number, size: number, floor = -Infinity): number {
	const first = useRef(at === -1 ? 0 : at);
	if (at < first.current) first.current = at;
	if (at >= first.current + size) first.current = at - size + 1;
	first.current = Math.max(floor, first.current);
	return first.current;
}
/** Dragging a table scrolls it by moving the cursor. */
function useDrag(calc: Calculator) {
	const from = useRef<number | null>(null), moved = useRef(false), wheel = useRef(0);
	return {
		onPointerDown: (e: React.PointerEvent) => { from.current = e.clientY; moved.current = false; },
		// Letting go after a drag is not a tap on the cell under the finger.
		onClickCapture: (e: React.MouseEvent) => { if (moved.current) e.stopPropagation(); },
		onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
			if (from.current === null || !e.buttons) return;
			const step = 18, by = Math.trunc((from.current - e.clientY) / step);
			if (!by) return;
			from.current -= by * step;
			moved.current = true;
			for (let i = 0; i < Math.abs(by); i++) calc.press(by > 0 ? "down" : "up");
		},
		onPointerUp: () => { from.current = null; },
		onWheel: (e: React.WheelEvent) => {
			wheel.current += e.deltaY;
			const by = Math.trunc(wheel.current / 40);
			wheel.current -= by * 40;
			for (let i = 0; i < Math.min(8, Math.abs(by)); i++) calc.press(by > 0 ? "down" : "up");
		},
	};
}
function TableView({ calc, s, rows = 8, narrow }: { calc: Calculator; s: { on: "table"; row: number; col: number }; rows?: number; narrow?: boolean }) {
	const names = calc.tableNames, drag = useDrag(calc), ask = calc.env.s.tableAsk;
	const first = useWindow(s.row, rows, ask.x ? 0 : undefined), shown = narrow ? 1 : 4;
	const col = useWindow(Math.max(1, s.col), shown, 1);
	const cols = [0, ...names.map((_, i) => i + 1).slice(col - 1, col - 1 + shown)];
	const letter = { Function: "X", Parametric: "T", Polar: "θ", Seq: "n" }[calc.env.s.mode.graph];
	const text = (row: number, c: number) => {
		const x = calc.tableX(row);
		if (x === null) return "";
		if (c > 0 && ask.y && !(row === s.row && c === s.col)) return "";
		const v = calc.tableValue(row, c);
		return v === null ? "" : Number.isFinite(v) ? calc.format(v, narrow ? 4 : 5) : "ERROR";
	};
	const full = s.col < 0 ? null : calc.tableValue(s.row, s.col);
	return (
		<>
			<div className="ti-table" {...drag} style={{ gridTemplateColumns: `repeat(${cols.length}, minmax(0, 1fr))` }}>
				{cols.map((c) => <div key={c} className="head">{c === 0 ? letter : names[c - 1]}</div>)}
				{Array.from({ length: rows }, (_, i) => first + i).flatMap((row) => cols.map((c) => <div key={`${row}/${c}`} className={row === s.row && c === s.col ? "at" : undefined} onClick={() => calc.tapTable(row, c)}>{text(row, c)}</div>))}
			</div>
			{!narrow && <div className="ti-foot" data-testid="calculator-foot">{s.col === 0 ? letter : names[s.col - 1]}={calc.ed ? <RowView row={calc.ed.row} typing={typingIn(calc, calc.ed)} /> : full === null ? "" : Number.isFinite(full) ? calc.format(full) : "ERROR"}</div>}
		</>
	);
}
const short = (calc: Calculator, row: Row) => { const text = rowText(row), n = Number(text.replaceAll("⁻", "-").replace("ᴇ", "e")); return text.length > 7 && Number.isFinite(n) ? calc.format(n, 5) : text; };
function ListsView({ calc, s, rows = 7 }: { calc: Calculator; s: On<"lists">; rows?: number }) {
	const names = calc.env.s.editorLists, drag = useDrag(calc), first = useWindow(Math.max(0, s.row), rows, 0), left = useWindow(s.col, 4, 0);
	const cols = names.map((_, i) => i).slice(left, left + 4), list = calc.columnList(s.col), value = s.row >= 0 ? list[s.row] : undefined;
	const name = names[s.col]!;
	return (
		<>
			<div className="ti-table" {...drag} style={{ gridTemplateColumns: `repeat(${cols.length}, minmax(0, 1fr))` }}>
				{cols.map((c) => <div key={c} className={`head${s.row < 0 && c === s.col ? " at" : ""}`} onClick={() => calc.tapCell(-1, c)}>{names[c]}</div>)}
				{Array.from({ length: rows }, (_, i) => first + i).flatMap((row) => cols.map((c) => {
					const column = calc.columnList(c), at = row === s.row && c === s.col;
					return <div key={`${row}/${c}`} className={at ? "at" : undefined} onClick={() => calc.tapCell(row, c)}>{row < column.length ? short(calc, showValue(calc.env, column[row]!)) : row === column.length ? "------" : ""}</div>;
				}))}
			</div>
			<div className="ti-foot" data-testid="calculator-foot">{calc.prompt ? null : s.row < 0 ? `${name}=` : `${name}(${s.row + 1})=`}{calc.ed ? <RowView row={calc.ed.row} typing={typingIn(calc, calc.ed)} /> : value !== undefined ? <RowView row={showValue(calc.env, value)} /> : s.row < 0 && list.length ? <span style={{ whiteSpace: "nowrap" }}><RowView row={showValue(calc.env, list.slice(0, 8), ",")} /></span> : null}</div>
		</>
	);
}
function MatrixView({ calc, s, rows = 6 }: { calc: Calculator; s: On<"matrix">; rows?: number }) {
	const m = calc.env.s.mats[s.name]!, width = m[0]!.length, drag = useDrag(calc);
	const first = useWindow(Math.max(0, s.row), rows, 0), left = useWindow(s.row < 0 ? 0 : s.col, 4, 0);
	const cols = m[0]!.map((_, i) => i).slice(left, left + 4);
	const size = (c: number, n: number) => { const at = s.row < 0 && s.col === c; return <button type="button" className={`opt${at ? " at" : ""}`} aria-label={c ? "Columns" : "Rows"} onClick={() => calc.tapCell(-1, c)}>{at && calc.ed ? rowText(calc.ed.row) || "_" : n}</button>; };
	const value = s.row < 0 ? undefined : m[s.row]?.[s.col];
	return (
		<>
			<div className="ti-field" style={{ flex: "none", cursor: "default" }}>MATRIX{s.name} {size(0, m.length)}×{size(1, width)}</div>
			<div className="ti-table" {...drag} style={{ gridTemplateColumns: `repeat(${cols.length}, minmax(0, 1fr))` }}>
				{m.slice(first, first + rows).flatMap((line, i) => cols.map((c) => <div key={`${first + i}/${c}`} className={first + i === s.row && c === s.col ? "at" : undefined} onClick={() => calc.tapCell(first + i, c)}>{calc.format(line[c]!, 5)}</div>))}
			</div>
			<div className="ti-foot" data-testid="calculator-foot">{s.row < 0 ? (s.col ? "Columns=" : "Rows=") : `${s.name}(${s.row + 1},${s.col + 1})=`}{calc.ed ? <RowView row={calc.ed.row} typing={typingIn(calc, calc.ed)} /> : value === undefined ? (s.col ? width : m.length) : calc.format(value)}</div>
		</>
	);
}

// ─── programs ───────────────────────────────────────────────────────────────

function ProgramView({ calc, s }: { calc: Calculator; s: On<"program"> }) {
	const ref = useKeepInView(calc, ".at-line");
	return (
		<>
			<div className="ti-title">PROGRAM:{s.name}</div>
			<div className="ti-scroll" ref={ref}>
				{calc.env.program(s.name)!.lines.map((row, i) => <div key={i} className={`ti-line${i === s.line ? " at-line" : ""}`} onPointerDown={() => { if (i !== s.line) calc.tapLine(i); }}>:<RowView row={i === s.line && calc.ed ? calc.ed.row : row} typing={i === s.line ? typingIn(calc, calc.ed) : undefined} /></div>)}
			</div>
		</>
	);
}
