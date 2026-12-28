"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { CheckIcon, MinusIcon, WaypointsIcon } from "lucide-react";
import {
	apSessionTopics,
	askedTopic,
	derivedNodeStatus,
	derivePlanStatuses,
	testSessionTopics,
	type ApCourseRecord,
	type ApSitting,
	type LhViewMessage,
	type PlanTree,
	type SessionTopics,
	type TestRecord,
} from "@/src/core";
import { GRAPH_PAD, latestTree, PlanDiagram, topoFor } from "@/components/plan-block";
import { useServerEvent, useServerResync } from "@/components/server-events";
import { Hint } from "@/components/ui/hint";
import { cn } from "@/lib/utils";

/**
 * THE PLAN CARD: the session's plan, always in the bottom-right corner
 * (owner, 2026-12-27; replaces the marginalia, which showed only while a
 * question was open in a very wide window). A lesson shows its map; a practice
 * session, which has no map, lists its topics. It shrinks to a pill, and
 * starts as one where there is no room beside the dock.
 */

/** Room beside the dock below which the card starts as a pill. */
export const PLAN_CARD_MIN_W = 168;
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
const SHRUNK_KEY = "lh:plan-card-shrunk";

export type SessionPlan =
	| { kind: "map"; tree: PlanTree; now: string; started: boolean; position: number; statuses: ReturnType<typeof derivePlanStatuses> }
	| ({ kind: "topics" } & SessionTopics);

/** A lesson's plan, or null until the tutor has made one. */
export function lessonPlan(messages: readonly LhViewMessage[]): SessionPlan | null {
	const tree = latestTree(messages);
	if (!tree || tree.nodes.length === 0) return null;
	const statuses = derivePlanStatuses(tree, messages as Parameters<typeof derivePlanStatuses>[1]);
	const current = tree.nodes.find((node) => node.id === statuses.current);
	const reached = tree.nodes.filter((node) => derivedNodeStatus(statuses, node.id) !== "upcoming").length;
	return {
		kind: "map",
		tree,
		statuses,
		now: (current ?? topoFor(tree.nodes, tree.edges).order[0]!).title,
		started: current !== undefined,
		position: reached,
	};
}

/** The plan of any session: a lesson's map from its transcript, a practice
 *  session's topics from its test or course record. */
export function useSessionPlan({ messages, chatId, testId, apCourseId, apSitting }: {
	messages: readonly LhViewMessage[];
	chatId: string;
	/** Test prep sessions only. */
	testId?: string;
	/** AP practice sittings only. */
	apCourseId?: string;
	apSitting?: ApSitting;
}): SessionPlan | null {
	const source = testId
		? `/api/tests/${encodeURIComponent(testId)}`
		: apCourseId && apSitting
			? `/api/ap/${encodeURIComponent(apCourseId)}`
			: null;
	const [record, setRecord] = useState<TestRecord | ApCourseRecord | null>(null);
	const load = useCallback(async () => {
		if (!source) return;
		try {
			const res = await fetch(source, { cache: "no-store" });
			const next = res.ok ? ((await res.json()) as TestRecord | ApCourseRecord) : null;
			// Two reads can finish out of order; the older one must not win.
			if (next) setRecord((held) => (held && held.updatedAt > next.updatedAt ? held : next));
		} catch {
			// A failed read keeps the last list; the next event retries.
		}
	}, [source]);
	useEffect(() => { void load(); }, [load]);
	useServerEvent("tests-changed", () => { if (testId) void load(); });
	useServerEvent("ap-changed", () => { if (!testId) void load(); });
	useServerResync(() => void load());

	return useMemo(() => {
		if (!source) return lessonPlan(messages);
		if (!record) return null;
		const asked = askedTopic(messages);
		const topics = testId
			? testSessionTopics(record as TestRecord, chatId, asked)
			: apSessionTopics(record as ApCourseRecord, apSitting!, chatId, asked);
		return topics && { kind: "topics", ...topics };
	}, [source, record, messages, testId, apSitting, chatId]);
}

/** "Idea 5 of 12" for a lesson, "7 of 18 questions" for practice. */
export function planCount(plan: SessionPlan): string {
	if (plan.kind === "topics") return `${plan.done} of ${plan.total} ${plan.unit}`;
	return plan.started ? `Idea ${plan.position} of ${plan.tree.nodes.length}` : plan.tree.nodes.length === 1 ? "1 idea" : `${plan.tree.nodes.length} ideas`;
}

export function PlanCard({ plan, onOpenPlan, onShrink, className, style }: {
	plan: SessionPlan;
	onOpenPlan: () => void;
	onShrink: () => void;
	className?: string;
	style?: CSSProperties;
}) {
	return (
		<section
			style={style}
			data-testid="plan-card"
			aria-label="Your plan"
			className={cn("pointer-events-auto flex min-h-0 flex-col overflow-hidden rounded-lg border bg-card shadow-sm", className)}
		>
			<header className="flex items-center gap-1.5 border-b border-border/60 py-1 pl-2.5 pr-1 text-xs font-medium text-muted-foreground">
				<WaypointsIcon className="size-3.5 shrink-0 text-primary" aria-hidden />
				<span className="min-w-0 flex-1 truncate tabular-nums">{planCount(plan)}</span>
				<Hint label="Shrink the plan" side="top">
					<button
						type="button"
						aria-label="Shrink the plan"
						onClick={onShrink}
						className="flex size-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-accent hover:text-foreground pointer-coarse:size-9"
					>
						<MinusIcon className="size-3.5" />
					</button>
				</Hint>
			</header>
			{plan.kind === "map" ? <LessonMap plan={plan} onOpenPlan={onOpenPlan} /> : <TopicList plan={plan} />}
		</section>
	);
}

