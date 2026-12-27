"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { EraserIcon, Trash2Icon, Undo2Icon } from "lucide-react";

import { uploadFiles } from "@/components/attach-files-button";
import {
	deletePage,
	eraseAt,
	loadPage,
	maxScroll,
	paintEnd,
	paintSegment,
	paintStroke,
	pagePicture,
	roundInk,
	savePage,
	startStroke,
	strokeBounds,
	type InkColor,
	type Stroke,
} from "@/components/scratch-ink";
import { scratchPageName } from "@/lib/scratch-page";
import { cn } from "@/lib/utils";

/**
 * Scratch paper: on a phone or tablet, a problem shares the screen with a
 * sheet to work it out on by hand — problem and answer above, paper below.
 * The page is the learner's own: it goes to the tutor only when they turn on
 * "Send with answer" for this problem.
 *
 * `useScratchPad` owns the page (strokes, undo, the send choice, this
 * device's copy); `ScratchPad` is the sheet. The dock overlay renders it into
 * a slot under whatever shows the problem: the chat column, or an AP paper's
 * full-screen view.
 */

// ─── where it applies ───────────────────────────────────────────────────────

const COARSE = "(pointer: coarse)";
const watchPointer = (changed: () => void) => {
	const query = window.matchMedia(COARSE);
	query.addEventListener("change", changed);
	return () => query.removeEventListener("change", changed);
};

/** Phones and tablets: the main pointer is a finger. */
export function useTouchDevice(): boolean {
	return useSyncExternalStore(watchPointer, () => window.matchMedia(COARSE).matches, () => false);
}

/** What a full-screen problem view needs from the dock that owns the paper. */
export interface ScratchHost {
	/** The slot the paper is drawn into. The full-screen AP paper covers the
	 *  chat column, so while it is open it takes the paper with it. */
	setSlot: (slot: HTMLElement | null) => void;
	/** The page is being saved and the answer waits for it: the form must not
	 *  change, or what goes out would not be what is on screen. */
	saving: boolean;
}
export const ScratchHostContext = createContext<ScratchHost>({ setSlot: () => {}, saving: false });

export function ScratchSlot() {
	return <div ref={useContext(ScratchHostContext).setSlot} className="contents" />;
}

const isTypingSurface = (target: EventTarget | null): boolean =>
	target instanceof HTMLElement &&
	(target.isContentEditable ||
		target.tagName === "TEXTAREA" ||
		(target.tagName === "INPUT" && !/^(?:range|checkbox|radio|button)$/.test((target as HTMLInputElement).type)));

/** A text field has focus, so the on-screen keyboard needs the room. The end
 *  is delayed: leaving the field by tapping Submit must not move Submit away
 *  from under the finger. */
export function useTyping(enabled: boolean): boolean {
	const [typing, setTyping] = useState(false);
	useEffect(() => {
		if (!enabled) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const update = () => {
			clearTimeout(timer);
			if (isTypingSurface(document.activeElement)) setTyping(true);
			else timer = setTimeout(() => setTyping(false), 250);
		};
		// focusout fires before the next field has focus: read it a tick later.
		const onFocusOut = () => {
			clearTimeout(timer);
			timer = setTimeout(update, 0);
		};
		update();
		document.addEventListener("focusin", update);
		document.addEventListener("focusout", onFocusOut);
		return () => {
			clearTimeout(timer);
			document.removeEventListener("focusin", update);
			document.removeEventListener("focusout", onFocusOut);
		};
	}, [enabled]);
	return enabled && typing;
}

// ─── the page ───────────────────────────────────────────────────────────────

const PAPER_HIDDEN_KEY = "lh:scratch-hidden";
const UNDO_LIMIT = 80;

