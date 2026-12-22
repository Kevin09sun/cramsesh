"use client";

import { MessageResponse } from "@/components/ai-elements/message";
import { ToolCallCard } from "@/components/artifacts/tool-call-card";
import type { ArtifactPartProps, RecordedVerdict } from "@/src/core";

/**
 * What the learner is told about an answer: a ✓, or what they missed. Drawn
 * from the recorded result, so a verdict on record is always one they saw.
 * Results recorded without a verdict for the learner keep the plain trace card.
 */
export function VerdictCard({ part }: ArtifactPartProps) {
	const verdict = part.output as Partial<RecordedVerdict> | string | null | undefined;
	if (verdict === null || typeof verdict !== "object" || verdict.result === undefined) return <ToolCallCard part={part} />;
	return (
		<div data-testid="verdict" data-result={verdict.result}>
			<MessageResponse>{verdict.result === "correct" ? "✓" : (verdict.explanation ?? "")}</MessageResponse>
		</div>
	);
}
