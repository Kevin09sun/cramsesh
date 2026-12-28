"use client";

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ArrowLeftIcon, CornerDownLeftIcon, HistoryIcon, MessageCircleQuestionIcon, PlusIcon, SquareIcon, XIcon } from "lucide-react";
import { SIDE_QUESTION_MAX_CHARS, SIDE_QUOTES_MAX, type SideChatMessage, type SideChatThread } from "@/src/core";
import { MessageResponse } from "@/components/ai-elements/message";
import { BrailleSpinner } from "@/components/braille-spinner";
import { rangeQuote } from "@/components/side-chat-quote";
import { canRetrySide, sideChatsByRecency, useSideChat, type SideDraft } from "@/components/use-side-chat";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

/**
 * SIDE QUESTIONS: a small chat beside the lesson for "wait, what does that
 * mean?". It never answers or moves the lesson itself, so it works while a
 * question is open. With room it is a column that the lesson makes space for;
 * on a phone or in a narrow window it covers the lesson until closed.
 */

/** The lesson keeps a readable column beside the panel from this width on. */
const BESIDE_MIN_W = 860;

/** Text a learner can ask about: the lesson and the open question. */
const ASKABLE = "[data-session-find-root],[data-dock-viewport]";

export function Quote({ text, onRemove }: { text: string; onRemove?: () => void }) {
	return (
		<div className="flex items-start gap-1 border-l-2 border-primary/60 pl-2 text-left">
			<div className="line-clamp-4 min-w-0 flex-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">
				<MessageResponse>{text}</MessageResponse>
			</div>
			{onRemove && (
				<Button type="button" variant="ghost" size="icon-xs" aria-label="Remove quote" onClick={onRemove}>
					<XIcon />
				</Button>
			)}
		</div>
	);
}

function Question({ text, quotes }: SideDraft) {
	return (
		<div data-testid="side-question" className="ml-auto flex w-fit max-w-[88%] flex-col gap-1.5 rounded-lg bg-secondary px-3 py-2 text-secondary-foreground">
			{quotes.map((quote, i) => <Quote key={i} text={quote} />)}
			<p className="whitespace-pre-wrap font-prose text-(length:--lh-prose-size) [overflow-wrap:anywhere]">{text}</p>
		</div>
	);
}

function Answer({ message }: { message: SideChatMessage }) {
	return (
		<div data-testid="side-answer" className="flex flex-col gap-1 text-sm [overflow-wrap:anywhere]">
			{message.text && <MessageResponse>{message.text}</MessageResponse>}
			{message.stopped && <span className="text-xs text-muted-foreground">Stopped</span>}
			{message.error !== undefined && <span role="alert" className="text-xs text-destructive">This answer didn&apos;t finish. {message.error}</span>}
		</div>
	);
}

export function SideMessages({ thread, sending, answer }: {
	thread: SideChatThread | undefined;
	sending: SideDraft | null;
	/** The text so far while an answer is on its way. */
	answer: string | undefined;
}) {
	return (
		<>
			{thread?.messages.map((message) => message.role === "user"
				? <Question key={message.id} text={message.text} quotes={message.quotes ?? []} />
				: <Answer key={message.id} message={message} />)}
			{sending && <Question {...sending} />}
			{(sending || answer !== undefined) && (
				<div data-testid="side-answer-live" className="text-sm [overflow-wrap:anywhere]">
					{answer ? <MessageResponse>{answer}</MessageResponse> : <BrailleSpinner label="Thinking" />}
				</div>
			)}
		</>
	);
}

/** Wide enough for the lesson and the panel side by side? */
function useBeside(areaRef: RefObject<HTMLElement | null>): boolean {
	const [beside, setBeside] = useState(false);
	// Not a layout effect: the area is a parent, its ref is set after those run.
	useEffect(() => {
		const area = areaRef.current;
		if (!area) return;
		const measure = () => setBeside(area.clientWidth >= BESIDE_MIN_W);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(area);
		return () => observer.disconnect();
	}, [areaRef]);
	return beside;
}

