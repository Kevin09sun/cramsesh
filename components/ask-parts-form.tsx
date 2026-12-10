"use client";

import { useCallback, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import { finishDictation, isDictationActive, joinDictation, useDictationTarget } from "@/components/dictation";
import { PathInput } from "@/components/path-input";
import { ToolContentResponse } from "@/components/ai-elements/message";
import { cn } from "@/lib/utils";
import {
	askPartComplete,
	buildAnswer,
	buildAskPartAnswer,
	DEFAULT_CONFIDENCE_INDEX,
	emptyDockSelection,
	YES_NO_OPTIONS,
	type AskPartFormState,
	type AskPartInput,
	type AskToolInput,
	type QuestionAnswerData,
	type QuestionData,
	type QuestionFormDraft,
} from "@/src/core";

/**
 * The multi-part ask form (issue #59): one card, several related
 * sub-questions, one Submit. Each part renders the preset the tutor chose —
 * choice (single/multi), yes/no, a 1–5 scale, a short text field with
 * optional quick-pick chips, or a table the learner fills cell by cell — so
 * a multi-part question is never answered as one typed cluster, and the
 * common answers never need typing at all.
 *
 * Every part must hold a value before Submit: the form exists to gather a
 * complete structured record. The shared "Your thinking" field stays
 * optional, exactly like the single-question dock's.
 */

interface PartState {
	selected: number[];
	otherSelected: boolean;
	other: string;
	text: string;
	scale: number | null;
	cells: Record<string, string>;
}

function emptyPartState(): PartState {
	return { selected: [], otherSelected: false, other: "", text: "", scale: null, cells: {} };
}

/** Drafts ride `QuestionFormDraft.text` as JSON (the frq form's pattern):
 *  the draft shape is deliberately flat and this form's state is not. */
function readPartsDraft(draft: QuestionFormDraft | undefined, count: number): PartState[] | undefined {
	if (!draft) return undefined;
	try {
		const parsed = JSON.parse(draft.text) as { askParts?: unknown };
		if (!Array.isArray(parsed.askParts)) return undefined;
		const saved = parsed.askParts as unknown[];
		return Array.from({ length: count }, (_, i) => {
			const raw = saved[i] as Partial<PartState> | undefined;
			if (!raw || typeof raw !== "object") return emptyPartState();
			return {
				selected: Array.isArray(raw.selected)
					? raw.selected.filter((n): n is number => typeof n === "number")
					: [],
				otherSelected: raw.otherSelected === true,
				other: typeof raw.other === "string" ? raw.other : "",
				text: typeof raw.text === "string" ? raw.text : "",
				scale: typeof raw.scale === "number" ? raw.scale : null,
				cells:
					raw.cells && typeof raw.cells === "object"
						? { ...(raw.cells as Record<string, string>) }
						: {},
			};
		});
	} catch {
		return undefined;
	}
}

export interface AskPartsFormProps {
	toolCallId: string;
	input: AskToolInput & { parts: AskPartInput[] };
	onSubmit: (output: QuestionAnswerData) => void;
	initialDraft?: QuestionFormDraft;
	onSaveDraft?: (draft: QuestionFormDraft) => void;
	/** Escape in a field stops dictation — threaded from the page hook. */
	onEscape?: () => void;
	dictationClaim?: boolean;
	compactionRunning?: boolean;
}

export function AskPartsForm({
	toolCallId,
	input,
	onSubmit,
	initialDraft,
	onSaveDraft,
	onEscape,
	dictationClaim = true,
	compactionRunning = false,
}: AskPartsFormProps) {
	const parts = input.parts;
	const [initialStates] = useState<PartState[]>(
		() => readPartsDraft(initialDraft, parts.length) ?? parts.map(() => emptyPartState()),
	);
	const [states, setStatesState] = useState<PartState[]>(initialStates);
	// The ref mirrors state so a submit that resumes AFTER the dictation
	// flush (an awaited setState) reads the finals, exactly like the
	// single-question dock.
	const statesRef = useRef<PartState[]>(initialStates);
	const setStates = useCallback((updater: (prev: PartState[]) => PartState[]) => {
		const next = updater(statesRef.current);
		statesRef.current = next;
		setStatesState(next);
	}, []);

	const [thinking, setThinking] = useState(initialDraft?.thinking ?? "");
	const thinkingRef = useRef(initialDraft?.thinking ?? "");

	const patchPart = (index: number, patch: (state: PartState) => PartState) => {
		setStates((prev) => prev.map((state, i) => (i === index ? patch(state ?? emptyPartState()) : state)));
	};

	const togglePick = (index: number, optionIndex: number) => {
		const part = parts[index]!;
		patchPart(index, (state) => {
			if (part.preset === "choice" && part.multiSelect) {
				const selected = state.selected.includes(optionIndex)
					? state.selected.filter((n) => n !== optionIndex)
					: [...state.selected, optionIndex];
				return { ...state, selected };
			}
			// Single-select: the pick is THE answer (no accidental
			// deselect — same law as the single-question dock's toggleOption).
			return { ...state, selected: [optionIndex], otherSelected: false };
		});
	};

	const toggleOther = (index: number) => {
		const part = parts[index]!;
		patchPart(index, (state) =>
			part.preset === "choice" && part.multiSelect
				? { ...state, otherSelected: !state.otherSelected }
				: { ...state, selected: [], otherSelected: true },
		);
	};

	const setText = (index: number, text: string) => patchPart(index, (state) => ({ ...state, text }));
	const setScale = (index: number, scale: number) =>
		patchPart(index, (state) => ({ ...state, scale: state.scale === scale ? null : scale }));
	const setCell = (index: number, key: string, value: string) =>
		patchPart(index, (state) => ({ ...state, cells: { ...state.cells, [key]: value } }));

	// ── Dictation: one target, like every question surface. Text parts own
	// the last-focused field; with no text part (or when thinking is
	// focused) speech lands in "Your thinking". ──
	const firstTextIdx = parts.findIndex((part) => part.preset === "text");
	const dictTargetRef = useRef<{ kind: "part"; index: number } | { kind: "thinking" }>(
		firstTextIdx >= 0 ? { kind: "part", index: firstTextIdx } : { kind: "thinking" },
	);
	const appendDictation = useCallback(
		(text: string) => {
			const target = dictTargetRef.current;
			if (target.kind === "thinking") {
				const value = joinDictation(thinkingRef.current, text);
				thinkingRef.current = value;
				setThinking(value);
				return;
			}
			const index = target.index;
			setStates((prev) =>
				prev.map((state, i) => (i === index ? { ...state, text: joinDictation(state.text, text) } : state)),
			);
		},
		[setStates],
	);
	useDictationTarget(appendDictation, dictationClaim);

	const allAnswered = parts.every((part, i) => askPartComplete(part, states[i]));

	const doSubmit = () => {
		if (compactionRunning) return;
		const current = statesRef.current;
		if (!parts.every((part, i) => askPartComplete(part, current[i]))) return;
		const question: QuestionData = {
			id: toolCallId,
			kind: "ask",
			question: input.question,
			context: input.details,
			mode: "text",
			options: [],
			createdAt: new Date().toISOString(),
		};
		onSaveDraft?.({
			selection: emptyDockSelection(),
			thinking: thinkingRef.current,
			other: "",
			text: JSON.stringify({ askParts: current }),
			confidenceIndex: DEFAULT_CONFIDENCE_INDEX,
		});
		onSubmit(
			buildAnswer(
				question,
				{
					partAnswers: parts.map((part, i) =>
						buildAskPartAnswer(part, current[i] ?? emptyPartState()),
					),
					thinking: thinkingRef.current.trim() || undefined,
				},
				"ask_user_question",
			),
		);
	};

	const submit = () => {
		if (compactionRunning) return;
		if (!isDictationActive()) {
			doSubmit();
			return;
		}
		void finishDictation().then(doSubmit);
	};

	const fieldKeyDown = (e: ReactKeyboardEvent) => {
		if (e.key === "Escape" && onEscape) {
			e.preventDefault();
			e.stopPropagation();
			onEscape();
			return;
		}
		if (e.key === "Enter") {
			e.preventDefault();
			submit();
		}
	};

	return (
		<div data-testid="question-dock">
			<div
				data-dock-scroll-area=""
				data-session-find-root=""
				className="max-h-[var(--dock-max-h,55dvh)] overflow-y-auto px-4 pt-3"
			>
				<div className="mb-1 text-xs font-medium text-muted-foreground">Question</div>
				<div className="mb-3 font-medium">
					<ToolContentResponse>{input.question}</ToolContentResponse>
				</div>
				{input.details && (
					<div className="mb-3 text-sm text-muted-foreground">
						<ToolContentResponse>{input.details}</ToolContentResponse>
					</div>
				)}
				<div className="flex flex-col gap-4 pb-2">
					{parts.map((part, index) => {
						const state = states[index] ?? emptyPartState();
						return (
							<div key={index} data-testid="ask-part" data-preset={part.preset}>
								<div className="mb-1.5 text-sm font-medium">
									<ToolContentResponse>{part.prompt}</ToolContentResponse>
								</div>
								{part.preset === "choice" || part.preset === "yesno" ? (
									<ChoicePart
										part={part}
										state={state}
										onToggle={(optionIndex) => togglePick(index, optionIndex)}
										onToggleOther={() => toggleOther(index)}
										onOther={(value) => {
											patchPart(index, (s) =>
												s.otherSelected
													? { ...s, other: value }
													: {
															...s,
															other: value,
															...(part.preset === "choice" && part.multiSelect
																? {}
																: { selected: [] }),
															otherSelected: true,
														},
											);
										}}
										onEnter={submit}
										onEscape={onEscape}
									/>
								) : part.preset === "scale" ? (
									<ScalePart part={part} state={state} onPick={(value) => setScale(index, value)} />
								) : part.preset === "text" ? (
									<TextPart
										part={part}
										state={state}
										onText={(value) => setText(index, value)}
										onFocus={() => {
											dictTargetRef.current = { kind: "part", index };
										}}
										onKeyDown={fieldKeyDown}
									/>
								) : (
									<TablePart
										part={part}
										state={state}
										onCell={(key, value) => setCell(index, key, value)}
										onKeyDown={fieldKeyDown}
									/>
								)}
							</div>
						);
					})}
				</div>
			</div>

			<form
				className="border-t border-border/60 p-1.5"
				onSubmit={(e) => {
					e.preventDefault();
					submit();
				}}
			>
				<div className="rounded-md border border-border/70 bg-background/60 transition-colors focus-within:border-primary/50">
					<div className="px-2.5 pt-2 text-xs font-medium text-muted-foreground">Your thinking</div>
					<PathInput
						value={thinking}
						onValueChange={(value) => {
							thinkingRef.current = value;
							setThinking(value);
						}}
						onFocus={() => {
							dictTargetRef.current = { kind: "thinking" };
						}}
						onKeyDown={(e) => {
							if (e.key === "Escape" && onEscape) {
								e.preventDefault();
								e.stopPropagation();
								onEscape();
								return;
							}
							if (e.key === "Enter" && (!e.shiftKey || e.metaKey || e.ctrlKey)) {
								e.preventDefault();
								submit();
							}
						}}
						placeholder="Anything to add? Optional."
						className="field-sizing-content lh-input max-h-48 min-h-10 w-full resize-none bg-transparent px-2.5 py-2 outline-none placeholder:text-muted-foreground/70"
					/>
					<div className="flex items-center justify-between gap-2 p-1">
						<span aria-hidden className="min-w-0 truncate pl-1.5 text-xs text-muted-foreground">
							{compactionRunning ? "compacting session…" : "Answer every part, then submit."}
						</span>
						<Button
							type="submit"
							disabled={!allAnswered || compactionRunning}
							className="ml-auto h-9 rounded-md px-3.5 text-sm font-medium"
						>
							Submit answer
						</Button>
					</div>
				</div>
			</form>
		</div>
	);
}

/** The radio/checkbox row shared by choice and yes/no parts. */
function ChoicePart({
	part,
	state,
	onToggle,
	onToggleOther,
	onOther,
	onEnter,
	onEscape,
}: {
	part: AskPartInput;
	state: PartState;
	onToggle: (optionIndex: number) => void;
	onToggleOther: () => void;
	onOther: (value: string) => void;
	onEnter: () => void;
	onEscape?: () => void;
}) {
	const options = part.preset === "yesno" ? YES_NO_OPTIONS : (part.options ?? []);
	const multi = part.preset === "choice" && part.multiSelect === true;
	return (
		<div className="flex flex-col gap-2" role={multi ? "group" : "radiogroup"}>
			{options.map((option, i) => {
				const selected = state.selected.includes(i);
				return (
					<button
						key={`${option.label}-${i}`}
						type="button"
						role={multi ? "checkbox" : "radio"}
						aria-checked={selected}
						onClick={() => onToggle(i)}
						className={cn(
							"flex items-start gap-3 rounded-lg border px-3 py-2 text-left text-sm transition-colors",
							selected ? "border-primary bg-accent" : "hover:bg-accent/50",
						)}
					>
						<span
							className={cn(
								"mt-0.5 flex size-4 shrink-0 items-center justify-center border",
								multi ? "rounded-sm" : "rounded-full",
								selected ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/40",
							)}
						>
							{selected && (
								<span className={cn(multi ? "text-base leading-none" : "size-1.5 rounded-full bg-current")}>
									{multi ? "✓" : ""}
								</span>
							)}
						</span>
						<span>
							<ToolContentResponse>{option.label}</ToolContentResponse>
							{"description" in option && option.description && (
								<ToolContentResponse className="lh-prose block text-xs text-muted-foreground">
									{option.description}
								</ToolContentResponse>
							)}
						</span>
					</button>
				);
			})}
			<div
				role={multi ? "checkbox" : "radio"}
				aria-checked={state.otherSelected}
				data-testid="part-other"
				onClick={onToggleOther}
				className={cn(
					"flex items-start gap-3 rounded-lg border px-3 py-2 text-left text-sm transition-colors",
					state.otherSelected ? "border-primary bg-accent" : "border-dashed hover:bg-accent/50",
				)}
			>
				<span
					className={cn(
						"mt-0.5 flex size-4 shrink-0 items-center justify-center border",
						multi ? "rounded-sm" : "rounded-full",
						state.otherSelected
							? "border-primary bg-primary text-primary-foreground"
							: "border-muted-foreground/40",
					)}
				>
					{state.otherSelected && (
						<span className={cn(multi ? "text-base leading-none" : "size-1.5 rounded-full bg-current")}>
							{multi ? "✓" : ""}
						</span>
					)}
				</span>
				<PathInput
					singleLine
					value={state.other}
					onValueChange={onOther}
					onKeyDown={(e) => {
						if (e.key === "Escape") {
							e.preventDefault();
							e.stopPropagation();
							(e.currentTarget as HTMLElement).blur();
							onEscape?.();
							return;
						}
						if (e.key === "Enter") {
							e.preventDefault();
							onEnter();
						}
					}}
					onClick={(e) => e.stopPropagation()}
					placeholder="Type your own answer…"
					className="lh-input w-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
				/>
			</div>
		</div>
	);
}

/** 1–5 buttons with optional end anchors. Numbers are the answer; the
 *  anchors tell the learner what the ends mean. */
function ScalePart({
	part,
	state,
	onPick,
}: {
	part: AskPartInput;
	state: PartState;
	onPick: (value: number) => void;
}) {
	return (
		<div>
			<div className="flex gap-2" role="radiogroup">
				{[1, 2, 3, 4, 5].map((value) => {
					const selected = state.scale === value;
					return (
						<button
							key={value}
							type="button"
							role="radio"
							aria-checked={selected}
							onClick={() => onPick(value)}
							className={cn(
								"flex h-10 flex-1 items-center justify-center rounded-lg border font-mono text-sm transition-colors",
								selected
									? "border-primary bg-primary text-primary-foreground"
									: "hover:bg-accent/50",
							)}
						>
							{value}
						</button>
					);
				})}
			</div>
			{(part.minLabel || part.maxLabel) && (
				<div className="mt-1 flex justify-between text-xs text-muted-foreground">
					<span>{part.minLabel ?? ""}</span>
					<span>{part.maxLabel ?? ""}</span>
				</div>
			)}
		</div>
	);
}

/** A short answer with optional quick-pick chips: clicking a chip fills the
 *  field, so the common answers never need typing. */
function TextPart({
	part,
	state,
	onText,
	onFocus,
	onKeyDown,
}: {
	part: AskPartInput;
	state: PartState;
	onText: (value: string) => void;
	onFocus: () => void;
	onKeyDown: (e: ReactKeyboardEvent) => void;
}) {
	const chips = part.chips ?? [];
	return (
		<div>
			{chips.length > 0 && (
				<div className="mb-2 flex flex-wrap gap-1.5">
					{chips.map((chip, chipIndex) => (
						<button
							key={`${chip}-${chipIndex}`}
							type="button"
							aria-pressed={state.text === chip}
							onClick={() => onText(chip)}
							className={cn(
								"rounded-full border px-2.5 py-1 text-xs transition-colors",
								state.text === chip
									? "border-primary bg-primary text-primary-foreground"
									: "hover:bg-accent/50",
							)}
						>
							{chip}
						</button>
					))}
				</div>
			)}
			<PathInput
				singleLine
				value={state.text}
				onValueChange={onText}
				onFocus={onFocus}
				onKeyDown={onKeyDown}
				placeholder="Type your answer…"
				className="lh-input w-full rounded-md border border-border/70 bg-background/60 px-2.5 py-2 text-sm outline-none transition-colors focus:border-primary/50 placeholder:text-muted-foreground"
			/>
		</div>
	);
}

/** Rows × columns. A column with fixed choices renders a picker in every
 *  cell; without them it is a short-text cell. Every cell is required —
 *  the table IS the answer. */
function TablePart({
	part,
	state,
	onCell,
	onKeyDown,
}: {
	part: AskPartInput;
	state: PartState;
	onCell: (key: string, value: string) => void;
	onKeyDown: (e: ReactKeyboardEvent) => void;
}) {
	const rows = part.rows ?? [];
	const columns = part.columns ?? [];
	return (
		<div className="overflow-x-auto rounded-lg border border-border/70">
			<table className="w-full border-collapse text-sm">
				<thead>
					<tr className="bg-muted/40">
						<th scope="col" className="px-2 py-1.5 text-left" />
						{columns.map((column, ci) => (
							<th key={ci} scope="col" className="px-2 py-1.5 text-left font-medium">
								<ToolContentResponse>{column.label}</ToolContentResponse>
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{rows.map((row, ri) => (
						<tr key={ri} className="border-t border-border/60">
							<th scope="row" className="px-2 py-1 text-left font-medium">
								<ToolContentResponse>{row}</ToolContentResponse>
							</th>
							{columns.map((column, ci) => {
								const key = `${ri}:${ci}`;
								const label = `${row} — ${column.label}`;
								if (column.options && column.options.length > 0) {
									return (
										<td key={ci} className="p-1">
											<select
												aria-label={label}
												value={state.cells[key] ?? ""}
												onChange={(e) => onCell(key, e.target.value)}
												className="lh-input w-full rounded-md border border-border/70 bg-background px-2 py-1.5 text-sm outline-none focus:border-primary/50"
											>
												<option value="">Choose…</option>
												{column.options.map((choice) => (
													<option key={choice} value={choice}>
														{choice}
													</option>
												))}
											</select>
										</td>
									);
								}
								return (
									<td key={ci} className="p-1">
										<input
											type="text"
											aria-label={label}
											value={state.cells[key] ?? ""}
											onChange={(e) => onCell(key, e.target.value)}
											onKeyDown={onKeyDown}
											placeholder="—"
											className="lh-input w-full rounded-md border border-border/70 bg-background px-2 py-1.5 text-sm outline-none focus:border-primary/50 placeholder:text-muted-foreground"
										/>
									</td>
								);
							})}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}