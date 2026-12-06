"use client";

import { useContext, useEffect, useState } from "react";

import { ChatActionsContext } from "@/components/chat";
import { CoverageLine } from "@/components/test-prep/coverage-line";
import { LeftOutList } from "@/components/test-prep/left-out-list";
import { PlanEditor } from "@/components/test-prep/plan-editor";
import { promoteIntoDraft } from "@/src/core";
import type {
	ArtifactPartProps,
	LeftOutItem,
	LhViewMessage,
	PlanDraftSection,
	TestSection,
	TestRecord,
} from "@/src/core";

/**
 * The plan-review card (test prep, 2026-11-10): the `propose_plan` artifact.
 *
 * It renders the LATEST test record, never the tool call's arguments — a
 * draft the learner already edited (or a plan confirmed in an earlier turn)
 * must not snap back to the model's original proposal. The record arrives
 * through the session: ChatActionsContext gives the chat id (the demo card's
 * seam), the chat record carries `testId`, and GET /api/tests/[id]/plan
 * serves the saved record.
 *
 * Each point shows the outline line/slide it came from in muted text, so
 * missing coverage is easy to spot. Editing lives in PlanEditor (reused by
 * the readiness view). Confirm sends ONE PUT (confirm:true) and then ONE
 * learner message through the session's normal send path, which lets the
 * agent move on to the first sitting. A confirmed plan collapses to a
 * summary with a link back to the readiness page.
 *
 * Revisions: a later propose_plan supersedes every earlier proposal. Only
 * the latest propose_plan part may show the editor/Confirm while the plan is
 * unconfirmed (the record is the single latest saved revision, so an earlier
 * card showing it would let the learner "confirm" a scope that no longer
 * matches its own message); earlier parts collapse to one muted line.
 *
 * AP (2026-11-13) reuses the whole behaviour through `config`: the words
 * become unit/topic, the chat link field is `apCourseId`, and the endpoints
 * live under /api/ap and /ap. The default config is exactly Test prep's
 * rendering.
 */

/** The record shape both records share — the fields this card renders. */
type PlanRecord = Pick<
	TestRecord,
	"id" | "title" | "planConfirmed" | "sections" | "leftOut" | "sweep"
>;

export interface PlanReviewConfig {
	/** The tool whose settled parts are the proposals. */
	toolName: string;
	/** Every tool part that supersedes an earlier proposal. Defaults to
	 *  [toolName]; Test prep adds the sweep, which proposes a plan without
	 *  calling propose_plan. */
	proposalToolNames?: string[];
	/** The chat record field carrying the linked record's id. */
	chatKey: "testId" | "apCourseId";
	/** e.g. "/api/tests" — the record's plan route base. */
	apiBase: string;
	/** e.g. "/tests" — the record's page base. */
	pageBase: string;
	sectionLabel: string;
	pointLabel: string;
	/** Points carry an editable checklist of items (Test prep). AP topics are
	 *  their own single item, so the AP card turns this off. */
	checklist: boolean;
	submitLabel: string;
	proposedTitle: string;
	confirmedTitle: string;
	/** How to change a confirmed plan: the tutor revises it in chat. */
	confirmedHint: string;
	openPage: string;
	/** Optional: the revision sheet's page, linked beside Open readiness
	 *  once the plan is confirmed (test prep only). */
	sheetPage?: (id: string) => string;
	sheetLabel?: string;
	superseded: string;
	loading: string;
	notLinked: string;
	loadError: string;
	unavailable: string;
	saveError: string;
	confirmMessage: string;
	instruction: string;
	/** Optional last look at the draft before it is PUT. Test prep leaves it
	 *  unset; the AP card fills a learner-added topic's missing source. */
	prepareDraft?: (sections: PlanDraftSection[]) => PlanDraftSection[];
}

