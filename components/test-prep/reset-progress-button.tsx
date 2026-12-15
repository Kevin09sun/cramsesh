"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";

/**
 * "Reset progress" for a test or AP course header. One click swaps the
 * button for an inline "Reset all N items? Reset / Cancel" — no popup —
 * because a reset wipes every recorded answer and the app cannot undo it.
 * The parent does the request and reports its own errors.
 */
export function ResetProgressButton({
	count,
	noun,
	disabled,
	onReset,
}: {
	/** How many items (or topics) the reset puts back to unchecked. */
	count: number;
	/** "question" or "topic"; pluralised here. */
	noun: string;
	disabled?: boolean;
	/** Resolves true when the reset went through. */
	onReset: () => Promise<boolean>;
}) {
	const [confirming, setConfirming] = useState(false);
	const [resetting, setResetting] = useState(false);

	if (!confirming) {
		return (
			<Button
				type="button"
				variant="outline"
				size="sm"
				data-testid="reset-progress"
				disabled={disabled}
				onClick={() => setConfirming(true)}
			>
				Reset progress
			</Button>
		);
	}

	return (
		<div role="group" aria-label="Confirm reset" className="flex flex-wrap items-center gap-2">
			<span className="whitespace-nowrap text-sm">
				Reset all {count} {count === 1 ? noun : `${noun}s`}?
			</span>
			<Button
				type="button"
				variant="destructive"
				size="sm"
				data-testid="reset-progress-confirm"
				disabled={resetting}
				onClick={async () => {
					setResetting(true);
					const done = await onReset();
					setResetting(false);
					if (done) setConfirming(false);
				}}
			>
				{resetting ? "Resetting…" : "Reset"}
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="sm"
				data-testid="reset-progress-cancel"
				disabled={resetting}
				onClick={() => setConfirming(false)}
			>
				Cancel
			</Button>
		</div>
	);
}
