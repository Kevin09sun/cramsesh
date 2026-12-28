/**
 * The SIDE-QUESTION model call: a tool-less streamed generation using the
 * session's own conversation model. No agent loop, no tools, and no Claude
 * Code session identity — a Claude Code call without a session id never
 * retains or reuses the lesson's live CLI process. Every other provider gets
 * the chat id as its session id (pi-ai derives required routing headers such
 * as OpenCode's `x-opencode-session` from it).
 *
 * Instructions: the side-chat base, then the curated shared appendix (voice,
 * accuracy, formatting), then a side-only style fragment so replies stay
 * brief. Shared fragments honor the learner's enabled overrides; the
 * side-specific fragments are fixed source text.
 */

import fs from "node:fs";
import path from "node:path";
import { normalizeContext, type AssistantMessage, type Message, type Usage } from "@earendil-works/pi-ai";
import { CLAUDE_CODE_PROVIDER } from "../core/contracts/claude-code.ts";
import type { SideChatMessage } from "../core/contracts/chat.ts";
import { sideQuestionText, type SideModelTurn } from "../core/side-chat.ts";
import { PATHS } from "../../config.ts";
import type { PiEngine } from "./models.ts";
import { providerEventObserver } from "./provider-events.ts";
import { readPromptOverride } from "./prompt-segments.ts";

const PROMPTS_DIR = path.join(PATHS.root, "src", "agent", "prompts");
const SIDE_BASE = path.join(PROMPTS_DIR, "side-chat", "00-base.md");
const SIDE_STYLE = path.join(PROMPTS_DIR, "side-chat", "90-style.md");
/** The shared appendix, in composition order (keys = override paths). */
const SIDE_SHARED_FRAGMENTS = ["shared/10-voice.md", "shared/15-accuracy.md", "shared/40-formatting.md"];

function readSource(file: string): string {
	try {
		return fs.readFileSync(file, "utf-8");
	} catch {
		return "";
	}
}

/** The side model's system prompt, composed fresh per call so an override
 *  switched on between questions lands on the next one. */
export function composeSideChatInstructions(switches: Record<string, boolean> = {}): string {
	const segments = [readSource(SIDE_BASE)];
	for (const key of SIDE_SHARED_FRAGMENTS) {
		const override = switches[key] === true ? readPromptOverride(key) : null;
		segments.push(override ?? readSource(path.join(PROMPTS_DIR, ...key.split("/"))));
	}
	segments.push(readSource(SIDE_STYLE));
	return segments
		.map((segment) => segment.trim())
		.filter(Boolean)
		.join("\n\n---\n\n");
}

export interface SideAnswerResult {
	/** The answer text (partial when stopped or failed). */
	text: string;
	/** Present when the provider reported usage (also on failures). */
	usage?: Usage;
	/** How the call ended. */
	outcome: "done" | "aborted" | "error";
	/** The provider's failure text (outcome "error"). */
	errorMessage?: string;
}

/** The side thread's user/assistant turns mapped onto native pi messages. */
function nativeMessages(messages: readonly SideChatMessage[], engine: PiEngine): Message[] {
	const now = Date.now();
	return messages.map((message) => {
		if (message.role === "user") return { role: "user", content: sideQuestionText(message), timestamp: now };
		return {
			role: "assistant",
			content: [{ type: "text", text: message.text }],
			api: engine.model.api,
			provider: engine.model.provider,
			model: engine.model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: message.error !== undefined ? "error" : message.stopped ? "aborted" : "stop",
			timestamp: now,
		} satisfies AssistantMessage;
	});
}

function textOf(message: AssistantMessage): string {
	return message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("");
}

/**
 * Stream one side answer. `onText` receives the FULL text so far on every
 * text update never throws for provider failures or aborts: the outcome says
 * how it ended and `text` keeps whatever arrived.
 */
export async function streamSideAnswer(opts: {
	engine: PiEngine;
	instructions: string;
	turns: readonly SideModelTurn[];
	signal?: AbortSignal;
	onText?: (text: string) => void;
	/** Existing opt-in diagnostic identity, NOT a reusable provider session for Claude Code. */
	chatId?: string;
}): Promise<SideAnswerResult> {
	const now = Date.now();
	const messages: Message[] = opts.turns.map((turn) =>
		turn.role === "user"
			? { role: "user", content: turn.text, timestamp: now }
			: ({
					role: "assistant",
					content: [{ type: "text", text: turn.text }],
					api: opts.engine.model.api,
					provider: opts.engine.model.provider,
					model: opts.engine.model.id,
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop",
					timestamp: now,
				} as AssistantMessage),
	);
	let text = "";
	const providerEvents = opts.chatId ? providerEventObserver(opts.chatId, "sideQuestion") : undefined;
	// Claude Code treats sessionId as a live process to resume, which a side
	// question must never do. Other providers use the chat id for routing.
	const sessionId = opts.chatId && opts.engine.model.provider !== CLAUDE_CODE_PROVIDER ? opts.chatId : undefined;
	try {
		const stream = opts.engine.streamFn(opts.engine.model, normalizeContext({ systemPrompt: opts.instructions, messages, tools: [] }), {
			signal: opts.signal,
			reasoning: opts.engine.level === "off" ? undefined : opts.engine.level,
			...(sessionId ? { sessionId } : {}),
			...(providerEvents ? { onProviderStreamEvent: providerEvents } : {}),
		} as never);
		for await (const event of stream) {
			if (event.type === "text_delta" || event.type === "text_end") {
				const next = textOf(event.partial);
				if (next !== text) {
					text = next;
					opts.onText?.(text);
				}
			} else if (event.type === "done") {
				const finalText = textOf(event.message) || text;
				if (opts.signal?.aborted) return { text: finalText, usage: event.message.usage, outcome: "aborted" };
				return { text: finalText, usage: event.message.usage, outcome: "done" };
			} else if (event.type === "error") {
				const partial = textOf(event.error) || text;
				if (event.reason === "aborted") return { text: partial, usage: event.error.usage, outcome: "aborted" };
				return { text: partial, usage: event.error.usage, outcome: "error", errorMessage: event.error.errorMessage ?? "The model call failed." };
			}
		}
		if (opts.signal?.aborted) return { text, outcome: "aborted" };
		return { text, outcome: "error", errorMessage: "The model stream ended without a result." };
	} catch (err) {
		if (opts.signal?.aborted) return { text, outcome: "aborted" };
		return { text, outcome: "error", errorMessage: err instanceof Error ? err.message : String(err) };
	}
}
