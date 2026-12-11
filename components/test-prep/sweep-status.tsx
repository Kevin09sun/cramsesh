"use client";

import { CheckCircle2Icon, Loader2Icon } from "lucide-react";

import type { PendingAdditions, SweepState } from "@/src/core";

/**
 * The re-sweep status panel (issue #47). The action sits in the header, but a
 * sweep runs in the background and the old inline activity on that small
 * outline button was too easy to miss. This card says, in plain language,
 * what the agent is doing while the sweep runs — and reports what a sweep
 * launched from this page found when it finishes. A run found on load that
 * already finished stays quiet; the coverage line and last re-sweep note
 * carry its outcome.
 */

/** The sweep's own activity wording is `Reading ch3.pdf`,
 *  `Finding testable items — chunk 1/3`, `Building the plan: part 1 of 4`, `Building the plan: joining the parts` (run-sweep.ts).
 *  The heading turns it into a stage; the line itself stays verbatim below. */
function stageLabel(activity: string | undefined): string {
	const line = activity ?? "";
	if (line.startsWith("Reading")) return "Cramsesh is reading your materials";
	if (line.startsWith("Finding")) return "Cramsesh is finding testable points";
	if (line.startsWith("Building")) return "Cramsesh is building your plan";
	return "Cramsesh is re-sweeping your materials";
}

function plural(count: number, one: string, many: string): string {
	return count === 1 ? one : many;
}

export function SweepStatusCard({
	sweep,
	additions,
	reportFinish = false,
}: {
	sweep: SweepState;
	/** The pending review shown under the panel, when a re-sweep proposed items. */
	additions?: PendingAdditions;
	/** True when this page watched the current run (it was running on load, or
	 *  the learner launched it here), so its finish is reported once. An old
	 *  finished run found on load stays quiet. */
	reportFinish?: boolean;
}) {
	if (sweep.status === "running") {
		const activity = sweep.activity;
		// "Reading your materials" is the starting state; the stage heading
		// already says it, so only the more specific lines are repeated.
		const detail = activity && activity !== "Reading your materials" ? activity : undefined;
		return (
			<div
				data-testid="sweep-status"
				role="status"
				aria-live="polite"
				className="rounded-lg border border-primary/25 bg-primary/5 p-4"
			>
				<div className="text-[11px] font-semibold text-primary">
					Re-sweep in progress
				</div>
				<div className="mt-1 flex items-center gap-2">
					<Loader2Icon className="size-4 shrink-0 animate-spin text-primary" aria-hidden />
					<p className="text-lg font-medium text-foreground">{stageLabel(activity)}</p>
				</div>
				{detail && (
					<p data-testid="sweep-activity" className="mt-1 break-all text-sm text-muted-foreground">
						{detail}
					</p>
				)}
				<p className="mt-2 text-xs text-muted-foreground">
					This runs in the background. This page updates as it goes.
				</p>
			</div>
		);
	}

	if (!reportFinish || sweep.status !== "done") return null;

	const points = (additions?.sections ?? []).reduce(
		(total, section) => total + section.points.length,
		0,
	);
	const files = sweep.coverage?.lastResweep?.files ?? 0;
	const headline =
		points > 0
			? `${points} new ${plural(points, "point", "points")} found`
			: files === 0
				? "No new material found"
				: "No new testable points";
	const body =
		points > 0
			? "Review what was found below and add the points you want to your plan."
			: files === 0
				? "Your folder hasn't changed since the last sweep, so your plan stays as it is."
				: `Read ${files} new or changed ${plural(files, "file", "files")}; there is nothing to add to your plan.`;

	return (
		<div
			data-testid="sweep-status"
			role="status"
			aria-live="polite"
			className="rounded-lg border border-green-500/30 bg-green-500/5 p-4"
		>
			<div className="text-[11px] font-semibold text-green-500">
				Re-sweep finished
			</div>
			<div className="mt-1 flex items-center gap-2">
				<CheckCircle2Icon className="size-4 shrink-0 text-green-500" aria-hidden />
				<p className="text-lg font-medium text-foreground">{headline}</p>
			</div>
			<p className="mt-1 text-sm text-muted-foreground">{body}</p>
		</div>
	);
}