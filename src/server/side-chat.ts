/**
 * Combined side-question service: durable, server-owned threads behind the
 * learner's small side chat. Every main request captures new completed
 * exchanges across all threads. Delivery is append-only; a live helper never
 * delays the teacher and asking never touches the teaching record.
 */
import { emit } from "../core/events.ts";
import type { ChatRecord, SideChatMessage, SideChatThread } from "../core/contracts.ts";
import type { ChatStore } from "../core/ports.ts";
import {
	anchorPointsAtTutorMessage,
	newSideQuestion,
	newSideThread,
	sideAnchorText,
	sideChatLessonDocument,
	sideChatModelTurns,
	sideThreadAwaitsAnswer,
	type SideAskInput,
} from "../core/side-chat.ts";
import { newMessageId } from "../core/native-messages.ts";
import {
	resolveConversationSpec,
} from "../core/settings-resolution.ts";
import { modelsNotConfigured, providerKeyMissing as providerKeyMissingEnvelope } from "../core/settings.ts";
import { piEngineForSpec, type PiEngine } from "../agent/models.ts";
import { isSubscriptionProvider } from "../agent/subscription-connections.ts";
import { usageWasAdmitted } from "../agent/subscription-request-cycle.ts";
import { chatGPTStreamError } from "../agent/chatgpt-stream.ts";
import { nativeSubscriptionError } from "../agent/subscription-stream.ts";
import { composeSideChatInstructions, streamSideAnswer } from "../agent/side-chat.ts";
import { effectiveSettings, stores } from "./stores.ts";
import { providerKeyPresent } from "./keys.ts";
import { refreshConnectionCatalog } from "./model-catalog.ts";

export type SideStreamEvent =
	| { type: "thread"; thread: SideChatThread }
	| { type: "text"; text: string }
	| { type: "done"; thread: SideChatThread }
	| { type: "error"; error: string };

type SideEngine = PiEngine & {
	sideUsageAdmitted?: () => boolean;
};

export interface SideChatDeps {
	chatStore: ChatStore;
	engineFor: (record: ChatRecord) => Promise<SideEngine | Response>;
	instructions: () => string;
}

interface SideRun {
	controller: AbortController;
	text: string;
	answerId: string;
	model: string;
	operationId?: string;
	listeners: Set<(event: SideStreamEvent) => void>;
	settled: Promise<void>;
}

export interface SideChatService {
	list(chatId: string): { threads: SideChatThread[]; answering: Record<string, string> } | null;
	/** Completed thread snapshots for main-request delivery. */
	snapshot(chatId: string): SideChatThread[];
	ask(chatId: string, input: SideAskInput): Promise<Response>;
	watch(chatId: string, threadId: string): Response;
	stop(chatId: string, threadId: string): boolean;
	stopAll(chatId: string): void;
	settled(chatId: string, threadId: string): Promise<void>;
}

const runKey = (chatId: string, threadId: string) => `${chatId}\u0000${threadId}`;
const encoder = new TextEncoder();

// Process-wide active set: sync asks whether any side answer is running for a
// chat, and chat deletion stops answers from every service instance.
interface SideChatGlobal {
	__lhSideChatRuns?: Map<string, Set<AbortController>>;
	__lhSideAnswers?: Map<string, SideRun>;
}
function activeRuns(): Map<string, Set<AbortController>> {
	const g = globalThis as typeof globalThis & SideChatGlobal;
	return (g.__lhSideChatRuns ??= new Map());
}
function registerActive(chatId: string, threadId: string, controller: AbortController): void {
	const key = runKey(chatId, threadId);
	const map = activeRuns();
	const set = map.get(key) ?? new Set<AbortController>();
	set.add(controller);
	map.set(key, set);
}
function unregisterActive(chatId: string, threadId: string, controller: AbortController): void {
	const key = runKey(chatId, threadId);
	const map = activeRuns();
	const set = map.get(key);
	if (!set) return;
	set.delete(controller);
	if (set.size === 0) map.delete(key);
}

/** Is a side answer currently running for this chat? */
export function sideAnswerRunning(chatId: string): boolean {
	const prefix = `${chatId}\u0000`;
	for (const [key, set] of activeRuns()) {
		if (key.startsWith(prefix) && set.size > 0) return true;
	}
	return false;
}

