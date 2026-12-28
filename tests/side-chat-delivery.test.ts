/**
 * Side-question delivery to the main tutor and the non-interference rules:
 * completed exchanges append once via in-entry watermarks, survive
 * compaction, never show as chat bubbles or learner input, work while a main
 * turn runs or a question is open, record usage, and chat deletion stops
 * answers without resurrecting the record.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-side-delivery-"));
process.env.LH_DATA_DIR = path.join(scratch, "data");
process.env.LH_AUTH_FILE = path.join(scratch, "auth.json");
process.env.OPENROUTER_API_KEY = "offline-test-presence-only";
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { chatStore } = await import("../src/store/chats.ts");
const { createSideChatService, sideAnswerRunning } = await import("../src/server/side-chat.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { isTurnRunning } = await import("../src/server/turn-liveness.ts");
const { deleteChatSession } = await import("../src/server/chats.ts");
const { recordBusy } = await import("../src/server/sync.ts");
const { sideConversationEntries } = await import("../src/core/side-chat.ts");
const { newUserMessage, danglingQuestionOf, toLlmMessages, asAgentMessages, nativeInputCause } = await import("../src/core/native-messages.ts");
const { serializeForSummary, newCompactionMarker } = await import("../src/core/compaction.ts");
const { projectView } = await import("../src/core/view.ts");
const { sessionMarkdown } = await import("../src/core/session-markdown.ts");
const { teacherProseBlocks } = await import("../src/core/coverage.ts");
const { subscribe } = await import("../src/core/events.ts");
import { createAssistantMessageEventStream, createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";
import type { LhMessage, SideChatAnchor } from "../src/core/index.ts";
import type { PiEngine } from "../src/agent/models.ts";

after(() => {
	fs.rmSync(scratch, { recursive: true, force: true });
});

const QUIZ_ARGS = {
	type: "check",
	nodeId: "continuity",
	question: "Which is continuous?",
	options: [{ label: "A", value: "a" }, { label: "B", value: "b" }],
	correctAnswer: "b",
	explanation: "SECRET-KEY",
};

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop", id?: string): LhMessage {
	const base = fauxAssistantMessage("x");
	return { ...base, id: id ?? `msg_${Math.random().toString(36).slice(2)}`, content, stopReason } as LhMessage;
}

function sideFixture(opts: { openQuestion?: boolean } = {}) {
	const faux = createFauxCore({});
	const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };
	const contexts: TranscriptContext[] = [];
	let refusal: Response | null = null;
	const service = createSideChatService({ chatStore, engineFor: async () => refusal ?? engine, instructions: () => "SIDE-INSTRUCTIONS" });
	const chat = chatStore.createChat("side delivery");
	chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	const prose = assistant([{ type: "text", text: "Explanation about continuity." }], "stop", "explanation");
	const question = assistant([fauxToolCall("quiz", QUIZ_ARGS, { id: "check" })], "toolUse", "question");
	chatStore.saveMessages(chat.id, opts.openQuestion ? [newUserMessage("Teach me"), prose, question] : [newUserMessage("Teach me"), prose]);
	const anchor: SideChatAnchor = { messageId: prose.id };
	const answer = (reply: string | AssistantMessage) => faux.appendResponses([(context) => {
		contexts.push(context);
		return typeof reply === "string" ? fauxAssistantMessage(reply) : reply;
	}]);
	return { service, chatId: chat.id, anchor, answer, contexts, refuse: (value: Response | null) => (refusal = value) };
}

async function readNdjson(res: Response) {
	const text = await res.text();
	return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; text?: string; error?: string; thread?: { messages: { text: string }[] } });
}

async function mainInput(chatId: string, input: unknown, service: ReturnType<typeof createSideChatService>) {
	const main = createFauxCore({});
	const contexts: TranscriptContext[] = [];
	main.appendResponses([(context) => {
		contexts.push(context);
		return fauxAssistantMessage("The teacher moves on.");
	}]);
	const engine: PiEngine = { model: main.getModel(), streamFn: main.streamSimple };
	const response = await handleChatRequest(
		new Request("http://offline.test/api/chat", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ chatId, input }),
		}),
		(opts) => createTeacherAgent(undefined, { ...opts, engine }),
		service,
	);
	if (response.ok) {
		const turn = runningTurn(chatId);
		if (turn) await new Response(turn.subscribe()).text();
	}
	return { response, contexts };
}

describe("append-only main-tutor delivery", () => {
	it("delivers completed exchanges once, appended after learner input, invisibly", async () => {
		const f = sideFixture();
		f.answer("Because the limit never evaluates at zero.");
		const sideLines = await readNdjson(await f.service.ask(f.chatId, { anchor: f.anchor, text: "why h→0?", quotes: ["the limit"], requestId: "ask_first" }));
		assert.equal(sideLines.at(-1)!.type, "done");
		const baseline = chatStore.getChat(f.chatId)!.messages;

		const first = await mainInput(f.chatId, { type: "text", text: "Continue the main lesson" }, f.service);
		assert.equal(first.response.status, 200);
		const wire = JSON.stringify(first.contexts[0]);
		assert.match(wire, /Recorded learner–helper conversation/);
		assert.match(wire, /Learner:\\nwhy h→0\?/);
		assert.match(wire, /Quoted tutor passage:\\nthe limit/);
		assert.match(wire, /Helper:\\nBecause the limit never evaluates at zero\./);

		const record = chatStore.getChat(f.chatId)!;
		assert.deepEqual(record.messages.slice(0, baseline.length), baseline, "prior transcript stays byte-equivalent");
		const markers = record.messages.filter((message) => message.role === "custom" && message.customType === "side-question");
		assert.equal(markers.length, 2);
		const userIndex = record.messages.findIndex((message) => message.role === "user" && message.content === "Continue the main lesson");
		const firstMarkerIndex = record.messages.findIndex((message) => message.role === "custom" && message.customType === "side-question");
		assert.ok(userIndex >= 0 && firstMarkerIndex > userIndex, "helper conversation follows the learner's own input");
		assert.deepEqual(sideConversationEntries(record), [], "watermarks live in the saved entries");

		// Invisible: never a chat bubble, export, extraction input, or learner input.
		const view = projectView(record.messages);
		assert.equal(view.some((message) => JSON.stringify(message).includes("Why h→0?")), false);
		assert.doesNotMatch(sessionMarkdown(record.messages), /Why h→0\?/);
		assert.equal(teacherProseBlocks(record.messages).some((block) => block.includes("Why h→0?")), false);
		for (const marker of markers) assert.equal(nativeInputCause(marker as never, baseline as never), "neutral");

		// A second main turn does not re-deliver or rewrite the side entries.
		const frozen = record.messages;
		const second = await mainInput(f.chatId, { type: "text", text: "One more main step" }, f.service);
		assert.equal(second.response.status, 200);
		assert.deepEqual(chatStore.getChat(f.chatId)!.messages.slice(0, frozen.length), frozen);
		const secondWire = JSON.stringify(second.contexts);
		assert.equal(secondWire.split("Because the limit never evaluates at zero.").length - 1, 1, "history already sent is not duplicated");
		assert.equal(chatStore.getChat(f.chatId)!.messages.filter((message) => message.role === "custom" && message.customType === "side-question").length, 2);

		// A later follow-up is a new append-only update, never a rewrite of the old one.
		const beforeFollowup = chatStore.getChat(f.chatId)!.messages;
		f.answer("LATE FOLLOW-UP ANSWER");
		const later = await readNdjson(await f.service.ask(f.chatId, { threadId: record.sideChats![0]!.id, text: "LATE FOLLOW-UP", quotes: [] }));
		assert.equal(later.at(-1)!.type, "done");
		assert.match(JSON.stringify(f.contexts.at(-1)), /The teacher moves on\./, "the helper sees the latest lesson");
		const afterFollowup = chatStore.getChat(f.chatId)!;
		assert.deepEqual(afterFollowup.messages, beforeFollowup, "helper settlement never edits main history");
		const beforeThird = chatStore.getChat(f.chatId)!.messages;
		const third = await mainInput(f.chatId, { type: "text", text: "Third main step" }, f.service);
		assert.equal(third.response.status, 200);
		assert.match(JSON.stringify(third.contexts), /LATE FOLLOW-UP ANSWER/);
		const finalRecord = chatStore.getChat(f.chatId)!;
		assert.deepEqual(finalRecord.messages.slice(0, beforeThird.length), beforeThird);
		assert.equal(finalRecord.messages.filter((message) => message.role === "custom" && message.customType === "side-question").length, 4);
		assert.deepEqual(sideConversationEntries(finalRecord), []);
	});

	it("survives compaction without replaying already-delivered exchanges", async () => {
		const f = sideFixture();
		f.answer("First clarification");
		await readNdjson(await f.service.ask(f.chatId, { anchor: f.anchor, text: "first?", quotes: [] }));
		await mainInput(f.chatId, { type: "text", text: "Main step" }, f.service);

		const record = chatStore.getChat(f.chatId)!;
		const kept = assistant([{ type: "text", text: "KEPT AFTER CUT" }], "stop", "kept_after_cut");
		const marker = newCompactionMarker("PRIVATE SUMMARY", { firstKeptMessageId: kept.id, tokensBefore: 200_000, at: new Date().toISOString() });
		chatStore.saveMessages(f.chatId, [...record.messages, kept, marker]);
		const afterCut = chatStore.getChat(f.chatId)!;
		assert.ok(serializeForSummary(afterCut.messages).includes("LEARNER–HELPER CONVERSATION"));

		f.answer("Second clarification");
		await readNdjson(await f.service.ask(f.chatId, { threadId: record.sideChats![0]!.id, text: "second?", quotes: [] }));
		const next = await mainInput(f.chatId, { type: "text", text: "After compaction" }, f.service);
		assert.equal(next.response.status, 200);
		const wire = JSON.stringify(next.contexts);
		assert.match(wire, /Second clarification/);
		assert.doesNotMatch(wire, /First clarification/, "the compacted-out old exchange is not replayed");
		assert.doesNotMatch(JSON.stringify(f.contexts.at(-1)), /PRIVATE SUMMARY/, "the side helper never receives the private summary");
		const finalRecord = chatStore.getChat(f.chatId)!;
		assert.equal(finalRecord.messages.filter((message) => message.role === "custom" && message.customType === "side-question").length, 4, "only the new exchange was appended");
		assert.deepEqual(sideConversationEntries(finalRecord), []);
	});

	it("records side usage in the session's spend log", async () => {
		const f = sideFixture();
		f.answer("Usage-bearing answer");
		await readNdjson(await f.service.ask(f.chatId, { anchor: f.anchor, text: "q", quotes: [] }));
		const record = chatStore.getChat(f.chatId)!;
		const answer = record.sideChats![0]!.messages[1]!;
		const turn = record.turns?.find((entry) => entry.messageId === answer.id);
		assert.ok(turn, "usage keyed to the side answer");
		assert.match(turn.model, /^faux:/);
		assert.equal(turn.steps.length, 1);
		assert.ok((turn.steps[0]!.outputTokens ?? 0) >= 0);
	});
});

describe("non-interference rules", () => {
	it("asking works while a main turn is running and never changes messages or turn ownership", async () => {
		const f = sideFixture();
		f.answer("Side answer while main runs");
		let releaseMain!: () => void;
		const mainGate = new Promise<void>((resolve) => (releaseMain = resolve));
		const main = createFauxCore({});
		main.appendResponses([async () => {
			await mainGate;
			return fauxAssistantMessage("Main finished later.");
		}]);
		const engine: PiEngine = { model: main.getModel(), streamFn: main.streamSimple };
		const mainResponse = await handleChatRequest(
			new Request("http://offline.test/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId: f.chatId, input: { type: "text", text: "Running main turn" } }),
			}),
			(opts) => createTeacherAgent(undefined, { ...opts, engine }),
			f.service,
		);
		assert.equal(mainResponse.status, 200);
		assert.equal(isTurnRunning(f.chatId), true);
		const before = chatStore.getChat(f.chatId)!.messages;
		const lines = await readNdjson(await f.service.ask(f.chatId, { anchor: f.anchor, text: "side while running", quotes: [] }));
		assert.equal(lines.at(-1)!.type, "done");
		assert.equal(isTurnRunning(f.chatId), true, "the main turn still owns the chat");
		assert.deepEqual(chatStore.getChat(f.chatId)!.messages, before, "asking changed no record message");
		assert.equal(chatStore.getChat(f.chatId)!.sideChats![0]!.messages.at(-1)!.text, "Side answer while main runs");

		releaseMain();
		const turn = runningTurn(f.chatId);
		if (turn) await new Response(turn.subscribe()).text();
		const settled = chatStore.getChat(f.chatId)!;
		assert.equal(isTurnRunning(f.chatId), false);
		assert.equal(settled.sideChats![0]!.messages.at(-1)!.text, "Side answer while main runs");
		assert.ok(settled.messages.some((message) => message.role === "assistant" && JSON.stringify(message.content).includes("Main finished later")));
	});

	it("asking with a pending question never changes the pending question or starts a turn", async () => {
		const f = sideFixture({ openQuestion: true });
		f.answer("Clarifies the open check");
		const before = chatStore.getChat(f.chatId)!;
		const pendingBefore = danglingQuestionOf(before.messages);
		assert.ok(pendingBefore);
		assert.equal(isTurnRunning(f.chatId), false);
		const lines = await readNdjson(await f.service.ask(f.chatId, { anchor: f.anchor, text: "what does continuous mean?", quotes: [] }));
		assert.equal(lines.at(-1)!.type, "done");
		const after = chatStore.getChat(f.chatId)!;
		assert.deepEqual(after.messages, before.messages);
		assert.deepEqual(danglingQuestionOf(after.messages), pendingBefore);
		assert.equal(isTurnRunning(f.chatId), false);
		assert.match(JSON.stringify(f.contexts[0]), /OPEN question/);
		assert.doesNotMatch(JSON.stringify(f.contexts[0]), /SECRET-KEY/);
	});

	it("deleting a chat stops its side answers and nothing recreates the record", async () => {
		const chat = chatStore.createChat("delete during side answer");
		const prose = assistant([{ type: "text", text: "Some prose." }], "stop", "prose_delete");
		chatStore.saveMessages(chat.id, [newUserMessage("teach me"), prose]);
		let aborted = false;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const model = createFauxCore({}).getModel();
		const engine: PiEngine = {
			model,
			streamFn: (_model, _context, options) => {
				const stream = createAssistantMessageEventStream();
				void (async () => {
					await gate;
					if (options?.signal?.aborted) aborted = true;
					const partial = fauxAssistantMessage("late");
					stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted" } });
					stream.end();
				})();
				options?.signal?.addEventListener("abort", () => {
					aborted = true;
					const partial = fauxAssistantMessage("late");
					stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted" } });
					stream.end();
				}, { once: true });
				return stream;
			},
		};
		const service = createSideChatService({ chatStore, engineFor: async () => engine, instructions: () => "SIDE" });
		const res = await service.ask(chat.id, { anchor: { messageId: prose.id }, text: "question", quotes: [] });
		const threadId = chatStore.getChat(chat.id)!.sideChats![0]!.id;
		assert.equal(recordBusy(`chats/${chat.id}.json`), true);
		const outcome = await deleteChatSession(chat.id, "preserve-graph");
		assert.equal(outcome.ok, true);
		assert.equal(aborted, true, "deleting stopped the running side answer");
		release();
		await readNdjson(res);
		await service.settled(chat.id, threadId);
		assert.equal(chatStore.getChat(chat.id), null, "the side answer never recreated the record");
		assert.equal(recordBusy(`chats/${chat.id}.json`), false);
	});
});

describe("side answer events and busy state", () => {
	it("emits side-chats-changed and marks the chat busy while an answer runs", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const events: string[] = [];
		const off = subscribe((event) => {
			if (event.type === "side-chats-changed") events.push((event as { chatId: string }).chatId);
		});
		const chat = chatStore.createChat("busy side");
		const prose = assistant([{ type: "text", text: "Prose." }], "stop", "prose_busy");
		chatStore.saveMessages(chat.id, [newUserMessage("teach me"), prose]);
		const faux = createFauxCore({});
		faux.appendResponses([async () => (await gate, fauxAssistantMessage("held"))]);
		const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };
		const service = createSideChatService({ chatStore, engineFor: async () => engine, instructions: () => "SIDE" });
		const res = await service.ask(chat.id, { anchor: { messageId: prose.id }, requestId: "busy_req", text: "q", quotes: [] });
		const threadId = chatStore.getChat(chat.id)!.sideChats![0]!.id;
		assert.equal(sideAnswerRunning(chat.id), true);
		assert.equal(recordBusy(`chats/${chat.id}.json`), true);
		assert.ok(events.includes(chat.id));
		// The in-progress record has no assistant answer yet, so a sync can never treat it as complete.
		assert.deepEqual(chatStore.getChat(chat.id)!.sideChats![0]!.messages.map((message) => message.role), ["user"]);
		release();
		await readNdjson(res);
		await service.settled(chat.id, threadId);
		assert.equal(sideAnswerRunning(chat.id), false);
		assert.equal(recordBusy(`chats/${chat.id}.json`), false);
		assert.equal(chatStore.getChat(chat.id)!.sideChats![0]!.messages.at(-1)!.text, "held");
		off();
	});
});
