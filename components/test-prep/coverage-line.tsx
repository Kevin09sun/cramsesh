"use client";

import { AlertTriangleIcon } from "lucide-react";

import { coverageLine, unreadWarning } from "@/src/core";
import type { SweepCoverage } from "@/src/core";

/**
 * The audit line under a swept plan's title (Task 10): files and pages read,
 * what was looked at by vision, and the files/pages that were not (or could
 * not be) read. Renders nothing before any sweep has recorded coverage, so a
 * handmade plan's review card is unchanged.
 *
 * Reused by Task 11's readiness page and the chat's "Materials swept" card —
 * the wording is the shared coverageLine() rule, never re-spelled here.
 *
 * Files the sweep cannot read at all (issue #83) are not folded into the
 * small grey line: they get their own warning with an icon, in plain words —
 * which files, that the plan may be missing topics from them, and that
 * re-saving them as .docx or PDF then re-sweeping fixes it.
 */
export function CoverageLine({ coverage, className = "mb-3" }: { coverage?: SweepCoverage; className?: string }) {
	if (!coverage) return null;
	const line = coverageLine(coverage, { includeUnread: false });
	const warning = unreadWarning(coverage);
	return (
		<div className={`space-y-1.5 ${className}`}>
			<p data-testid="coverage-line" className="text-xs text-muted-foreground">
				{line}
			</p>
			{warning !== null && (
				<p
					role="status"
					data-testid="coverage-warning"
					className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-sm text-amber-700 dark:text-amber-400"
				>
					<AlertTriangleIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
					<span>{warning}</span>
				</p>
			)}
		</div>
	);
}
