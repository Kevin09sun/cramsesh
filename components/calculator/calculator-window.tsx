"use client";

import "./calculator.css";
import { XIcon } from "lucide-react";
import { Component, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { teaserText } from "@/components/question-dock";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Calculator } from "@/lib/calculator/machine";
import { Desmos } from "./desmos";
import { Ti84 } from "./ti84";

/** The calculator's window: it floats over the lesson on a computer and fills
 *  the screen on a phone, with the problem kept on one line above it. */

const WORK = "lh:calculator", PLACE = "lh:calculator-window";
const TABS = [["ti84", "TI-84"], ["graphing", "Desmos Graphing"], ["scientific", "Desmos Scientific"]] as const;
type TabId = (typeof TABS)[number][0];
interface Place { tab: TabId; x: number | null; y: number; w: number; h: number }
const FRESH: Place = { tab: "ti84", x: null, y: 56, w: 680, h: 540 };
/** Never under the desktop app's window buttons, wherever it is dragged. */
const topAt = (y: number) => `max(${y}px, env(titlebar-area-height, 0px))`;
const HANDSET = { w: 336, h: 660 }, SMALLEST = { w: 340, h: 360 }, GAP = 8;

function readPlace(): Place {
	try {
		const kept = { ...FRESH, ...(JSON.parse(localStorage.getItem(PLACE) ?? "{}") as Partial<Place>) };
		const usable = TABS.some(([id]) => id === kept.tab) && [kept.x ?? 0, kept.y, kept.w, kept.h].every(Number.isFinite) && kept.w >= SMALLEST.w && kept.h >= SMALLEST.h;
		return usable ? kept : FRESH;
	} catch { return FRESH; }
}
const keep = (key: string, text: string) => { try { localStorage.setItem(key, text); } catch { /* storage full or off: it still works, it just isn't remembered */ } };

const watchSize = (changed: () => void) => { window.addEventListener("resize", changed); return () => window.removeEventListener("resize", changed); };
const useViewport = () => {
	const size = useSyncExternalStore(watchSize, () => `${window.innerWidth}x${window.innerHeight}`, () => "0x0");
	const [vw, vh] = size.split("x").map(Number) as [number, number];
	return { vw, vh, full: vw < 640 || vh < 420 };
};

/** A fault in the calculator stays in the calculator: the lesson behind it,
 *  and an answer being typed there, carry on. */
export class CalculatorGuard extends Component<{ onReset: () => void; children: ReactNode }, { broken: boolean }> {
	state = { broken: false };
	static getDerivedStateFromError() { return { broken: true }; }
	render() {
		if (!this.state.broken) return this.props.children;
		return (
			<div role="alert" className="grid size-full place-content-center justify-items-center gap-3 px-6 text-center text-sm">
				<p>The calculator stopped working.<br />Starting it again clears what was saved in it.</p>
				<Button type="button" size="sm" onClick={() => { this.props.onReset(); this.setState({ broken: false }); }}>Start again</Button>
			</div>
		);
	}
}

function useCalculator(): [Calculator, () => void] {
	const [calc, setCalc] = useState(() => {
		const made = new Calculator();
		const kept = localStorage.getItem(WORK);
		if (kept) made.load(kept);
		return made;
	});
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const save = () => { clearTimeout(timer); timer = undefined; keep(WORK, calc.save()); };
		const leave = () => { if (timer) save(); };
		const off = calc.subscribe(() => { clearTimeout(timer); timer = setTimeout(save, 500); });
		// Starting again also replaces the save that broke it.
		save();
		window.addEventListener("pagehide", leave);
		document.addEventListener("visibilitychange", leave);
		return () => { leave(); off(); window.removeEventListener("pagehide", leave); document.removeEventListener("visibilitychange", leave); };
	}, [calc]);
	return [calc, () => setCalc(new Calculator())];
}