/** "Ask about this" next to text selected in the lesson. */
function SelectionAsk({ areaRef, onAsk }: { areaRef: RefObject<HTMLElement | null>; onAsk: (quote: string) => void }) {
	const [spot, setSpot] = useState<{ left: number; top: number } | null>(null);
	const pressed = useRef(false);
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const current = (): Range | null => {
			const selection = window.getSelection();
			if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
			const range = selection.getRangeAt(0);
			const askable = (node: Node) => (node.nodeType === 1 ? (node as Element) : node.parentElement)?.closest(ASKABLE);
			if (!areaRef.current?.contains(range.commonAncestorContainer) || !askable(range.startContainer) || !askable(range.endContainer)) return null;
			return selection.toString().trim().length > 1 ? range : null;
		};
		const place = () => {
			const range = pressed.current ? null : current();
			const line = range && [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0).at(-1);
			setSpot(line ? {
				left: Math.min(Math.max(line.right - 60, 8), window.innerWidth - 150),
				top: Math.min(line.bottom + 8, window.innerHeight - 48),
			} : null);
		};
		// Wait for the drag to end; a phone moves its handles without one.
		const later = () => { clearTimeout(timer); timer = setTimeout(place, 150); };
		const down = (event: PointerEvent) => { pressed.current = event.pointerType === "mouse"; };
		const up = () => { pressed.current = false; later(); };
		// Out of the way while the text moves, back beside it after.
		const moved = () => { setSpot(null); later(); };
		document.addEventListener("selectionchange", later);
		document.addEventListener("pointerdown", down, true);
		document.addEventListener("pointerup", up, true);
		window.addEventListener("scroll", moved, true);
		return () => {
			clearTimeout(timer);
			document.removeEventListener("selectionchange", later);
			document.removeEventListener("pointerdown", down, true);
			document.removeEventListener("pointerup", up, true);
			window.removeEventListener("scroll", moved, true);
		};
	}, [areaRef]);
	if (!spot) return null;
	return (
		<Button
			type="button"
			variant="outline"
			size="sm"
			data-testid="ask-about-selection"
			className="fixed z-40 bg-card shadow-md dark:bg-card"
			style={spot}
			// Keep the selection: pressing a button would clear it.
			onPointerDown={(event) => event.preventDefault()}
			onMouseDown={(event) => event.preventDefault()}
			onClick={() => {
				const selection = window.getSelection();
				if (selection && selection.rangeCount > 0) onAsk(rangeQuote(selection.getRangeAt(0)));
				selection?.removeAllRanges();
				setSpot(null);
			}}
		>
			<MessageCircleQuestionIcon className="text-primary" />
			Ask about this
		</Button>
	);
}

