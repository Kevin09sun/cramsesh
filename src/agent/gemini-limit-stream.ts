import type { AssistantMessageEvent } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { geminiErrorMessage } from "../core/free-tier.ts";

/** Forwards a Google stream unchanged, except a rate-limit or overload
 *  failure (after pi-ai's own retries) carries a plain-language message. */
export function geminiLimitStream(source: AsyncIterable<AssistantMessageEvent>): AssistantMessageEventStream {
	const output = new AssistantMessageEventStream();
	void (async () => {
		try {
			for await (const event of source) {
				const plain = event.type === "error" && event.reason === "error" ? geminiErrorMessage(event.error.errorMessage ?? "") : null;
				if (plain && event.type === "error") output.push({ ...event, error: { ...event.error, errorMessage: plain } });
				else output.push(event);
			}
		} finally {
			output.end();
		}
	})();
	return output;
}
