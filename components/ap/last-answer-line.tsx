"use client";

import type { LastApAnswer } from "@/src/core";

/**
 * One line on top of an AP question: how the last answer went. The next
 * question fills the window the moment an answer is sent, so without this the
 * score would arrive behind it unseen.
 */
export function LastAnswerLine({ answer, onOpen }: { answer: LastApAnswer; onOpen: () => void }) {
	const checking = answer.state === "checking";
	const words = checking
		? "Checking your last answer…"
		: answer.points
			? `Last answer: ${answer.points.earned} of ${answer.points.total} points`
			: `Last answer: ${answer.correct ? "✓" : "not correct"}`;
	return (
		<div
			role="status"
			data-testid="last-answer"
			className="flex items-center justify-between gap-3 border-b border-border/60 px-4 py-2 text-sm"
		>
			<span className={checking ? "text-muted-foreground" : undefined}>{words}</span>
			{!checking && !answer.correct && (
				<button
					type="button"
					onClick={onOpen}
					className="shrink-0 text-xs font-medium text-primary underline-offset-4 hover:underline"
				>
					See why
				</button>
			)}
		</div>
	);
}