export function SideChat({ chatId, areaRef, open, onOpenChange, anchorId, questionOpen }: {
	chatId: string;
	/** The area below the top bar, shared with the lesson. */
	areaRef: RefObject<HTMLElement | null>;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The tutor's latest saved message: what "this" means without a quote. */
	anchorId: string | undefined;
	/** A question is waiting for the learner's answer. */
	questionOpen: boolean;
}) {
	const { threads, loaded, answering, sending, error, clearError, ask, stop } = useSideChat(chatId, open);
	/** undefined = the newest conversation; null = a new one. */
	const [chosen, setChosen] = useState<string | null | undefined>(undefined);
	const [listing, setListing] = useState(false);
	const [text, setText] = useState("");
	const [quotes, setQuotes] = useState<string[]>([]);
	const beside = useBeside(areaRef);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const pinned = useRef(true);

	const recent = sideChatsByRecency(threads);
	const thread = chosen === null ? undefined : chosen === undefined ? recent[0] : threads.find((entry) => entry.id === chosen);
	const answer = thread ? answering[thread.id] : undefined;
	const busy = sending !== null || answer !== undefined;
	const canSend = !busy && text.trim() !== "";

	useEffect(() => { if (open && !listing) inputRef.current?.focus({ preventScroll: true }); }, [open, listing, thread?.id]);
	// Settle on one conversation, or an answer arriving elsewhere would swap it.
	const newest = recent[0]?.id ?? null;
	useEffect(() => { if (loaded && chosen === undefined) setChosen(newest); }, [loaded, chosen, newest]);
	useLayoutEffect(() => {
		const scroller = scrollRef.current;
		if (scroller && pinned.current) scroller.scrollTop = scroller.scrollHeight;
	});

	const show = (id: string | null) => {
		pinned.current = true;
		clearError();
		setListing(false);
		setChosen(id);
	};
	const send = async () => {
		if (!canSend) return;
		const draft = { text: text.trim(), quotes };
		pinned.current = true;
		setText("");
		setQuotes([]);
		if (await ask({ ...draft, threadId: thread?.id, anchorId: quotes.length > 0 ? undefined : anchorId }, setChosen)) return;
		// Not sent: give the words back, unless something new was typed.
		setText((held) => held || draft.text);
		setQuotes((held) => (held.length > 0 ? held : draft.quotes));
	};

	// Plain keys belong to the panel; the open question also listens for Enter,
	// Tab, arrows and Space. It listens on the document, and so does React, so
	// only a listener on the panel itself is early enough to keep them apart.
	const panelRef = useRef<HTMLElement>(null);
	const sendRef = useRef(send);
	sendRef.current = send;
	useEffect(() => {
		const panel = panelRef.current;
		if (!open || !panel) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.ctrlKey || event.metaKey || event.altKey) return;
			event.stopPropagation();
			if (event.key === "Escape") onOpenChange(false);
			else if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.target === inputRef.current) {
				event.preventDefault();
				void sendRef.current();
			}
		};
		panel.addEventListener("keydown", onKeyDown);
		return () => panel.removeEventListener("keydown", onKeyDown);
	}, [open, onOpenChange]);

	return (
		<>
			<SelectionAsk
				areaRef={areaRef}
				onAsk={(quote) => {
					if (!quote) return;
					// From the lesson it starts fresh; with the panel open it joins what is there.
					if (!open) show(null);
					setListing(false);
					setQuotes((held) => (held.includes(quote) ? held : [...held, quote].slice(-SIDE_QUOTES_MAX)));
					onOpenChange(true);
					inputRef.current?.focus({ preventScroll: true });
				}}
			/>
			{open && (
				<aside
					ref={panelRef}
					aria-label="Side questions"
					data-testid="side-chat"
					data-beside={beside || undefined}
					tabIndex={-1}
					className={cn(
						"flex min-h-0 flex-col bg-background outline-none",
						beside ? "w-[22rem] shrink-0 border-l" : "absolute inset-0 z-30",
					)}
				>
					<div className="flex h-12 shrink-0 items-center gap-1 border-b pl-4 pr-2">
						{listing && (
							<Button type="button" variant="ghost" size="icon-sm" className="-ml-2" aria-label="Back" onClick={() => setListing(false)}>
								<ArrowLeftIcon />
							</Button>
						)}
						<h2 className="min-w-0 flex-1 truncate text-sm font-medium">{listing ? "Earlier questions" : "Side questions"}</h2>
						{!listing && threads.length > 0 && (
							<>
								{(threads.length > 1 || !thread) && (
									<Hint label="Earlier questions" side="bottom">
										<Button type="button" variant="ghost" size="icon-sm" aria-label="Earlier questions" onClick={() => setListing(true)}>
											<HistoryIcon />
										</Button>
									</Hint>
								)}
								{thread && (
									<Hint label="New question" side="bottom">
										<Button type="button" variant="ghost" size="icon-sm" aria-label="New question" onClick={() => show(null)}>
											<PlusIcon />
										</Button>
									</Hint>
								)}
							</>
						)}
						<Hint label="Close" binding="escape" side="bottom">
							<Button type="button" variant="ghost" size="icon-sm" aria-label="Close side questions" onClick={() => onOpenChange(false)}>
								<XIcon />
							</Button>
						</Hint>
					</div>
					{listing ? (
						<ul className="min-h-0 flex-1 overflow-y-auto p-2">
							{recent.map((entry) => (
								<li key={entry.id}>
									<button type="button" onClick={() => show(entry.id)} className="w-full cursor-pointer rounded-md px-2 py-2 text-left transition-colors hover:bg-accent">
										<span className="line-clamp-2 text-sm">{entry.messages[0]?.text}</span>
										<span className="text-xs text-muted-foreground">{new Date(entry.createdAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>
									</button>
								</li>
							))}
						</ul>
					) : (
						<>
							<div
								ref={scrollRef}
								onScroll={(event) => {
									const el = event.currentTarget;
									pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
								}}
								className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain p-4"
							>
								{!thread && !sending && !loaded && chosen !== null && !error && <div className="m-auto"><BrailleSpinner label="Loading" /></div>}
								{!thread && !sending && (loaded || chosen === null) && (
									<div className="m-auto max-w-64 text-center text-sm text-balance text-muted-foreground">
										<p>Stuck on something? Ask here. Your place in the lesson stays put.</p>
										{questionOpen && <p className="mt-2">Ask about the open question too. You&apos;ll get help, not the answer.</p>}
										<p className="mt-2">You can also select text in the lesson to ask about it.</p>
									</div>
								)}
								<SideMessages thread={thread} sending={sending} answer={answer} />
								{error && <p role="alert" className="text-sm text-destructive">{error}</p>}
								{!busy && thread && canRetrySide(thread) && (
									<Button type="button" variant="outline" size="sm" className="self-start" onClick={() => void ask({ text: "", quotes: [], retry: true, threadId: thread.id }, setChosen)}>
										Try again
									</Button>
								)}
							</div>
							<form
								className="m-3 mt-0 flex shrink-0 flex-col gap-2 rounded-lg border bg-card p-1.5 focus-within:border-ring"
								onSubmit={(event) => { event.preventDefault(); void send(); }}
							>
								{quotes.length > 0 && (
									<div className="flex max-h-40 flex-col gap-2 overflow-y-auto px-1.5 pt-1.5">
										{quotes.map((quote, i) => <Quote key={quote} text={quote} onRemove={() => setQuotes((held) => held.filter((_, at) => at !== i))} />)}
									</div>
								)}
								<div className="flex items-end gap-1.5">
									<Textarea
										ref={inputRef}
										rows={1}
										value={text}
										maxLength={SIDE_QUESTION_MAX_CHARS}
										aria-label="Side question"
										data-testid="side-chat-input"
										placeholder={quotes.length > 0 ? "What about it?" : thread ? "Ask a follow-up…" : "Ask a question…"}
										className="max-h-40 min-h-9 resize-none border-0 bg-transparent px-2 py-1.5 shadow-none focus-visible:ring-0 dark:bg-transparent"
										onChange={(event) => setText(event.target.value)}
									/>
									{answer !== undefined && thread ? (
										<Button type="button" variant="secondary" size="icon" aria-label="Stop answering" onClick={() => stop(thread.id)}>
											<SquareIcon />
										</Button>
									) : (
										<Button type="submit" size="icon" aria-label="Send question" disabled={!canSend}>
											<CornerDownLeftIcon />
										</Button>
									)}
								</div>
							</form>
						</>
					)}
				</aside>
			)}
		</>
	);
}