export default function CalculatorWindow({ open, onClose, problem }: { open: boolean; onClose: () => void; problem: string | null }) {
	const [calc, startAgain] = useCalculator();
	const [place, setPlace] = useState(readPlace);
	const [visited, setVisited] = useState<ReadonlySet<TabId>>(() => new Set([place.tab]));
	const { vw, vh, full } = useViewport();
	const panel = useRef<HTMLDivElement>(null);
	const { tab } = place;
	const change = (next: Partial<Place>) => setPlace((was) => { const now = { ...was, ...next }; keep(PLACE, JSON.stringify(now)); return now; });

	const want = tab === "ti84" ? HANDSET : place;
	const w = Math.min(want.w, vw - 2 * GAP), h = Math.min(want.h, vh - 2 * GAP);
	const x = Math.max(GAP, Math.min(place.x ?? vw - HANDSET.w - 20, vw - w - GAP)), y = Math.max(GAP, Math.min(place.y, vh - h - GAP));

	// Opening it means using it: keys go to it, and back to where they were
	// (usually the answer box) when it closes.
	const before = useRef<HTMLElement | null>(null);
	useLayoutEffect(() => {
		if (!open) return;
		before.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const el = panel.current;
		el?.focus({ preventScroll: true });
		return () => { if (el?.contains(document.activeElement) || document.activeElement === document.body) before.current?.focus({ preventScroll: true }); };
	}, [open]);

	// The app listens for keys on the document, which is also where React
	// answers from, so typing here is caught on the window's own element.
	useEffect(() => {
		const el = panel.current;
		if (!el) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
			event.stopPropagation();
			if (event.key === "Escape") { event.preventDefault(); if (tab !== "ti84" || !calc.escape()) onClose(); return; }
			// Tab does nothing here either, or it would walk off into the lesson.
			if (event.key === "Tab") { event.preventDefault(); return; }
			if (tab !== "ti84") return;
			calc.held = event.repeat ? calc.held + 1 : 0;
			if (calc.type(event.key)) event.preventDefault();
		};
		el.addEventListener("keydown", onKey);
		return () => el.removeEventListener("keydown", onKey);
	}, [calc, onClose, tab]);

	const pick = (id: TabId) => { change({ tab: id }); setVisited((was) => new Set(was).add(id)); panel.current?.focus({ preventScroll: true }); };

	// ── moving and resizing ──
	const drag = useRef<{ px: number; py: number; from: [number, number]; to?: [number, number]; moved: boolean } | null>(null);
	const grab = (event: PointerEvent<HTMLElement>, from: [number, number]) => { if (event.button === 0 && !full) drag.current = { px: event.clientX, py: event.clientY, from, moved: false }; };
	const pull = (event: PointerEvent<HTMLElement>, limit: (a: number, b: number) => [number, number], show: (el: HTMLElement, a: number, b: number) => void) => {
		const d = drag.current, el = panel.current;
		if (!d || !el || !event.buttons) return;
		const dx = event.clientX - d.px, dy = event.clientY - d.py;
		if (!d.moved) {
			if (Math.hypot(dx, dy) < 5) return;
			d.moved = true;
			event.currentTarget.setPointerCapture(event.pointerId);
			// Desmos's frame would swallow the pointer on the way.
			el.dataset.dragging = "";
		}
		d.to = limit(d.from[0] + dx, d.from[1] + dy);
		show(el, d.to[0], d.to[1]);
	};
	const drop = (save: (a: number, b: number) => void) => {
		const d = drag.current;
		if (panel.current) delete panel.current.dataset.dragging;
		if (d?.to) save(...d.to);
		// The click that ends a drag is not a press on the tab under it.
		if (d?.moved) setTimeout(() => { drag.current = null; }, 0); else drag.current = null;
	};

	const line = problem ? teaserText(problem) : "";
	return createPortal(
		<div
			ref={panel}
			role="dialog"
			aria-label="Calculator"
			data-calculator=""
			data-testid="calculator-window"
			tabIndex={-1}
			hidden={!open}
			style={full ? undefined : { left: x, top: topAt(y), width: w, height: h, maxHeight: `calc(100dvh - env(titlebar-area-height, 0px) - ${2 * GAP}px)` }}
			className={cn(
				"lh-calculator lh-no-print lh-no-drag fixed z-[55] flex flex-col overflow-hidden bg-card text-card-foreground outline-none [&[hidden]]:hidden",
				full ? "inset-0" : "rounded-xl border border-border shadow-2xl",
			)}
		>
			<div
				data-testid="calculator-bar"
				className={cn("flex shrink-0 items-center border-b border-border", full ? "lh-lights-gutter lh-wco-gutter flex-wrap gap-x-3 gap-y-1.5 px-2 pt-[max(0.375rem,env(safe-area-inset-top))] pb-1" : "cursor-grab touch-none gap-1 p-1 active:cursor-grabbing")}
				// From where it is shown: the window buttons may hold it lower than `y`.
				onPointerDown={(e) => grab(e, [x, panel.current?.offsetTop ?? y])}
				onPointerMove={(e) => pull(e, (a, b) => [Math.max(GAP, Math.min(a, vw - w - GAP)), Math.max(GAP, Math.min(b, vh - h - GAP))], (el, a, b) => { el.style.left = `${a}px`; el.style.top = topAt(b); })}
				onPointerUp={() => drop((a, b) => change({ x: a, y: b }))}
				onPointerCancel={() => drop((a, b) => change({ x: a, y: b }))}
				onClickCapture={(e) => { if (drag.current?.moved) e.stopPropagation(); }}
			>
				{full && <span className="min-w-0 flex-1 truncate pl-1 text-sm" data-testid="calculator-problem">{line || "Calculator"}</span>}
				<div role="tablist" aria-label="Which calculator" className={cn("flex min-w-0 gap-0.5", full ? "order-1 basis-full landscape:order-none landscape:basis-auto" : "flex-1")}>
					{TABS.map(([id, name]) => (
						<button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => pick(id)} className={cn("cursor-pointer rounded-md px-1.5 py-1.5 text-xs font-medium whitespace-nowrap text-muted-foreground hover:text-foreground aria-selected:bg-accent aria-selected:text-foreground", full && "flex-1")}>{name}</button>
					))}
				</div>
				{full
					? <button type="button" onClick={onClose} className="shrink-0 cursor-pointer rounded-md bg-primary px-3.5 py-1.5 text-sm font-medium text-primary-foreground">Hide</button>
					: <button type="button" aria-label="Close calculator" onClick={onClose} className="shrink-0 cursor-pointer rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"><XIcon className="size-4" aria-hidden /></button>}
			</div>
			<div className="relative min-h-0 flex-1">
				{/* Each one stays loaded once used, so nothing typed is lost. */}
				{TABS.map(([id]) => visited.has(id) && <div key={id} role="tabpanel" hidden={tab !== id} className="absolute inset-0 [&[hidden]]:hidden">{id === "ti84" ? <CalculatorGuard onReset={startAgain}><Ti84 calc={calc} /></CalculatorGuard> : <Desmos kind={id} />}</div>)}
			</div>
			{!full && tab !== "ti84" && (
				<div
					aria-hidden
					data-testid="calculator-resize"
					className="absolute right-0 bottom-0 z-10 size-5 cursor-nwse-resize touch-none bg-[linear-gradient(135deg,transparent_50%,#93979e_50%,#93979e_58%,transparent_58%,transparent_70%,#93979e_70%,#93979e_78%,transparent_78%)]"
					onPointerDown={(e) => grab(e, [w, h])}
					onPointerMove={(e) => pull(e, (a, b) => [Math.max(SMALLEST.w, Math.min(a, vw - x - GAP)), Math.max(SMALLEST.h, Math.min(b, vh - y - GAP))], (el, a, b) => { el.style.width = `${a}px`; el.style.height = `${b}px`; })}
					onPointerUp={() => drop((a, b) => change({ x, y, w: a, h: b }))}
					onPointerCancel={() => drop((a, b) => change({ x, y, w: a, h: b }))}
				/>
			)}
		</div>,
		document.body,
	);
}