export function createSideChatService(deps: SideChatDeps, runs = new Map<string, SideRun>()): SideChatService {
	const announce = (chatId: string) => emit("side-chats-changed", { chatId });
	function read(chatId: string): ChatRecord | null {
		return deps.chatStore.getChat(chatId);
	}

	function list(chatId: string) {
		const record = read(chatId);
		if (!record) return null;
		const answering: Record<string, string> = {};
		for (const thread of record.sideChats ?? []) {
			const run = runs.get(runKey(chatId, thread.id));
			if (run) answering[thread.id] = run.text;
		}
		return { threads: record.sideChats ?? [], answering };
	}

	function snapshot(chatId: string): SideChatThread[] {
		return read(chatId)?.sideChats ?? [];
	}

	function responseFor(chatId: string, thread: SideChatThread, run?: SideRun): Response {
		let detach = () => {};
		const body = new ReadableStream<Uint8Array>({
			start(stream) {
				let closed = false;
				const write = (event: SideStreamEvent) => {
					if (closed) return;
					try {
						stream.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
					} catch {
						closed = true;
					}
				};
				const close = () => {
					if (closed) return;
					closed = true;
					try { stream.close(); } catch { /* detached view */ }
				};
				const listener = (event: SideStreamEvent) => {
					write(event);
					if (event.type === "done" || event.type === "error") {
						run?.listeners.delete(listener);
						close();
					}
				};
				write({ type: "thread", thread });
				if (!run) {
					write({ type: "done", thread });
					close();
					return;
				}
				write({ type: "text", text: run.text });
				run.listeners.add(listener);
				detach = () => {
					closed = true;
					run!.listeners.delete(listener);
				};
			},
			cancel() { detach(); }, // closing/reloading a view never kills the call
		});
		return new Response(body, {
			headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache, no-transform" },
		});
	}

	function watch(chatId: string, threadId: string): Response {
		const record = read(chatId);
		if (!record) return Response.json({ error: "Unknown chat" }, { status: 404 });
		const thread = record.sideChats?.find((entry) => entry.id === threadId);
		if (!thread) return Response.json({ error: "Unknown side conversation" }, { status: 404 });
		return responseFor(chatId, thread, runs.get(runKey(chatId, threadId)));
	}

	async function ask(chatId: string, input: SideAskInput): Promise<Response> {
		const initial = read(chatId);
		if (!initial) return Response.json({ error: "Unknown chat" }, { status: 404 });
		const initialThreads = initial.sideChats ?? [];
		if (input.threadId !== undefined && !initialThreads.some((thread) => thread.id === input.threadId)) {
			return Response.json({ error: "Unknown side conversation" }, { status: 404 });
		}
		const initialMatched = input.threadId === undefined && input.requestId
			? initialThreads.some((thread) => thread.messages.some((message) => message.id === input.requestId || message.requestId === input.requestId))
			: false;
		if (input.threadId === undefined && !initialMatched && input.anchor && !anchorPointsAtTutorMessage(initial.messages, input.anchor)) {
			return Response.json({ error: "That message is not a tutor message in this session." }, { status: 400 });
		}
		const engine = await deps.engineFor(initial);
		if (engine instanceof Response) return engine;
		// No awaits between reading, deduplicating, saving and registration.
		const record = read(chatId);
		if (!record) return Response.json({ error: "Unknown chat" }, { status: 404 });
		const threads = record.sideChats ?? [];
		let target: SideChatThread | undefined;
		if (input.threadId !== undefined) {
			target = threads.find((thread) => thread.id === input.threadId);
			if (!target) return Response.json({ error: "Unknown side conversation" }, { status: 404 });
		} else if (input.requestId) {
			target = threads.find((thread) => thread.messages.some((message) => message.id === input.requestId || message.requestId === input.requestId));
		}
		if (!target && !input.threadId && input.anchor && !anchorPointsAtTutorMessage(record.messages, input.anchor)) {
			return Response.json({ error: "That message is not a tutor message in this session." }, { status: 400 });
		}

		const targetKey = target ? runKey(chatId, target.id) : "";
		const active = target ? runs.get(targetKey) : undefined;
		if (input.requestId && active?.operationId === input.requestId) return responseFor(chatId, target!, active);
		if (active) return Response.json({ error: "This side conversation is still being answered." }, { status: 409 });

		let thread: SideChatThread;
		let modelThread: SideChatThread;
		let changed = false;
		if (input.retry) {
			if (!target) return Response.json({ error: "Retrying needs an existing side conversation." }, { status: 409 });
			if (input.requestId && target.messages.some((message) => message.id === input.requestId || message.requestId === input.requestId)) {
				return responseFor(chatId, target);
			}
			const last = target.messages.at(-1);
			if (last?.role === "assistant" && last.error !== undefined) {
				// Keep failed evidence in durable history; omit it from this retry request.
				const lastUser = target.messages.findLastIndex((message) => message.role === "user");
				modelThread = { ...target, messages: lastUser < 0 ? [] : target.messages.slice(0, lastUser + 1) };
				thread = target;
			} else if (sideThreadAwaitsAnswer(target)) {
				thread = target;
				modelThread = target;
			} else {
				return Response.json({ error: "Nothing to retry." }, { status: 409 });
			}
			if (modelThread.messages.length === 0 || modelThread.messages.at(-1)?.role !== "user") {
				return Response.json({ error: "Nothing to retry." }, { status: 409 });
			}
		} else if (target && input.requestId && target.messages.some((message) => message.id === input.requestId || message.requestId === input.requestId)) {
			const last = target.messages.at(-1);
			if (last?.role === "user" && last.id === input.requestId) {
				// A crashed attempt saved its question but never finished the answer.
				thread = target;
				modelThread = target;
			} else {
				return responseFor(chatId, target);
			}
		} else {
			const at = new Date().toISOString();
			const question = newSideQuestion(input.text ?? "", input.quotes ?? [], at);
			if (input.requestId) question.id = input.requestId;
			thread = target
				? { ...target, messages: [...target.messages, question] }
				: { ...newSideThread(input.anchor ?? null, at), messages: [question] };
			modelThread = thread;
			changed = true;
		}

		if (changed) {
			const stored = deps.chatStore.updateSideChats(chatId, (current) => current.some((entry) => entry.id === thread.id)
				? current.map((entry) => entry.id === thread.id ? thread : entry)
				: [...current, thread]);
			if (!stored) return Response.json({ error: "Unknown chat" }, { status: 404 });
		}
		const key = runKey(chatId, thread.id);
		const lessonDocument = sideChatLessonDocument(record.messages);
		const anchorText = sideAnchorText(record.messages, modelThread.anchor);
		const turns = sideChatModelTurns(modelThread, lessonDocument, anchorText);
		const instructions = deps.instructions();
		const run: SideRun = {
			controller: new AbortController(),
			text: "",
			answerId: newMessageId(),
			model: `${engine.model.provider}:${engine.model.id}`,
			...(input.requestId ? { operationId: input.requestId } : {}),
			listeners: new Set(),
			settled: Promise.resolve(),
		};
		runs.set(key, run);
		registerActive(chatId, thread.id, run.controller);
		const broadcast = (event: SideStreamEvent) => {
			for (const listener of [...run.listeners]) {
				try { listener(event); } catch { /* detached view */ }
			}
		};
		announce(chatId);
		run.settled = (async () => {
			let settledThread: SideChatThread | undefined;
			let failure: string | undefined;
			try {
				const result = await streamSideAnswer({
					engine,
					instructions,
					turns,
					signal: run.controller.signal,
					chatId,
					onText: (text) => {
						const delta = text.startsWith(run.text) ? text.slice(run.text.length) : text;
						run.text = text;
						if (delta) broadcast({ type: "text", text: delta });
					},
				});
				const at = new Date().toISOString();
				const answer: SideChatMessage = {
					id: run.answerId,
					role: "assistant",
					text: result.text,
					at,
					model: run.model,
					...(input.requestId ? { requestId: input.requestId } : {}),
					...(result.outcome === "aborted" ? { stopped: true } : {}),
					...(result.outcome === "error" ? { error: result.errorMessage ?? "The model call failed." } : {}),
				};
				const stored = deps.chatStore.updateSideChats(chatId, (current) => current.map((entry) => {
					if (entry.id !== thread.id) return entry;
					settledThread = { ...entry, messages: [...entry.messages, answer] };
					return settledThread;
				}));
				if (!stored) {
					failure = "The session is gone.";
				} else if (settledThread && result.usage && usageWasAdmitted(result.usage) && engine.sideUsageAdmitted?.() !== false) {
					try {
						deps.chatStore.appendTurnUsage(chatId, {
							id: run.answerId,
							messageId: answer.id,
							at,
							model: run.model,
							steps: [{
								inputTokens: result.usage.input,
								outputTokens: result.usage.output,
								cacheReadTokens: result.usage.cacheRead,
								cacheWriteTokens: result.usage.cacheWrite,
								cacheWrite1hTokens: result.usage.cacheWrite1h ?? 0,
								reasoningTokens: result.usage.reasoning ?? 0,
							}],
						});
					} catch { /* deleted session has no usage destination */ }
				}
			} catch (error) {
				console.error(`[chat ${chatId}] side answer failed to save:`, error);
				failure = "The side answer could not be saved.";
			} finally {
				runs.delete(key);
				unregisterActive(chatId, thread.id, run.controller);
				announce(chatId);
				emit("record-changed", { chatId });
				if (settledThread) broadcast({ type: "done", thread: settledThread });
				else broadcast({ type: "error", error: failure ?? "The side answer could not be saved." });
				run.listeners.clear();
			}
		})();
		return responseFor(chatId, thread, run);
	}

	function stop(chatId: string, threadId: string): boolean {
		const key = runKey(chatId, threadId);
		const run = runs.get(key);
		const controllers = activeRuns().get(key);
		if (!run && (!controllers || controllers.size === 0)) return false;
		run?.controller.abort();
		for (const controller of [...(controllers ?? [])]) controller.abort();
		return true;
	}

	function stopAll(chatId: string): void {
		const prefix = `${chatId}\u0000`;
		for (const [key, run] of runs) if (key.startsWith(prefix)) run.controller.abort();
		for (const [key, controllers] of activeRuns()) {
			if (!key.startsWith(prefix)) continue;
			for (const controller of [...controllers]) controller.abort();
		}
	}

	return {
		list,
		snapshot,
		ask,
		watch,
		stop,
		stopAll,
		settled: (chatId, threadId) => runs.get(runKey(chatId, threadId))?.settled ?? Promise.resolve(),
	};
}

