"use client";

import { XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { PlanDraftItem, PlanDraftSection } from "@/src/core";

/**
 * The plan editor (test prep, 2026-11-10): section titles and point text are
 * inline-editable; points can be added or removed and, unless the plan is one
 * locked section, sections can be added.
 * Each point's `source` stays visible in muted text — the learner audits
 * coverage against the outline, so it is provenance, not an editable field.
 * With `checklist` (Test prep) each point folds its editable checklist behind
 * its fact count, so a plan of a few question-type points stays short to
 * review; without it (AP topics) a point is its own single item, whose text
 * follows the point text on save.
 *
 * Ids are the merge contract: every existing section/point carries its id
 * into the draft sent to onSave, so mergePlan keeps its status/history. New
 * sections and points are sent without ids and are minted by the store.
 *
 * PlanReviewCard approves through this editor; Task 8's readiness view
 * reuses it for "Edit plan".
 */

function capitalise(word: string): string {
	return word.charAt(0).toUpperCase() + word.slice(1);
}

function cloneDraft(sections: PlanDraftSection[]): PlanDraftSection[] {
	return sections.map((section) => ({
		...(section.id === undefined ? {} : { id: section.id }),
		title: section.title,
		points: section.points.map((point) => ({
			...(point.id === undefined ? {} : { id: point.id }),
			text: point.text,
			source: point.source,
			items: point.items.map((item) => ({
				...(item.id === undefined ? {} : { id: item.id }),
				text: item.text,
			})),
		})),
	}));
}

/** The draft as saved: without checklists (AP) a point is its own single
 *  item, whose text follows the point text. Shared by the editor's button and
 *  the approval pop-up, so both save the same thing. */
export function draftForSave(sections: PlanDraftSection[], checklist: boolean): PlanDraftSection[] {
	if (checklist) return sections;
	return sections.map((section) => ({
		...section,
		points: section.points.map((point) => ({
			...point,
			items: [{ ...(point.items[0]?.id === undefined ? {} : { id: point.items[0].id }), text: point.text }],
		})),
	}));
}

export function PlanEditor({
	initial,
	draft,
	onDraftChange,
	onSave,
	saving = false,
	submitLabel = "Approve plan",
	sectionLabel = "section",
	pointLabel = "point",
	checklist = true,
	singleSection = checklist,
}: {
	/** Uncontrolled seed (the readiness view's "Edit plan"). */
	initial?: PlanDraftSection[];
	/** Controlled draft: when present the editor renders exactly this and
	 *  reports every change through onDraftChange. The plan-review card lifts
	 *  its draft this way so Promote can insert into it. */
	draft?: PlanDraftSection[];
	onDraftChange?: (draft: PlanDraftSection[]) => void;
	onSave: (sections: PlanDraftSection[], confirm: boolean) => void;
	saving?: boolean;
	/** The action's label — "Approve plan" on a proposal, "Save plan" when
	 *  the readiness view edits an already-confirmed plan. */
	submitLabel?: string;
	/** The record's own words for its two tiers. Defaults keep Test prep's
	 *  "section"/"point"; the AP course editor passes "unit"/"topic". */
	sectionLabel?: string;
	pointLabel?: string;
	/** Show and edit each point's checklist items. Off for AP, where every
	 *  topic is exactly one item mirroring the topic text. */
	checklist?: boolean;
	/** Lock the plan to its single section: no add/remove section controls.
	 *  On for Test prep (one "Question types" section), off for AP units. */
	singleSection?: boolean;
}) {
	const sectionWord = capitalise(sectionLabel);
	const [internalSections, setInternalSections] = useState<PlanDraftSection[]>(() =>
		cloneDraft(draft ?? initial ?? []),
	);
	const sections = draft ?? internalSections;

	function changeSections(update: (current: PlanDraftSection[]) => PlanDraftSection[]): void {
		const next = update(sections);
		if (draft === undefined) setInternalSections(next);
		else onDraftChange?.(next);
	}

	function editSection(index: number, update: (section: PlanDraftSection) => PlanDraftSection): void {
		changeSections((current) => current.map((section, i) => (i === index ? update(section) : section)));
	}

	function editPoint(
		sectionIndex: number,
		pointIndex: number,
		update: (point: PlanDraftSection["points"][number]) => PlanDraftSection["points"][number],
	): void {
		editSection(sectionIndex, (section) => ({
			...section,
			points: section.points.map((point, i) => (i === pointIndex ? update(point) : point)),
		}));
	}

	function editItems(
		sectionIndex: number,
		pointIndex: number,
		update: (items: PlanDraftItem[]) => PlanDraftItem[],
	): void {
		editPoint(sectionIndex, pointIndex, (point) => ({ ...point, items: update(point.items) }));
	}

	function save(): void {
		onSave(draftForSave(sections, checklist), true);
	}

	return (
		<div data-testid="plan-editor" className="space-y-3">
			{sections.map((section, sectionIndex) => (
				<div key={section.id ?? `section-${sectionIndex}`} className="rounded-lg border bg-background/50 p-3">
					<div className="flex items-start gap-2">
						<Input
							aria-label={`${sectionWord} ${sectionIndex + 1} title`}
							value={section.title}
							placeholder={`${sectionWord} title`}
							onChange={(event) =>
								editSection(sectionIndex, (current) => ({ ...current, title: event.target.value }))
							}
							className="h-8 text-sm font-medium"
						/>
						{!singleSection && (
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								aria-label={`Remove ${sectionLabel} ${sectionIndex + 1}`}
								onClick={() => changeSections((current) => current.filter((_, i) => i !== sectionIndex))}
							>
								<XIcon className="size-3.5" />
							</Button>
						)}
					</div>

					<ul className="mt-2 space-y-2">
						{section.points.map((point, pointIndex) => (
							<li key={point.id ?? `point-${sectionIndex}-${pointIndex}`} className="flex items-start gap-2">
								<div className="min-w-0 flex-1">
									<Input
										aria-label={`${sectionWord} ${sectionIndex + 1}, ${pointLabel} ${pointIndex + 1}`}
										value={point.text}
										placeholder="What is tested"
										onChange={(event) =>
											editPoint(sectionIndex, pointIndex, (current) => ({
												...current,
												text: event.target.value,
											}))
										}
										className="h-8 text-sm"
									/>
									{point.source.trim() !== "" && (
										<div data-testid="plan-source" className="mt-0.5 text-xs text-muted-foreground">
											{point.source}
										</div>
									)}
									{checklist && (
										<details data-testid="plan-items" className="mt-1.5 text-xs text-muted-foreground">
											<summary className="cursor-pointer select-none">
												{point.items.length} {point.items.length === 1 ? "question" : "questions"}
											</summary>
											<div className="mt-1 ml-2 space-y-1 border-l pl-3">
												{point.items.map((item, itemIndex) => (
													<div key={item.id ?? `item-${itemIndex}`} className="flex items-center gap-1">
														<Input
															aria-label={`${sectionWord} ${sectionIndex + 1}, ${pointLabel} ${pointIndex + 1}, item ${itemIndex + 1}`}
															value={item.text}
															placeholder="The one thing a question asks"
															onChange={(event) =>
																editItems(sectionIndex, pointIndex, (items) =>
																	items.map((current, i) =>
																		i === itemIndex ? { ...current, text: event.target.value } : current,
																	),
																)
															}
															className="h-7 text-xs"
														/>
														<Button
															type="button"
															variant="ghost"
															size="icon-sm"
															aria-label={`Remove ${sectionLabel} ${sectionIndex + 1}, ${pointLabel} ${pointIndex + 1}, item ${itemIndex + 1}`}
															disabled={point.items.length === 1}
															onClick={() =>
																editItems(sectionIndex, pointIndex, (items) => items.filter((_, i) => i !== itemIndex))
															}
														>
															<XIcon className="size-3" />
														</Button>
													</div>
												))}
												<Button
													type="button"
													variant="ghost"
													size="xs"
													onClick={() => editItems(sectionIndex, pointIndex, (items) => [...items, { text: "" }])}
												>
													Add question
												</Button>
											</div>
										</details>
									)}
								</div>
								<Button
									type="button"
									variant="ghost"
									size="icon-sm"
									aria-label={`Remove ${sectionLabel} ${sectionIndex + 1}, ${pointLabel} ${pointIndex + 1}`}
									onClick={() =>
										editSection(sectionIndex, (current) => ({
											...current,
											points: current.points.filter((_, i) => i !== pointIndex),
										}))
									}
								>
									<XIcon className="size-3.5" />
								</Button>
							</li>
						))}
					</ul>

					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="mt-1"
						onClick={() =>
							changeSections((current) =>
								current.map((section, i) =>
									i === sectionIndex
										? { ...section, points: [...section.points, { text: "", source: "", items: [{ text: "" }] }] }
										: section,
								),
							)
						}
					>
						Add {pointLabel}
					</Button>
				</div>
			))}

			<div className={`flex items-center gap-2 ${singleSection ? "justify-end" : "justify-between"}`}>
				{!singleSection && (
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() =>
							changeSections((current) => [
								...current,
								{ title: "", points: [{ text: "", source: "", items: [{ text: "" }] }] },
							])
						}
					>
						Add {sectionLabel}
					</Button>
				)}
				<Button type="button" size="sm" disabled={saving} onClick={save}>
					{saving ? "Saving…" : submitLabel}
				</Button>
			</div>
		</div>
	);
}