export const TEST_PREP_PLAN_CONFIG: PlanReviewConfig = {
	toolName: "propose_plan",
	// A completed material sweep writes the same saved plan, so it is a
	// proposal too: an earlier propose_plan card must collapse under it.
	proposalToolNames: ["propose_plan", "sweep_materials"],
	chatKey: "testId",
	apiBase: "/api/tests",
	pageBase: "/tests",
	sectionLabel: "section",
	pointLabel: "point",
	checklist: true,
	submitLabel: "Confirm plan",
	proposedTitle: "Proposed plan",
	confirmedTitle: "Plan confirmed",
	confirmedHint: "To change it, ask the tutor in chat — it revises the plan and you confirm the revision.",
	openPage: "Open readiness",
	sheetPage: (id) => `/tests/${id}/cheat-sheet`,
	sheetLabel: "Cheat sheet",
	superseded: "This plan was revised below.",
	loading: "Loading the plan…",
	notLinked: "This session is not linked to a test.",
	loadError: "Could not load the test plan.",
	unavailable: "The plan is unavailable.",
	saveError: "The plan could not be saved.",
	confirmMessage: "I've confirmed the plan.",
	instruction:
		"Check every point against your outline — each one shows the line or slide it came from. Edit anything that is off, then confirm.",
};

/** The latest proposal call in the session view, or null when the context
 *  has no view (tests/previews keep the card interactive). */
function latestProposalCallId(
	messages: readonly LhViewMessage[] | undefined,
	toolNames: readonly string[],
): string | null {
	if (!messages) return null;
	const types = new Set(toolNames.map((name) => `tool-${name}`));
	for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
		const parts = messages[messageIndex]?.parts ?? [];
		for (let partIndex = parts.length - 1; partIndex >= 0; partIndex--) {
			const candidate = parts[partIndex];
			// Only a SETTLED call saved a revision; a failed/interrupted call
			// (output-error, input-available) never superseded the record.
			if (
				candidate?.type !== undefined &&
				types.has(candidate.type) &&
				candidate.state === "output-available" &&
				typeof candidate.toolCallId === "string"
			) {
				return candidate.toolCallId;
			}
		}
	}
	return null;
}

type PlanSections = TestRecord["sections"];

function toDraft(sections: PlanSections): PlanDraftSection[] {
	return sections.map((section) => ({
		id: section.id,
		title: section.title,
		points: section.points.map((point) => ({
			id: point.id,
			text: point.text,
			source: point.source,
			items: point.items.map((item) => ({ id: item.id, text: item.text })),
		})),
	}));
}

function errorText(reason: unknown, fallback: string): string {
	return reason instanceof Error && reason.message !== "" ? reason.message : fallback;
}

/** Does the draft being saved still hold this promoted item as a point? A
 *  promotion only prunes it from Left out when the point survived to save. */
function draftContains(sections: PlanDraftSection[], item: LeftOutItem): boolean {
	const text = item.text.trim();
	const source = item.source.trim();
	return sections.some((section) =>
		section.points.some((point) => point.text.trim() === text && point.source.trim() === source),
	);
}

function countLine(config: PlanReviewConfig, sections: PlanDraftSection[] | TestSection[]): string {
	const points = sections.reduce((total, section) => total + section.points.length, 0);
	const line = `${sections.length} ${sections.length === 1 ? config.sectionLabel : `${config.sectionLabel}s`} · ${points} ${
		points === 1 ? config.pointLabel : `${config.pointLabel}s`
	}`;
	if (!config.checklist) return line;
	const items = sections.reduce(
		(total, section) => total + section.points.reduce((sum, point) => sum + point.items.length, 0),
		0,
	);
	return `${line} · ${items} ${items === 1 ? "item" : "items"}`;
}