async function productionEngineFor(record: ChatRecord): Promise<SideEngine | Response> {
	const spec = resolveConversationSpec(record.settings, effectiveSettings().models.strong);
	if (!spec) return Response.json(modelsNotConfigured(["strong"]), { status: 503 });
	if (isSubscriptionProvider(spec.provider)) await refreshConnectionCatalog(spec.provider);
	if (!providerKeyPresent(spec.provider)) return Response.json(providerKeyMissingEnvelope(spec.provider, ["strong"]), { status: 503 });
	try {
		let denied = false;
		const lifecycle = {
			captured() { /* side requests need no staged admission */ },
			beforeDispatch() { /* admitted at fetch time by the provider adapter */ },
			noDispatch() { denied = true; },
		};
		const engine = piEngineForSpec(spec, false, lifecycle, () => stores.settingsStore.readSettings()?.models?.strong?.cacheRetention);
		return { ...engine, sideUsageAdmitted: () => !denied };
	} catch {
		return Response.json({
			error: spec.provider === "chatgpt"
				? chatGPTStreamError("model catalog")
				: isSubscriptionProvider(spec.provider)
					? nativeSubscriptionError(spec.provider, "model catalog")
					: "The selected model is unavailable.",
		}, { status: 503 });
	}
}

export const sideChats: SideChatService = createSideChatService({
	chatStore: stores.chatStore,
	engineFor: productionEngineFor,
	instructions: () => composeSideChatInstructions(effectiveSettings().agent.prompts),
// Every route must see the same answers in progress, even when Next loads this
// module more than once.
}, ((globalThis as typeof globalThis & SideChatGlobal).__lhSideAnswers ??= new Map()));
