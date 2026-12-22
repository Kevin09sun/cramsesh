import type { ComponentType } from "react";
import { TRACE_TOOLS, type ArtifactPartProps } from "@/src/core";
import { DemoCard } from "@/components/artifacts/demo-card";
import { ApIndexJobCard, SweepMaterialsJobCard } from "@/components/artifacts/dispatch-card";
import { BrowseJobCard, JobCard, PdfJobCard } from "@/components/artifacts/job-card";
import { VisualCard } from "@/components/artifacts/visual-card";
import { ImageCard } from "@/components/artifacts/image-card";
import { ProbeDoneCard } from "@/components/artifacts/probe-done-card";
import { ToolCallCard } from "@/components/artifacts/tool-call-card";
import { ProblemCard, ConcludeCard } from "@/components/practice-cards";
import { PlanReviewCard } from "@/components/test-prep/plan-review-card";
import { VerdictCard } from "@/components/test-prep/verdict-card";
import { UnitsReviewCard } from "@/components/ap/units-review-card";
import { FrqScoreCard } from "@/components/ap/frq-score-card";

/**
 * Artifact renderer registry — the extension point for tool-part UI.
 *
 * chat.tsx renders any tool part it doesn't specially handle (i.e. not
 * quiz/ask) by looking the tool name up here. Add your renderer — do NOT
 * edit chat.tsx (see docs/archive/plan.md file-ownership rules).
 *
 * Typical shape: while the part is input-available render an activity card
 * (the chat view's jobs feed reads GET /api/jobs?chatId=…; on completion call
 * ChatActionsContext.syncFromServer()); when output-available render the
 * artifact itself from part.output.
 */
export const artifactRenderers: Record<string, ComponentType<ArtifactPartProps>> = {
	research: JobCard,
	browse: BrowseJobCard,
	pdf: PdfJobCard, // sources v0 — live smoke 2026-09-19 caught the gap: without this the tool-pdf dispatch part rendered nothing
	// plan_* parts render nothing inline by design: the phase seam is a
	// message-level boundary, drawn by PhaseDivider in chat.tsx (the old
	// part-level plan_init divider retired with it).
	// Artifacts (W6 fills in the components):
	demo: DemoCard,
	visual: VisualCard,
	// A learner image shown as-is (issue #363): the picture itself, inline.
	show_image: ImageCard,
	// The probe conclusion: the assessment belongs to the learner as much as
	// to the transcript (docs/archive/probe-teach-split.md §2). Plain v1 card.
	probe_done: ProbeDoneCard,
	// Trace-only tools (file reads, graph lookups, web lookups, progress
	// reviews, paper tools): one quiet expandable card each — collapsed
	// one-liner (tool name + headline argument), full input/output on expand.
	// The list lives in core because the record leaves their long outputs on
	// the server until the card opens.
	...Object.fromEntries(TRACE_TOOLS.map((tool) => [tool, ToolCallCard])),
	// The practice pair (2026-10-04): the pose renders the statement ONLY
	// (the commitment lives in the call's arguments and never renders);
	// the conclusion carries the outcome + verdict + the reveal.
	problem: ProblemCard,
	conclude: ConcludeCard,
	// Test prep (2026-11-10): the proposed plan is the one artifact the
	// learner acts on — it edits and confirms it inline.
	propose_plan: PlanReviewCard,
	// The ✓ or explanation for each answer. A Learn session linked to an AP
	// course records without one and keeps the trace card.
	record_result: VerdictCard,
	ap_record_result: VerdictCard,
	// The material sweep (2026-11-20): the ack drives the same live dispatch
	// card as pdf/research; the plan summary arrives via the steer.
	sweep_materials: SweepMaterialsJobCard,
	// AP prep (2026-11-13): the units-and-topics proposal is the course's
	// plan-review artifact (the same card, AP words and endpoints). The
	// question tool is deliberately NOT here: ap_question renders through
	// the question dock so no raw tool input reaches the transcript.
	propose_units: UnitsReviewCard,
	ap_index_papers: ApIndexJobCard,
	// AP prep stage 2 (2026-11-14): the ONE verdict surface for a released
	// free-response answer — it renders from ap_record_frq's result details
	// only. The question renders through the question dock; ap_rubric and
	// ap_view_photo stay UNREGISTERED on purpose, so neither prints its raw
	// input or output (the rubric and the learner's photo never reach the
	// transcript).
	ap_record_frq: FrqScoreCard,
	// AP prep stage 3 (2026-11-15): a generated question is graded by the same
	// card, which renders from ap_record_gen's result details only.
	// The question renders through the question dock; ap_view_figure stays UNREGISTERED on
	// purpose, so neither prints its raw input or output (the committed rubric
	// points and the viewed figure never reach the transcript).
	ap_record_gen: FrqScoreCard,
};
