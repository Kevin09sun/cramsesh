import type { ComponentType } from "react";
import type { ArtifactPartProps } from "@/src/core";
import { DemoCard } from "@/components/artifacts/demo-card";
import { ApIndexJobCard, SweepMaterialsJobCard } from "@/components/artifacts/dispatch-card";
import { BrowseJobCard, JobCard, PdfJobCard } from "@/components/artifacts/job-card";
import { VisualCard } from "@/components/artifacts/visual-card";
import { ImageCard } from "@/components/artifacts/image-card";
import { ProbeDoneCard } from "@/components/artifacts/probe-done-card";
import { ToolCallCard } from "@/components/artifacts/tool-call-card";
import { ProblemCard, ConcludeCard } from "@/components/practice-cards";
import { PlanReviewCard } from "@/components/test-prep/plan-review-card";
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
	// The learner-filesystem set (sources v1): one quiet expandable
	// tool-call card each — collapsed one-liner (tool name + headline
	// argument), full input/output on expand.
	read: ToolCallCard,
	ls: ToolCallCard,
	find: ToolCallCard,
	grep: ToolCallCard,
	// The practice pair (2026-10-04): the pose renders the statement ONLY
	// (the commitment lives in the call's arguments and never renders);
	// the conclusion carries the outcome + verdict + the reveal.
	problem: ProblemCard,
	conclude: ConcludeCard,
	// The prober's graph tools (wave 7): same quiet expandable card —
	// collapsed one-liner (tool name + the session id for
	// list_propositions), the tool's own compact row-per-line output
	// (name / level / date) verbatim on expand, exactly the read/ls
	// discipline (their results are pre-formatted strings too).
	list_sessions: ToolCallCard,
	list_propositions: ToolCallCard,
	// The conversation tutors' web lookups (2026-11-12): the same quiet
	// expandable card — the query / URL headlines the collapsed line.
	web_search: ToolCallCard,
	web_fetch: ToolCallCard,
	// Test prep (2026-11-10): the proposed plan is the one artifact the
	// learner acts on — it edits and confirms it inline. The rest of the
	// toolset is trace-only, in the quiet expanded-card register.
	propose_plan: PlanReviewCard,
	test_progress: ToolCallCard,
	record_result: ToolCallCard,
	// The material sweep (2026-11-20): the ack drives the same live dispatch
	// card as pdf/research; the plan summary arrives via the steer.
	sweep_materials: SweepMaterialsJobCard,
	// AP prep (2026-11-13): the units-and-topics proposal is the course's
	// plan-review artifact (the same card, AP words and endpoints). Every
	// other AP tool is trace-only in the quiet expanded-card register. The
	// MCQ card is deliberately NOT here: ap_mcq renders through the
	// question dock so no raw tool input reaches the transcript.
	propose_units: UnitsReviewCard,
	ap_progress: ToolCallCard,
	ap_record_result: ToolCallCard,
	ap_save_document: ToolCallCard,
	ap_index_papers: ApIndexJobCard,
	ap_retag_part: ToolCallCard,
	pdf_info: ToolCallCard,
	pdf_extract: ToolCallCard,
	pdf_search: ToolCallCard,
	// AP prep stage 2 (2026-11-14): the ONE verdict surface for a released
	// free-response answer — it renders from ap_record_frq's result details
	// only. ap_frq renders through the question dock; ap_rubric and
	// ap_view_photo stay UNREGISTERED on purpose, so neither prints its raw
	// input or output (the rubric and the learner's photo never reach the
	// transcript).
	ap_record_frq: FrqScoreCard,
	// AP prep stage 3 (2026-11-15): a generated question is graded by the same
	// card, which renders from ap_record_gen's result details only. ap_frq_gen
	// renders through the question dock; ap_view_figure stays UNREGISTERED on
	// purpose, so neither prints its raw input or output (the committed rubric
	// points and the viewed figure never reach the transcript).
	ap_record_gen: FrqScoreCard,
};