function LessonMap({ plan, onOpenPlan }: { plan: SessionPlan & { kind: "map" }; onOpenPlan: () => void }) {
	const markerId = useId().replace(/[^a-zA-Z0-9-]/g, "");
	return (
		<button
			type="button"
			data-testid="plan-card-open"
			aria-label={`Open the full plan. ${plan.started ? "Now" : "First"}: ${plan.now}`}
			onClick={onOpenPlan}
			className="flex min-h-0 flex-1 cursor-pointer flex-col text-left transition-colors hover:bg-accent/40"
		>
			<span className="px-2.5 pt-1.5 text-xs leading-snug">
				<span className="text-muted-foreground">{plan.started ? "Now" : "First"}</span>
				<span className="line-clamp-2 font-medium text-foreground">{plan.now}</span>
			</span>
			<span className="block min-h-16 flex-1 p-1.5" aria-hidden>
				<PlanDiagram
					nodes={plan.tree.nodes}
					edges={plan.tree.edges}
					statusOf={(id) => derivedNodeStatus(plan.statuses, id)}
					glowId={plan.statuses.current}
					markerId={markerId}
					pad={GRAPH_PAD}
					mini
				/>
			</span>
		</button>
	);
}

function TopicList({ plan }: { plan: SessionPlan & { kind: "topics" } }) {
	const list = useRef<HTMLDivElement>(null);
	const now = plan.topics.findIndex((topic) => topic.state === "current");
	useEffect(() => {
		// Only the list scrolls: scrollIntoView would move the lesson too.
		const el = list.current;
		const row = el?.querySelector<HTMLElement>('[data-state="current"]') ?? el?.querySelector<HTMLElement>('[data-state="upcoming"]');
		if (el && row) el.scrollTop = row.offsetTop - el.clientHeight / 3;
	}, [now, plan.topics.length]);
	return (
		<div ref={list} tabIndex={0} aria-label="Topics in this session" className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain py-1.5 text-xs">
			{plan.topics.map((topic, i) => (
				<div key={topic.id}>
					{topic.group !== plan.topics[i - 1]?.group && (
						<div className="px-2.5 pb-0.5 pt-1.5 font-medium text-muted-foreground">{topic.group}</div>
					)}
					<div
						data-state={topic.state}
						aria-current={topic.state === "current" ? "step" : undefined}
						className={cn(
							"flex gap-1.5 px-2.5 py-0.5 leading-snug",
							topic.state === "current" ? "bg-amber-400/20 font-medium text-foreground" : "text-muted-foreground",
						)}
					>
						<span className="flex h-[1.4em] w-3 shrink-0 items-center justify-center">
							{topic.state === "done"
								? <CheckIcon className="size-3 text-green-600 dark:text-green-500" aria-label="Done" />
								: <span className={cn("size-1.5 rounded-full", topic.state === "current" ? "bg-amber-500" : "bg-border")} />}
						</span>
						<span className="line-clamp-2 min-w-0 break-words" title={topic.title}>{topic.title}</span>
					</div>
				</div>
			))}
		</div>
	);
}

export function PlanPill({ plan, onOpen }: { plan: SessionPlan; onOpen: () => void }) {
	return (
		<Hint label="Show the plan" side="top">
			<button
				type="button"
				data-testid="plan-pill"
				aria-label={`Show the plan: ${planCount(plan)}`}
				onClick={onOpen}
				className="pointer-events-auto flex h-8 items-center gap-1.5 rounded-full border bg-card px-3 text-xs font-medium tabular-nums text-muted-foreground shadow-sm transition-colors hover:text-foreground pointer-coarse:h-10"
			>
				<WaypointsIcon className="size-3.5 text-primary" aria-hidden />
				{plan.kind === "map" ? `${plan.position}/${plan.tree.nodes.length}` : `${plan.done}/${plan.total}`}
			</button>
		</Hint>
	);
}

/** Whether the card is shrunk. Beside the dock the choice is remembered on
 *  this computer; without that room the card would cover the lesson, so it
 *  starts shrunk and opening it lasts for the visit. */
export function usePlanCardShrunk(roomy: boolean): [boolean, (shrunk: boolean) => void] {
	const [beside, setBeside] = useState(false);
	const [over, setOver] = useState(true);
	// Before the first paint, or a shrunk card would flash open.
	useIsoLayoutEffect(() => {
		try { setBeside(localStorage.getItem(SHRUNK_KEY) === "1"); } catch { /* storage blocked: shown */ }
	}, []);
	const set = useCallback((shrunk: boolean) => {
		if (!roomy) return setOver(shrunk);
		setBeside(shrunk);
		try { localStorage.setItem(SHRUNK_KEY, shrunk ? "1" : "0"); } catch { /* storage blocked: this visit only */ }
	}, [roomy]);
	return [roomy ? beside : over, set];
}