export interface ScratchPadState {
	strokes: Stroke[];
	canUndo: boolean;
	/** The learner's choice for this problem, whatever is on the page. */
	send: boolean;
	/** The page goes with the next answer: chosen, and there is ink on it. */
	attached: boolean;
	paperHidden: boolean;
	setStrokes: (next: Stroke[]) => void;
	undo: () => void;
	setSend: (send: boolean) => void;
	setPaperHidden: (hidden: boolean) => void;
	/** Save the page's picture on the computer; resolves to its path. */
	upload: () => Promise<string>;
}

interface PageState {
	key: string | null;
	strokes: Stroke[];
	past: Stroke[][];
	send: boolean;
}

const emptyPage = (key: string | null): PageState => ({ key, strokes: [], past: [], send: false });

/**
 * The page for `problemKey` (null: no problem is open). `settled` says the
 * session has confirmed where it stands: only then does a problem that is gone
 * take its saved page with it, so an answer that failed to send still finds
 * the page when the problem comes back.
 */
export function useScratchPad({ chatId, problemKey, settled, enabled }: {
	chatId: string;
	problemKey: string | null;
	settled: boolean;
	enabled: boolean;
}): ScratchPadState {
	const [page, setPage] = useState<PageState>(() => emptyPage(null));
	const [paperHidden, setHidden] = useState(false);
	const current = page.key === problemKey ? page : emptyPage(problemKey);
	const currentRef = useRef(current);
	currentRef.current = current;

	useEffect(() => {
		if (!enabled) return;
		try { setHidden(localStorage.getItem(PAPER_HIDDEN_KEY) === "1"); } catch { /* storage blocked: shown */ }
	}, [enabled]);

	useEffect(() => {
		if (!enabled || problemKey === null) return;
		const saved = loadPage(localStorage, chatId, problemKey);
		setPage(saved ? { ...emptyPage(problemKey), strokes: saved.strokes, send: saved.send } : emptyPage(problemKey));
	}, [enabled, chatId, problemKey]);

	useEffect(() => {
		if (enabled && settled && problemKey === null) deletePage(localStorage, chatId);
	}, [enabled, settled, chatId, problemKey]);

	const update = useCallback((next: PageState) => {
		if (next.key === null) return;
		currentRef.current = next;
		setPage(next);
		savePage(localStorage, chatId, { key: next.key, strokes: next.strokes, send: next.send });
	}, [chatId]);

	const actions = useMemo(() => ({
		setStrokes: (strokes: Stroke[]) => {
			const now = currentRef.current;
			// A page emptied after "Send" is a new page: sending it is a new choice.
			const send = now.send && strokes.length > 0;
			update({ ...now, strokes, send, past: [...now.past, now.strokes].slice(-UNDO_LIMIT) });
		},
		undo: () => {
			const now = currentRef.current;
			const strokes = now.past.at(-1);
			if (strokes) update({ ...now, strokes, past: now.past.slice(0, -1) });
		},
		setSend: (send: boolean) => update({ ...currentRef.current, send }),
		setPaperHidden: (hidden: boolean) => {
			setHidden(hidden);
			try { localStorage.setItem(PAPER_HIDDEN_KEY, hidden ? "1" : "0"); } catch { /* storage blocked: this visit only */ }
		},
		upload: async () => {
			const picture = await pagePicture(currentRef.current.strokes);
			const file = new File([picture], scratchPageName(crypto.randomUUID()), { type: "image/png" });
			const [path] = await uploadFiles([file]);
			return path!;
		},
	}), [update]);

	return {
		...actions,
		strokes: current.strokes,
		canUndo: current.past.length > 0,
		send: current.send,
		attached: enabled && current.send && current.strokes.length > 0,
		paperHidden,
	};
}

// ─── the sheet ──────────────────────────────────────────────────────────────

type Tool = InkColor | "eraser";

/** The drawing surface: one finger (or a pen) writes, two fingers scroll.
 *  Once a pen has written, fingers only scroll, so a resting palm is quiet. */
