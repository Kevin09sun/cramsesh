"use client";

/**
 * The calculator, one per app: a button opens it, and it stays as it was left
 * when it is closed or another session is opened. The window itself is loaded
 * in the background, so it is there the moment the button is pressed.
 */
import { CalculatorIcon } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { kbdEventForAction } from "@/src/core";
import { blurAfterPointerClick } from "@/components/focus-hygiene";
import { Hint } from "@/components/ui/hint";

type WindowView = typeof import("./calculator-window").default;
let ready: WindowView | null = null;
/** Fetched once; if that fails (offline), the next press tries again. */
let coming: Promise<WindowView | null> | null = null;
const load = () => (coming ??= import("./calculator-window").then((m) => (ready = m.default), () => (coming = null)));

interface CalculatorApi {
	open: boolean;
	toggle: () => void;
	/** What the learner is working on, for the line above the phone version. */
	setProblem: (text: string | null) => void;
}
const CalculatorContext = createContext<CalculatorApi>({ open: false, toggle: () => {}, setProblem: () => {} });

export function CalculatorProvider({ children }: { children: ReactNode }) {
	const [open, setOpen] = useState(false);
	const [View, setView] = useState<WindowView | null>(null);
	const [problem, setProblem] = useState<string | null>(null);
	const waiting = useRef(false);
	const toggle = useCallback(() => {
		// At once, even while a long session is still busy drawing itself.
		const show = (view: WindowView) => flushSync(() => { setView(() => view); setOpen((was) => !was); });
		if (ready) return show(ready);
		// Pressing again while it is still on its way does not close it again.
		if (waiting.current) return;
		waiting.current = true;
		void load().then((view) => { waiting.current = false; if (view) show(view); });
	}, []);
	const close = useCallback(() => setOpen(false), []);
	const api = useMemo(() => ({ open, toggle, setProblem }), [open, toggle]);
	return (
		<CalculatorContext.Provider value={api}>
			{children}
			{View && <View open={open} onClose={close} problem={problem} />}
		</CalculatorContext.Provider>
	);
}

/** Tells the calculator which problem is on screen. */
export function useCalculatorProblem(text: string | null): void {
	const { setProblem } = useContext(CalculatorContext);
	useEffect(() => { setProblem(text); return () => setProblem(null); }, [text, setProblem]);
}

/** `shortcut`: exactly one button on a page answers the key combination. */
export function CalculatorButton({ shortcut = false }: { shortcut?: boolean }) {
	const { open, toggle } = useContext(CalculatorContext);
	useEffect(() => {
		const timer = setTimeout(() => void load(), 1200);
		return () => clearTimeout(timer);
	}, []);
	useEffect(() => {
		if (!shortcut) return;
		const name = kbdEventForAction("toggle-calculator");
		window.addEventListener(name, toggle);
		return () => window.removeEventListener(name, toggle);
	}, [shortcut, toggle]);
	return (
		<Hint label="Calculator" action={shortcut ? "toggle-calculator" : undefined} side="bottom">
			<button
				type="button"
				data-testid="calculator-chip"
				aria-label="Calculator"
				aria-expanded={open}
				onClick={(e) => { blurAfterPointerClick(e); toggle(); }}
				className="lh-no-drag flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-border/80 px-2 py-1 text-sm font-medium text-muted-foreground transition-colors hover:border-border hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground"
			>
				<CalculatorIcon className="size-3.5 text-primary" aria-hidden />
				<span className="@max-3xl/bar:hidden">Calculator</span>
			</button>
		</Hint>
	);
}