export function PlanReviewCard({
	part,
	config = TEST_PREP_PLAN_CONFIG,
}: ArtifactPartProps & { config?: PlanReviewConfig }) {
	const actions = useContext(ChatActionsContext);
	const chatId = actions?.chatId;
	const [record, setRecord] = useState<PlanRecord | null>(null);
	const [linkedId, setLinkedId] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	/** The editor's draft lives here so Promote can insert into it. */
	const [draft, setDraft] = useState<PlanDraftSection[] | null>(null);
	/** Left-out items the learner promoted or dismissed in this card. */
	const [hiddenLeftOut, setHiddenLeftOut] = useState<string[]>([]);

	useEffect(() => {
		if (!chatId) {
			setLoading(false);
			return;
		}
		let alive = true;
		(async () => {
			try {
				const chatResponse = await fetch(`/api/chats/${chatId}`);
				if (!chatResponse.ok) throw new Error("Could not load this session.");
				const chat = (await chatResponse.json()) as Record<string, unknown>;
				const id = chat[config.chatKey];
				if (typeof id !== "string" || id === "") {
					throw new Error(config.notLinked);
				}
				if (!alive) return;
				setLinkedId(id);

				const recordResponse = await fetch(`${config.apiBase}/${id}/plan`);
				if (!recordResponse.ok) throw new Error(config.loadError);
				const loaded = (await recordResponse.json()) as PlanRecord;
				if (alive) {
					setRecord(loaded);
					setDraft(toDraft(loaded.sections));
				}
			} catch (reason) {
				if (alive) setError(errorText(reason, config.loadError));
			} finally {
				if (alive) setLoading(false);
			}
		})();
		return () => {
			alive = false;
		};
	}, [chatId, config]);

	// A sweep writes the proposal when it finishes: while it is still running
	// and no sections exist yet, poll the plan so the card fills in without a
	// manual reload. Once sections exist (a re-sweep over a confirmed plan) the
	// card must NOT poll — a poll would wipe the learner's in-progress edits.
	const sweepRunning = record?.sweep?.status === "running" && record.sections.length === 0;
	useEffect(() => {
		if (!linkedId || !sweepRunning) return;
		let alive = true;
		const timer = setInterval(async () => {
			try {
				const response = await fetch(`${config.apiBase}/${linkedId}/plan`);
				if (!response.ok || !alive) return;
				const loaded = (await response.json()) as PlanRecord;
				if (!alive) return;
				setRecord(loaded);
				setDraft(toDraft(loaded.sections));
			} catch {
				// Transient poll failure: keep the last good record.
			}
		}, 2000);
		return () => {
			alive = false;
			clearInterval(timer);
		};
	}, [linkedId, sweepRunning, config.apiBase]);

	const latestProposalId = latestProposalCallId(
		actions?.messages,
		config.proposalToolNames ?? [config.toolName],
	);
	const isLatestProposal = latestProposalId === null || latestProposalId === part.toolCallId;

	/** Move one left-out item into its suggested section of the draft and
	 *  hide it locally; the next save prunes it from the stored list. */
	function promote(item: LeftOutItem): void {
		if (!draft) return;
		setDraft(promoteIntoDraft(draft, item));
		setHiddenLeftOut((current) => [...current, item.id]);
	}

	async function save(sections: PlanDraftSection[], confirm: boolean): Promise<void> {
		if (!linkedId) return;
		setSaving(true);
		setError(null);
		try {
			const draft = config.prepareDraft ? config.prepareDraft(sections) : sections;
			const body: Record<string, unknown> = { sections: draft, confirm };
			if (record?.leftOut !== undefined) {
				// A promoted item leaves Left out only when the point it became
				// is actually in the saved draft; if the learner deleted it
				// again, the item stays recoverable.
				body.leftOut = record.leftOut.filter(
					(item) => !hiddenLeftOut.includes(item.id) || !draftContains(draft, item),
				);
			}
			const response = await fetch(`${config.apiBase}/${linkedId}/plan`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
			if (!response.ok) {
				const payload = (await response.json().catch(() => null)) as {
					problems?: unknown;
					error?: unknown;
				} | null;
				const problems = Array.isArray(payload?.problems)
					? payload.problems.filter((problem): problem is string => typeof problem === "string")
					: [];
				throw new Error(
					problems.length > 0
						? problems.join(" ")
						: typeof payload?.error === "string"
							? payload.error
							: config.saveError,
				);
			}
			const saved = (await response.json()) as PlanRecord;
			setRecord(saved);
			setDraft(toDraft(saved.sections));
			setHiddenLeftOut([]);
			if (confirm) actions?.sendText(config.confirmMessage);
		} catch (reason) {
			setError(errorText(reason, config.saveError));
		} finally {
			setSaving(false);
		}
	}

	// A tool part that has not finished has no saved plan to show yet.
	if (part.state !== "output-available" || !chatId) return null;

	if (loading) {
		return (
			<div data-testid="plan-review-card" className="my-1 rounded-xl border bg-card p-4 text-sm text-muted-foreground">
				{config.loading}
			</div>
		);
	}

	if (!record) {
		return (
			<div data-testid="plan-review-card" className="my-1 rounded-xl border bg-card p-4 text-sm text-muted-foreground">
				{error ?? config.unavailable}
			</div>
		);
	}

	if (!isLatestProposal) {
		return (
			<div data-testid="plan-superseded" className="my-1 px-1 text-sm text-muted-foreground/70">
				{config.superseded}
			</div>
		);
	}

	if (record.planConfirmed) {
		return (
			<div data-testid="plan-confirmed" className="my-1 rounded-xl border bg-card p-4">
				<div className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
					{config.confirmedTitle}
				</div>
				<div className="text-[15px] font-medium">{record.title}</div>
				<div className="mt-0.5 text-sm text-muted-foreground">
					{countLine(config, record.sections)}
				</div>
				<div className="mt-1 text-sm text-muted-foreground">{config.confirmedHint}</div>
				<div className="mt-2 flex flex-wrap gap-4">
					<a
						href={`${config.pageBase}/${record.id}`}
						className="inline-block text-sm font-medium text-primary underline-offset-4 hover:underline"
					>
						{config.openPage}
					</a>
					{config.sheetPage && (
						<a
							href={config.sheetPage(record.id)}
							data-testid="plan-cheat-sheet-link"
							className="inline-block text-sm font-medium text-primary underline-offset-4 hover:underline"
						>
							{config.sheetLabel ?? "Cheat sheet"}
						</a>
					)}
				</div>
			</div>
		);
	}

	const sweeping = record.sweep?.status === "running" && record.sections.length === 0;
	const sweepFailed = record.sweep?.status === "error" && record.sections.length === 0;
	const visibleLeftOut = (record.leftOut ?? []).filter((item) => !hiddenLeftOut.includes(item.id));

	return (
		<div data-testid="plan-review-card" className="my-1 rounded-xl border bg-card p-4">
			<div className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
				{config.proposedTitle}
			</div>
			{sweeping ? (
				<p data-testid="sweep-activity" className="text-sm text-muted-foreground">
					{record.sweep?.activity}
				</p>
			) : sweepFailed ? (
				<p data-testid="sweep-error" className="text-sm text-red-500">
					{record.sweep?.error ?? config.unavailable}
				</p>
			) : (
				<>
					<p className="mb-3 text-sm text-muted-foreground">{config.instruction}</p>
					<CoverageLine coverage={record.sweep?.coverage} />
					{draft && (
						<PlanEditor
							draft={draft}
							onDraftChange={setDraft}
							onSave={save}
							saving={saving}
							submitLabel={config.submitLabel}
							sectionLabel={config.sectionLabel}
							pointLabel={config.pointLabel}
							checklist={config.checklist}
						/>
					)}
					<LeftOutList items={visibleLeftOut} onPromote={promote} />
				</>
			)}
			{error && <p className="mt-2 text-sm text-red-500">{error}</p>}
		</div>
	);
}