function Sheet({ strokes, tool, onStrokes }: { strokes: Stroke[]; tool: Tool; onStrokes: (next: Stroke[]) => void }) {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const live = useRef({ strokes, tool, onStrokes, scroll: 0 });
	live.current.strokes = strokes;
	live.current.tool = tool;
	live.current.onStrokes = onStrokes;
	const redrawRef = useRef(() => {});

	useEffect(() => {
		const canvas = canvasRef.current;
		const ctx = canvas?.getContext("2d");
		if (!canvas || !ctx) return;
		const state = live.current;
		/** While erasing: what is left so far, handed over when the finger lifts. */
		let erasing: Stroke[] | null = null;
		let drawing: { stroke: Stroke; width: number } | null = null;
		let pan: { y: number; scroll: number } | null = null;
		let penSeen = false;
		let height = 0;
		const fingers = new Map<number, number>();

		const color = (c: InkColor) => getComputedStyle(canvas).getPropertyValue(c === "ink" ? "--scratch-ink" : "--scratch-red").trim();
		const redraw = () => {
			const rect = canvas.getBoundingClientRect();
			const ratio = window.devicePixelRatio || 1;
			height = rect.height;
			const w = Math.round(rect.width * ratio), h = Math.round(rect.height * ratio);
			if (canvas.width !== w || canvas.height !== h) {
				canvas.width = w;
				canvas.height = h;
			}
			ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
			ctx.clearRect(0, 0, rect.width, rect.height);
			ctx.translate(0, -state.scroll);
			canvas.style.backgroundPositionY = `${-state.scroll}px`;
			const colors = { ink: color("ink"), red: color("red") };
			for (const stroke of erasing ?? state.strokes) {
				const b = strokeBounds(stroke);
				if (b.bottom < state.scroll - 4 || b.top > state.scroll + rect.height + 4) continue;
				paintStroke(ctx, stroke, colors[stroke.c]);
			}
		};
		redrawRef.current = redraw;

		const point = (event: PointerEvent): [number, number] => {
			const rect = canvas.getBoundingClientRect();
			return [roundInk(event.clientX - rect.left), roundInk(event.clientY - rect.top + state.scroll)];
		};
		const middle = () => [...fingers.values()].reduce((a, b) => a + b, 0) / fingers.size;
		const erase = (event: PointerEvent) => {
			const next = eraseAt(erasing!, ...point(event));
			if (next !== erasing) {
				erasing = next;
				redraw();
			}
		};
		const finish = () => {
			if (drawing) {
				paintEnd(ctx, drawing.stroke.p, drawing.width);
				const { stroke } = drawing;
				drawing = null;
				state.strokes = [...state.strokes, stroke];
				state.onStrokes(state.strokes);
			}
			if (erasing) {
				const left = erasing;
				erasing = null;
				if (left !== state.strokes) {
					state.strokes = left;
					state.onStrokes(left);
				}
			}
		};

		const down = (event: PointerEvent) => {
			event.preventDefault();
			// Writing ends typing: the keyboard would cover the paper.
			if (isTypingSurface(document.activeElement)) (document.activeElement as HTMLElement).blur();
			try { canvas.setPointerCapture(event.pointerId); } catch { /* the pointer already lifted */ }
			if (event.pointerType === "pen") penSeen = true;
			fingers.set(event.pointerId, event.clientY);
			if (fingers.size > 1 || (penSeen && event.pointerType === "touch")) {
				// The first of two fingers left a speck, not a stroke: drop it.
				drawing = null;
				erasing = null;
				pan = { y: middle(), scroll: state.scroll };
				redraw();
				return;
			}
			if (state.tool === "eraser") {
				erasing = state.strokes;
				erase(event);
			} else {
				drawing = { stroke: { c: state.tool, p: point(event) }, width: startStroke(ctx, color(state.tool)) };
			}
		};
		const move = (event: PointerEvent) => {
			if (!fingers.has(event.pointerId)) return;
			fingers.set(event.pointerId, event.clientY);
			if (pan) {
				state.scroll = Math.max(0, Math.min(maxScroll(state.strokes, height), pan.scroll + pan.y - middle()));
				redraw();
				return;
			}
			const steps = event.getCoalescedEvents?.() ?? [];
			for (const step of steps.length > 0 ? steps : [event]) {
				if (erasing) erase(step);
				else if (drawing) {
					const { p } = drawing.stroke;
					const [x, y] = point(step);
					if (Math.hypot(x - p.at(-2)!, y - p.at(-1)!) < 0.8) continue;
					p.push(x, y);
					if (p.length >= 6) drawing.width = paintSegment(ctx, p, p.length / 2 - 2, drawing.width);
				}
			}
		};
		const up = (event: PointerEvent) => {
			if (!fingers.delete(event.pointerId)) return;
			if (pan) {
				// Lifting one of two fingers must not start a stroke with the other.
				if (fingers.size === 0) pan = null;
				else pan = { y: middle(), scroll: state.scroll };
				return;
			}
			finish();
		};
		// Safari still selects, magnifies and scrolls from touch events alone.
		const quiet = (event: TouchEvent) => event.preventDefault();

		canvas.addEventListener("pointerdown", down);
		canvas.addEventListener("pointermove", move);
		canvas.addEventListener("pointerup", up);
		canvas.addEventListener("pointercancel", up);
		canvas.addEventListener("touchstart", quiet, { passive: false });
		canvas.addEventListener("touchmove", quiet, { passive: false });
		const size = new ResizeObserver(redraw);
		size.observe(canvas);
		const theme = new MutationObserver(redraw);
		theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
		return () => {
			canvas.removeEventListener("pointerdown", down);
			canvas.removeEventListener("pointermove", move);
			canvas.removeEventListener("pointerup", up);
			canvas.removeEventListener("pointercancel", up);
			canvas.removeEventListener("touchstart", quiet);
			canvas.removeEventListener("touchmove", quiet);
			size.disconnect();
			theme.disconnect();
		};
	}, []);

	useEffect(() => {
		// A cleared page starts again from its top.
		if (strokes.length === 0) live.current.scroll = 0;
		redrawRef.current();
	}, [strokes]);

	return <canvas ref={canvasRef} data-testid="scratch-sheet" aria-label="Scratch paper" className="scratch-sheet absolute inset-0 size-full" />;
}

