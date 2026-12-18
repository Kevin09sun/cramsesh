"use client";

import { useEffect } from "react";
import { createPortal } from "react-dom";

import { useBackdropDismiss } from "@/components/backdrop-dismiss";
import { Button } from "@/components/ui/button";
import type { PlanDraftSection } from "@/src/core";

/**
 * The approval pop-up over the chat (owner, 2026-12-18): a finished plan
 * waiting for approval used to sit as a small button at the foot of a long
 * card. The pop-up shows the plan in brief with one large Approve button;
 * "Edit first" closes it and brings the editable card into view.
 *
 * Esc and a click on the scrim close it like "Edit first". Esc is claimed at
 * the document level so it never reaches the chat's global Esc → abort.
 */
export function PlanApprovalBody({
	title,
	readyTitle,
	countLine,
	sections,
	checklist,
	sectionLabel,
	submitLabel,
	saving,
	error,
	onApprove,
	onEdit,
}: {
	title: string;
	readyTitle: string;
	countLine: string;
	sections: PlanDraftSection[];
	checklist: boolean;
	sectionLabel: string;
	submitLabel: string;
	saving: boolean;
	error: string | null;
	onApprove: () => void;
	onEdit: () => void;
}) {
	const backdropDismiss = useBackdropDismiss(onEdit);
	// Test prep lists its question types with their question counts; a plan
	// without checklists (AP) lists its units with their topic counts.
	const rows = checklist
		? sections.flatMap((section) =>
				section.points.map((point) => ({
					text: point.text,
					count: `${point.items.length} ${point.items.length === 1 ? "question" : "questions"}`,
				})),
			)
		: sections.map((section) => ({
				text: section.title.trim() === "" ? `Untitled ${sectionLabel}` : section.title,
				count: `${section.points.length} ${section.points.length === 1 ? "topic" : "topics"}`,
			}));
	return (
		<div
			role="dialog"
			aria-modal="true"
			aria-label={readyTitle}
			data-testid="plan-approval-dialog"
			className="fixed inset-0 z-50 flex items-center justify-center bg-background/80"
			{...backdropDismiss}
		>
			<div
				className="mx-4 flex max-h-[85vh] w-full max-w-md flex-col rounded-lg border bg-card p-5 shadow-lg"
				onClick={(e) => e.stopPropagation()}
			>
				<h2 className="text-lg font-semibold text-card-foreground">{readyTitle}</h2>
				<div className="mt-1 text-sm font-medium">{title}</div>
				<div className="mt-0.5 text-sm text-muted-foreground">{countLine}</div>
				<ul data-testid="plan-approval-rows" className="mt-3 min-h-0 flex-1 space-y-1.5 overflow-y-auto border-t pt-3">
					{rows.map((row, index) => (
						<li key={index} className="flex items-baseline justify-between gap-3 text-sm">
							<span className="min-w-0">{row.text}</span>
							<span className="shrink-0 text-xs text-muted-foreground">{row.count}</span>
						</li>
					))}
				</ul>
				{error && <p className="mt-3 text-sm text-red-500">{error}</p>}
				<div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
					<Button type="button" variant="outline" size="lg" data-testid="plan-approval-edit" onClick={onEdit}>
						Edit first
					</Button>
					<Button type="button" size="lg" data-testid="plan-approval-approve" disabled={saving} onClick={onApprove}>
						{saving ? "Saving…" : submitLabel}
					</Button>
				</div>
			</div>
		</div>
	);
}

export function PlanApprovalDialog(props: Parameters<typeof PlanApprovalBody>[0]) {
	const { onEdit } = props;
	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			// A layer above already took this Esc.
			if (e.key !== "Escape" || e.defaultPrevented) return;
			e.preventDefault();
			e.stopPropagation();
			onEdit();
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [onEdit]);

	if (typeof document === "undefined") return null;
	return createPortal(<PlanApprovalBody {...props} />, document.body);
}
