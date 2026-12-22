/**
 * The record as the chat screen receives it. The stored messages are the
 * agent's own history, so a file the tutor read is in there twice in full
 * (the text sent to the model and the card's copy); one long session was
 * 1.3 MB, 1 MB of it tool output nobody had opened. The screen renders a
 * successful result from `details` alone, so `content` stays behind, and a
 * long trace-card output stays behind until its card is opened
 * (GET /api/chats/[id]/output/[messageId]). Pure.
 */

import type { LhMessage } from "./native-messages.ts";

/** Tools whose output only ever shows inside the collapsed tool-call card.
 *  The renderer registry (components/artifacts/index.ts) builds that card's
 *  entries from this list, so an output can only be left behind when the card
 *  that knows how to fetch it renders the tool. */
export const TRACE_TOOLS = [
	"read", "ls", "find", "grep",
	"list_sessions", "list_propositions",
	"web_search", "web_fetch",
	"test_progress",
	"ap_progress", "ap_record_result", "ap_save_document", "ap_retag_part",
	"pdf_info", "pdf_extract", "pdf_search",
] as const;

/** A trace output at most this long travels with the record. */
export const INLINE_OUTPUT_CHARS = 1_000;

/** Stands in for an output that stayed on the server. */
export interface DeferredOutput {
	deferredOutput: string;
}

export function deferredOutputId(output: unknown): string | null {
	const id = (output as Partial<DeferredOutput> | null | undefined)?.deferredOutput;
	return typeof id === "string" ? id : null;
}

export function clientMessages(messages: readonly LhMessage[]): LhMessage[] {
	return messages.map((message) => {
		// A failed result renders its text: it travels whole.
		if (message.role !== "toolResult" || message.isError) return message;
		const long =
			(TRACE_TOOLS as readonly string[]).includes(message.toolName) &&
			(JSON.stringify(message.details) ?? "").length > INLINE_OUTPUT_CHARS;
		const details = long ? ({ deferredOutput: message.id } satisfies DeferredOutput) : message.details;
		return { ...message, content: [], details } as LhMessage;
	});
}