const PENS: { tool: InkColor; label: string; dot: string }[] = [
	{ tool: "ink", label: "Pen", dot: "bg-(--scratch-ink)" },
	{ tool: "red", label: "Red pen", dot: "bg-(--scratch-red)" },
];

const TOOL = "flex size-11 items-center justify-center rounded-lg transition-colors disabled:opacity-35 [&_svg]:size-5";
const BAR_BUTTON = "h-11 shrink-0 px-2 text-sm font-semibold text-primary";

export function ScratchPad({ pad, problem, saving = false }: {
	pad: ScratchPadState;
	/** The page is being saved: it and the send choice stay as they are. */
	saving?: boolean;
	/** The problem in one plain line, shown while the problem is hidden. */
	problem: string;
}) {
	const [tool, setTool] = useState<Tool>("ink");
	const [problemHidden, setProblemHidden] = useState(false);
	const blank = pad.strokes.length === 0;
	const paper = !pad.paperHidden;
	const tall = paper && problemHidden;

	const bar = (
		<div className="flex shrink-0 items-center gap-1 border-y border-border bg-card px-2">
			{paper && (
				<button type="button" className={BAR_BUTTON} onClick={() => setProblemHidden(!problemHidden)}>
					{problemHidden ? "Show problem" : "Hide problem"}
				</button>
			)}
			{!tall && (
				<button type="button" className={BAR_BUTTON} onClick={() => pad.setPaperHidden(paper)}>
					{paper ? "Hide paper" : "Show scratch paper"}
				</button>
			)}
			<button
				type="button"
				role="switch"
				aria-checked={pad.send && !blank}
				disabled={blank}
				onClick={() => pad.setSend(!pad.send)}
				className="ml-auto flex h-11 shrink-0 items-center gap-2 px-2 text-sm text-foreground transition-opacity disabled:opacity-45"
			>
				Send with answer
				<span
					aria-hidden
					className={cn(
						"flex h-5 w-9 items-center rounded-full p-0.5 transition-colors",
						pad.send && !blank ? "bg-primary" : "bg-muted-foreground/40",
					)}
				>
					<span className={cn("size-4 rounded-full bg-background transition-transform", pad.send && !blank && "translate-x-4")} />
				</span>
			</button>
		</div>
	);

	return (
		// The outer box keeps its height while the paper covers the problem, so
		// the problem's own layout never moves underneath it.
		<div data-testid="scratch-pad" inert={saving} data-scratch-open={paper || undefined} className={cn("shrink-0 select-none", paper && "h-[46%]")}>
			<div className={cn("flex flex-col bg-background", tall ? "absolute inset-0 z-30" : paper && "h-full")}>
				{tall && <p className="shrink-0 truncate border-t border-border bg-card px-4 pt-2 text-sm">{problem}</p>}
				{bar}
				{paper && (
					<div className="relative min-h-0 flex-1 overflow-hidden">
						<Sheet strokes={pad.strokes} tool={tool} onStrokes={pad.setStrokes} />
						<div
							role="toolbar"
							aria-label="Drawing tools"
							className="absolute bottom-3 left-1/2 flex -translate-x-1/2 gap-0.5 rounded-2xl border border-border bg-popover p-1 text-popover-foreground shadow-lg"
						>
							{PENS.map((pen) => (
								<button
									key={pen.tool}
									type="button"
									aria-label={pen.label}
									aria-pressed={tool === pen.tool}
									onClick={() => setTool(pen.tool)}
									className={cn(TOOL, tool === pen.tool && "bg-accent")}
								>
									<span className={cn("size-5 rounded-full", pen.dot)} />
								</button>
							))}
							<button
								type="button"
								aria-label="Eraser"
								aria-pressed={tool === "eraser"}
								onClick={() => setTool("eraser")}
								className={cn(TOOL, tool === "eraser" && "bg-accent")}
							>
								<EraserIcon aria-hidden />
							</button>
							<span aria-hidden className="mx-1 my-2 w-px bg-border" />
							<button type="button" aria-label="Undo" disabled={!pad.canUndo} onClick={pad.undo} className={TOOL}>
								<Undo2Icon aria-hidden />
							</button>
							<button type="button" aria-label="Clear the page" disabled={blank} onClick={() => pad.setStrokes([])} className={TOOL}>
								<Trash2Icon aria-hidden />
							</button>
						</div>
					</div>
				)}
			</div>
		</div>
	);
}

/** Above the answer while its page is being saved, and when that failed: the
 *  answer has not gone out yet, and the learner decides how it does. */
export function ScratchPageNotice({ failed, onRetry, onSendWithout }: {
	failed: boolean;
	onRetry: () => void;
	onSendWithout: () => void;
}) {
	if (!failed) {
		return <p role="status" className="px-1 py-2 text-center text-sm text-muted-foreground">Sending your page…</p>;
	}
	return (
		<div role="alert" className="pointer-events-auto mx-1 mb-2 rounded-lg border border-border bg-popover px-3 py-2 text-sm">
			<p>Your scratch page didn’t go through, so your answer hasn’t been sent yet.</p>
			<div className="mt-1 flex gap-4 font-semibold text-primary">
				<button type="button" className="h-9" onClick={onRetry}>Try again</button>
				<button type="button" className="h-9" onClick={onSendWithout}>Send without the page</button>
			</div>
		</div>
	);
}
