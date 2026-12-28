/**
 * Side questions: the pure lesson view (spoiler rule for every question
 * tool, compaction cut), input validation, delivery entries, the store seam,
 * the instructions, and the server service end to end on faux streams.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-side-chat-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { chatStore } = await import("../src/store/chats.ts");
const { createSideChatService } = await import("../src/server/side-chat.ts");
const { composeSideChatInstructions } = await import("../src/agent/side-chat.ts");
const { subscribe } = await import("../src/core/events.ts");
const core = await import("../src/core/index.ts");
import { createAssistantMessageEventStream, createFauxCore, fauxAssistantMessage, fauxToolCall, type AssistantMessage, type ToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import type { LhMessage, QuestionAnswerData, SideChatThread } from "../src/core/index.ts";
import type { PiEngine } from "../src/agent/models.ts";

const {
	parseSideAskInput,
	SideChatInputError,
	sideChatLessonDocument,
	sideChatModelTurns,
	sideConversationEntries,
	sideThreadAwaitsAnswer,
	handlesSideQuestionTool,
	SIDE_HANDLED_QUESTION_TOOLS,
	SIDE_HANDLED_PRACTICE_TOOLS,
	QUESTION_TOOLS,
	newCompactionMarker,
	newUserMessage,
	newThinkingMessage,
	toLlmMessages,
	asAgentMessages,
	projectView,
	sessionMarkdown,
	serializeForSummary,
	endsInDismissal,
	needsContinuation,
	nativeInputCause,
} = { ...core, QUESTION_TOOLS: core.QUESTION_TOOLS };

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

let seq = 0;
function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): LhMessage {
	const base = fauxAssistantMessage("x");
	return { ...base, content, stopReason, id: `msg_a${seq++}` } as LhMessage;
}
const text = (t: string) => ({ type: "text" as const, text: t });
const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({ type: "toolCall", id, name, arguments: args as ToolCall["arguments"] });
function result(toolCallId: string, toolName: string, details: unknown, isError = false): LhMessage {
	return { role: "toolResult", toolCallId, toolName, content: [text("ok")], details: details as never, isError, timestamp: Date.now(), id: `msg_r${seq++}` } as LhMessage;
}

const QUIZ_ARGS = {
	type: "check",
	nodeId: "limits",
	question: "QUIZ_VISIBLE question",
	options: [
		{ label: "QUIZ_OPT_ONE", value: "a" },
		{ label: "QUIZ_OPT_TWO", value: "b" },
	],
	explanation: "QUIZ_SECRET_EXPLANATION",
	correctAnswer: "a",
};
const PROBE_ARGS = {
	question: "PROBE_VISIBLE question",
	options: [
		{ label: "PROBE_OPT_ONE", value: "a" },
		{ label: "PROBE_OPT_TWO", value: "b" },
	],
	explanation: "PROBE_SECRET_EXPLANATION",
	correctAnswer: "a",
};
const AP_MCQ_ARGS = {
	topicId: "topic",
	question: "APMCQ_VISIBLE question",
	options: [
		{ label: "APMCQ_OPT_ONE", value: "a" },
		{ label: "APMCQ_OPT_TWO", value: "b" },
		{ label: "APMCQ_OPT_THREE", value: "c" },
		{ label: "APMCQ_OPT_FOUR", value: "d" },
	],
	correctAnswer: "a",
	optionNotes: ["NOTE_SECRET_1", "NOTE_SECRET_2", "NOTE_SECRET_3", "NOTE_SECRET_4"],
	details: "APMCQ_DETAILS",
};
const AP_GEN_ARGS = {
	title: "APGEN_VISIBLE_TITLE",
	stem: "APGEN_VISIBLE_STEM",
	parts: [
		{
			label: "a",
			prompt: "APGEN_VISIBLE_PROMPT",
			topicId: "topic",
			answer: "APGEN_SECRET_ANSWER",
			points: ["APGEN_SECRET_RUBRIC"],
		},
	],
	details: "APGEN_DETAILS",
};

function answeredQuiz(): QuestionAnswerData {
	return {
		kind: "quiz",
		tool: "quiz",
		questionText: "What is 2+2?",
		options: [
			{ index: 1, label: "3" },
			{ index: 2, label: "4" },
		],
		dontKnow: false,
		answers: [{ index: 1, label: "3", value: "3" }],
		correct: false,
		correctIndices: [2],
		explanation: "Two pairs make four.",
		confidence: 70,
		thinking: "I counted wrong",
		answeredAt: new Date().toISOString(),
	};
}

// ── input validation ────────────────────────────────────────────────────────

describe("side ask input", () => {
	it("accepts a first question with or without an anchor, a follow-up and a retry", () => {
		const input = parseSideAskInput({ anchor: { messageId: "msg_1" }, text: "  why?  ", quotes: ["  q1 ", ""] });
		assert.equal(input.text, "why?");
		assert.deepEqual(input.quotes, ["q1"]);
		assert.deepEqual(input.anchor, { messageId: "msg_1" });
		assert.equal(parseSideAskInput({ text: "no anchor yet" }).anchor, undefined);
		assert.equal(parseSideAskInput({ text: "q", anchor: null }).anchor, undefined);
		assert.equal(parseSideAskInput({ threadId: "side_x", text: "more" }).threadId, "side_x");
		const retry = parseSideAskInput({ threadId: "side_x", retry: true });
		assert.equal(retry.retry, true);
		assert.equal(retry.text, "");
		assert.equal(parseSideAskInput({ text: "q", quotes: ["a", "b"], requestId: "req_1" }).requestId, "req_1");
	});

	it("clips long quotes and refuses bad shapes and limits", () => {
		const long = parseSideAskInput({ text: "q", quotes: ["x".repeat(5_000)] });
		assert.equal(long.quotes?.[0]?.length, 4_001);
		for (const bad of [
			null,
			{ text: "", anchor: { messageId: "m" } },
			{ text: "q", anchor: "nope" },
			{ text: "q", anchor: { messageId: "bad id!" } },
			{ text: "q", quotes: "nope" },
			{ text: "q", quotes: ["1", "2", "3", "4", "5", "6"] },
			{ retry: true },
			{ text: "x".repeat(8_001) },
			{ text: "q", requestId: "bad id!" },
		]) {
			assert.throws(() => parseSideAskInput(bad), SideChatInputError, JSON.stringify(bad)?.slice(0, 60));
		}
	});
});

// ── the lesson document (spoilers) ──────────────────────────────────────────

describe("side lesson document", () => {
	it("renders prose, learner text and answered checks in full", () => {
		const doc = sideChatLessonDocument([
			newUserMessage("I want to learn arithmetic"),
			assistant([text("Addition combines counts."), call("q1", "quiz", { ...QUIZ_ARGS, question: "What is 2+2?", correctAnswer: "b", options: [{ label: "4", value: "b" }, { label: "3", value: "a" }] })]),
			result("q1", "quiz", answeredQuiz()),
		]);
		assert.match(doc, /### Learner\n\nI want to learn arithmetic/);
		assert.match(doc, /### Teacher\n\nAddition combines counts\./);
		assert.match(doc, /Check question \(answered\)/);
		assert.match(doc, /- 1\. 3 \*\(chosen by the learner\)\*/);
		assert.match(doc, /- 2\. 4 \*\(correct\)\*/);
		assert.match(doc, /Verdict: incorrect/);
		assert.match(doc, /Two pairs make four/);
		assert.match(doc, /confidence: 70%/);
		assert.match(doc, /I counted wrong/);
	});

	it("shows every OPEN question tool without its hidden half", () => {
		const posed = assistant([
			text("Let us check everything."),
			call("q-quiz", "quiz", QUIZ_ARGS),
			call("q-probe", "probe", PROBE_ARGS),
			call("q-explain", "explain", { question: "EXPLAIN_VISIBLE question", correctAnswer: "EXPLAIN_SECRET_COMMITTED" }),
			call("q-recall", "recall", { question: "RECALL_VISIBLE question", correctAnswer: "RECALL_SECRET_COMMITTED" }),
			call("q-ask", "ask_user_question", { question: "ASK_VISIBLE question", details: "ASK_DETAILS", options: [{ label: "ASK_OPT_ONE" }, { label: "ASK_OPT_TWO" }] }),
			call("q-check", "check_point", { ask: { pointId: "p1", itemId: "i1", question: "CHECK_VISIBLE question", correctAnswer: "CHECK_SECRET_COMMITTED", details: "CHECK_DETAILS" } }),
			call("q-apmcq", "ap_mcq", AP_MCQ_ARGS),
			call("q-apfrq", "ap_frq", { questionId: "apfrq_1", details: "APFRQ_DETAILS" }),
			call("q-apgen", "ap_frq_gen", AP_GEN_ARGS),
			call("q-apq", "ap_question", { ask: { mcq: { ...AP_MCQ_ARGS, question: "APQ_VISIBLE question", optionNotes: ["APQ_SECRET_NOTE_1", "APQ_SECRET_NOTE_2", "APQ_SECRET_NOTE_3", "APQ_SECRET_NOTE_4"] } } }),
		]);
		const doc = sideChatLessonDocument([posed]);
		for (const visible of [
			"QUIZ_VISIBLE question",
			"QUIZ_OPT_ONE",
			"QUIZ_OPT_TWO",
			"PROBE_VISIBLE question",
			"PROBE_OPT_ONE",
			"EXPLAIN_VISIBLE question",
			"RECALL_VISIBLE question",
			"ASK_VISIBLE question",
			"ASK_OPT_ONE",
			"CHECK_VISIBLE question",
			"APMCQ_VISIBLE question",
			"APMCQ_OPT_FOUR",
			"apfrq_1",
			"APFRQ_DETAILS",
			"APGEN_VISIBLE_TITLE",
			"APGEN_VISIBLE_STEM",
			"APGEN_VISIBLE_PROMPT",
			"APQ_VISIBLE question",
		]) {
			assert.ok(doc.includes(visible), `missing visible question content: ${visible}`);
		}
		for (const secret of [
			"QUIZ_SECRET_EXPLANATION",
			"PROBE_SECRET_EXPLANATION",
			"EXPLAIN_SECRET_COMMITTED",
			"RECALL_SECRET_COMMITTED",
			"CHECK_SECRET_COMMITTED",
			"NOTE_SECRET_1",
			"APGEN_SECRET_ANSWER",
			"APGEN_SECRET_RUBRIC",
			"APQ_SECRET_NOTE_1",
			"correctAnswer",
			"optionNotes",
			"\"a\"",
		]) {
			assert.ok(!doc.includes(secret), `leaked hidden answer content: ${secret}`);
		}
		assert.equal((doc.match(/### OPEN question/g) ?? []).length, 10);
	});

	it("hides the ACTIVE problem's solution and reveals concluded ones", () => {
		const active = sideChatLessonDocument([
			assistant([text("Try this."), call("p1", "problem", { statement: "Integrate x dx.", mode: "recall", modelSolution: "SECRET-SOLUTION x^2/2" })]),
			result("p1", "problem", null),
			newThinkingMessage("p1", "maybe power rule?"),
		]);
		assert.match(active, /OPEN problem/);
		assert.match(active, /Integrate x dx\./);
		assert.match(active, /### Learner \(notes on the problem\)\n\nmaybe power rule\?/);
		assert.doesNotMatch(active, /SECRET-SOLUTION/);

		const concluded = sideChatLessonDocument([
			assistant([call("p2", "problem", { statement: "Integrate x dx.", mode: "recall", modelSolution: "REVEALED x^2/2" })]),
			result("p2", "problem", null),
			assistant([call("c2", "conclude", { outcome: "solved", verdict: "Clean." })]),
			result("c2", "conclude", null),
		]);
		assert.doesNotMatch(concluded, /OPEN problem/);
		assert.match(concluded, /REVEALED x\^2\/2/);
		assert.match(concluded, /Clean\./);
	});

	it("fails closed for an unknown question tool (its input never enters the document)", () => {
		const doc = sideChatLessonDocument([
			assistant([
				text("Something new."),
				call("u1", "future_question_tool", { question: "UNKNOWN_VISIBLE", correctAnswer: "UNKNOWN_SECRET", explanation: "UNKNOWN_EXPLAIN" }),
			]),
		]);
		assert.equal(doc.includes("UNKNOWN"), false);
	});

	it("guards every known question tool and practice tool with a handler", () => {
		for (const tool of QUESTION_TOOLS) {
			assert.ok(handlesSideQuestionTool(tool), `unhandled question tool: ${tool}`);
			assert.ok(SIDE_HANDLED_QUESTION_TOOLS.includes(tool), `missing from handled list: ${tool}`);
		}
		for (const tool of ["problem", "conclude"]) {
			assert.ok(SIDE_HANDLED_PRACTICE_TOOLS.includes(tool), `unhandled practice tool: ${tool}`);
		}
		// A new tool in QUESTION_TOOLS makes this fail until it is projected.
		assert.deepEqual([...SIDE_HANDLED_QUESTION_TOOLS].sort(), [...QUESTION_TOOLS].sort());
	});

	it("honors the active compaction cut without disclosing a model-private summary", () => {
		const old = newUserMessage("OLD-CONTENT");
		const kept = newUserMessage("KEPT-CONTENT");
		const marker = newCompactionMarker("SUMMARY-TEXT", { firstKeptMessageId: kept.id, tokensBefore: 1, at: new Date().toISOString() });
		const doc = sideChatLessonDocument([old, kept, marker]);
		assert.match(doc, /private summary is not supplied/);
		assert.doesNotMatch(doc, /SUMMARY-TEXT/);
		assert.match(doc, /KEPT-CONTENT/);
		assert.doesNotMatch(doc, /OLD-CONTENT/);
	});

	it("keeps an open assessment visible across a compaction cut without its key", () => {
		const old = assistant([
			call("q-old", "quiz", QUIZ_ARGS),
			call("p-old", "problem", { statement: "OLD-PROBLEM", mode: "recall", modelSolution: "OLD-SOLUTION" }),
		]);
		const problemAck = result("p-old", "problem", null);
		const kept = newUserMessage("KEPT");
		const marker = newCompactionMarker("SUMMARY WITH KEY", { firstKeptMessageId: kept.id, tokensBefore: 1, at: new Date().toISOString() });
		const doc = sideChatLessonDocument([old, problemAck, kept, marker]);
		assert.match(doc, /QUIZ_VISIBLE question/);
		assert.match(doc, /OLD-PROBLEM/);
		assert.doesNotMatch(doc, /QUIZ_SECRET_EXPLANATION/);
		assert.doesNotMatch(doc, /OLD-SOLUTION/);
		assert.doesNotMatch(doc, /SUMMARY WITH KEY/);
	});

	it("puts the lesson + anchor passage in the first turn and replays answers with notes", () => {
		const thread: SideChatThread = {
			id: "side_t",
			anchor: { messageId: "m" },
			createdAt: "",
			messages: [
				{ id: "1", role: "user", text: "first?", quotes: ["HIGHLIGHT"], at: "" },
				{ id: "2", role: "assistant", text: "partial", stopped: true, at: "" },
				{ id: "3", role: "user", text: "second?", at: "" },
			],
		};
		const turns = sideChatModelTurns(thread, "LESSON-DOC", "THE-PASSAGE");
		assert.deepEqual(turns.map((turn) => turn.role), ["user", "assistant", "user"]);
		assert.match(turns[0]!.text, /<lesson>\nLESSON-DOC\n<\/lesson>/);
		assert.match(turns[0]!.text, /<passage>\nTHE-PASSAGE\n<\/passage>/);
		assert.match(turns[0]!.text, /<quote>\nHIGHLIGHT\n<\/quote>/);
		assert.match(turns[1]!.text, /stopped this answer/);
		assert.doesNotMatch(turns[2]!.text, /<lesson>/);
		assert.equal(sideThreadAwaitsAnswer(thread), true);
	});
});

// ── append-only delivery entries ────────────────────────────────────────────

describe("append-only main-tutor delivery", () => {
	const live: SideChatThread = {
		id: "side_segment",
		anchor: { messageId: "lesson" },
		createdAt: "2026-11-05T00:00:00Z",
		messages: [
			{ id: "question", role: "user", text: "Why can we take the limit?", quotes: ["The function is continuous."], at: "2026-11-05T00:00:01Z" },
			{ id: "reply", role: "assistant", text: "Continuity lets us pass the limit through the function.", at: "2026-11-05T00:00:02Z" },
		],
	};
	const entries = (messages: LhMessage[], threads: SideChatThread[]) => sideConversationEntries({ messages, sideChats: threads });

	it("records each completed exchange once, labelled learner/helper, and ignores an unfinished trailing question", () => {
		const messages = [newUserMessage("Explain continuity"), assistant([text("The function is continuous.")])];
		const unfinished = { ...live, messages: [...live.messages, { id: "pending", role: "user" as const, text: "WAITING QUESTION", at: "2026-11-05T00:00:03Z" }] };
		const updates = entries(messages, [unfinished]);
		assert.equal(updates.length, 2);
		assert.match(updates[0]!.content, /Learner:\nWhy can we take the limit\?/);
		assert.match(updates[0]!.content, /Quoted tutor passage:\nThe function is continuous\./);
		assert.match(updates[1]!.content, /Helper:\nContinuity lets us pass the limit through the function\./);
		assert.doesNotMatch(JSON.stringify(updates), /WAITING QUESTION/);
		const projected = toLlmMessages(asAgentMessages([...messages, ...updates]));
		assert.equal(projected.at(-1)!.role, "user");
		assert.doesNotMatch(JSON.stringify(projected), /customType|threadId|updates/);
		assert.equal(nativeInputCause(updates[0]!, messages as never), "neutral");
		assert.deepEqual(entries([...messages, ...updates], [unfinished]), []);
		// The lesson document never feeds the helper its own exchanges.
		const document = sideChatLessonDocument([...messages, ...updates]);
		assert.match(document, /The function is continuous/);
		assert.doesNotMatch(document, /Why can we take the limit|Helper:|Recorded learner/);
	});

	it("appends a continued reply's suffix and later follow-ups without rewriting prior entries", () => {
		const partial = { ...live, messages: [live.messages[0]!, { ...live.messages[1]!, text: "Continuity lets" }] };
		const first = entries([], [partial]);
		const unchanged = structuredClone(first);
		const complete = { ...live, messages: [live.messages[0]!, { ...live.messages[1]!, text: "Continuity lets us pass the limit." }] };
		const next = entries(first, [complete]);
		assert.equal(next.length, 1);
		assert.match(next[0]!.content, /continued reply/);
		assert.match(next[0]!.content, / us pass the limit/);
		assert.doesNotMatch(JSON.stringify(next), /Continuity lets/);
		assert.deepEqual(first, unchanged);
		const wire = JSON.stringify(toLlmMessages(asAgentMessages([...first, ...next])));
		assert.equal(wire.split("Continuity lets").length - 1, 1);
		assert.deepEqual(entries([...first, ...next], [complete]), []);
	});

	it("reports stopped/failed status once, survives compaction, and is invisible to chrome/export", () => {
		const partial = { ...live, messages: [live.messages[0]!, { ...live.messages[1]!, text: "Continuity", stopped: true }] };
		const first = entries([], [partial]);
		assert.match(first[1]!.content, /incomplete/);
		const marked = { ...partial, messages: [partial.messages[0]!, { ...partial.messages[1]!, stopped: undefined, error: "failed" }] };
		const second = entries(first, [marked]);
		assert.match(second[0]!.content, /incomplete/);

		const compaction: LhMessage = { id: "cut", role: "custom", customType: "compaction", content: "Earlier history summary", details: {}, display: false, timestamp: 3 };
		assert.deepEqual(entries([...first, ...second, compaction], [marked]), []);
		const lesson = assistant([text("An explanation.")]);
		const updates = entries([lesson], [live]);
		const view = projectView([lesson, ...updates, assistant([text("Next step.")])]);
		assert.equal(view.length, 1);
		assert.doesNotMatch(sessionMarkdown([lesson, ...updates]), /Why can we take the limit/);
		assert.match(serializeForSummary(updates), /LEARNER–HELPER CONVERSATION/);
	});

	it("is neutral to dismissal and continuation decisions", () => {
		const updates = entries([], [live]);
		const dismissal: LhMessage = { id: "dismissal", role: "toolResult", toolCallId: "question", toolName: "quiz", content: [{ type: "text", text: "Skipped" }], details: { dismissed: true }, isError: false, timestamp: 1 };
		assert.equal(endsInDismissal([dismissal, ...updates]), true);
		assert.equal(needsContinuation([dismissal, ...updates]), false);
		const answer: LhMessage = { id: "answer", role: "toolResult", toolCallId: "question", toolName: "quiz", content: [{ type: "text", text: "Answer" }], details: answeredQuiz() as never, isError: false, timestamp: 1 };
		const question = assistant([call("question", "quiz", QUIZ_ARGS)], "toolUse");
		assert.equal(needsContinuation([question, answer, ...updates]), true);
	});
});

// ── instructions ────────────────────────────────────────────────────────────

describe("side instructions", () => {
	it("compose the side base with the shared voice/accuracy/formatting appendix", () => {
		const prompt = composeSideChatInstructions();
		assert.match(prompt, /## Side questions/);
		assert.match(prompt, /OPEN question/);
		assert.match(prompt, /## Voice/);
		assert.match(prompt, /## Accuracy/);
		assert.match(prompt, /## Formatting/);
		assert.match(prompt, /normally one or two short sentences in plain prose/);
		assert.ok(prompt.indexOf("## Side-answer brevity") > prompt.indexOf("## Formatting"), "side brevity wins over the shared appendix");
		assert.doesNotMatch(prompt, /probe_done|plan_init/, "no teaching base or tool doctrine");
	});

	it("keeps side brevity last while honoring enabled shared overrides", async () => {
		const { PROMPTS_OVERRIDE_DIR } = await import("../config.ts");
		const file = path.join(PROMPTS_OVERRIDE_DIR, "shared", "10-voice.md");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "OVERRIDE VOICE: a deliberately lengthy style.");
		try {
			const prompt = composeSideChatInstructions({ "shared/10-voice.md": true });
			assert.match(prompt, /OVERRIDE VOICE/);
			assert.ok(prompt.indexOf("## Side-answer brevity") > prompt.indexOf("OVERRIDE VOICE"));
			assert.doesNotMatch(composeSideChatInstructions(), /OVERRIDE VOICE/);
		} finally {
			fs.rmSync(file);
		}
	});
});

// ── store seam ──────────────────────────────────────────────────────────────

describe("side store seam", () => {
	it("updates threads without touching messages, and the list omits them", () => {
		const chat = chatStore.createChat("store");
		chatStore.saveMessages(chat.id, [newUserMessage("hello")]);
		const thread: SideChatThread = { id: "side_a", anchor: { messageId: "m" }, createdAt: "", messages: [] };
		assert.equal(chatStore.updateSideChats(chat.id, (threads) => [...threads, thread])?.length, 1);
		// A concurrent turn persist re-reads the record: the thread survives,
		// and a side write preserves the turn's messages.
		chatStore.saveMessages(chat.id, [newUserMessage("hello"), newUserMessage("again")]);
		chatStore.updateSideChats(chat.id, (threads) => threads);
		chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "x" } });
		chatStore.saveTree(chat.id, { nodes: [], edges: [], version: 1 });
		const record = chatStore.getChat(chat.id)!;
		assert.equal(record.sideChats?.length, 1);
		assert.equal(record.messages.length, 2);
		const summary = chatStore.listChats().find((entry) => entry.id === chat.id) as unknown as Record<string, unknown>;
		assert.equal(summary.sideChats, undefined);
		chatStore.updateSideChats(chat.id, () => []);
		assert.equal(chatStore.getChat(chat.id)!.sideChats, undefined);
		assert.equal(chatStore.updateSideChats("chat_missing", (threads) => threads), null);
	});
});

// ── the service, end to end ────────────────────────────────────────────────

interface Ndjson {
	type: string;
	text?: string;
	error?: string;
	thread?: SideChatThread;
}

async function readAll(res: Response): Promise<Ndjson[]> {
	const body = await res.text();
	return body
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => JSON.parse(line) as Ndjson);
}

function setup() {
	const faux = createFauxCore({});
	const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };
	const contexts: TranscriptContext[] = [];
	let refusal: Response | null = null;
	const service = createSideChatService({
		chatStore,
		engineFor: async () => refusal ?? engine,
		instructions: () => "SIDE-INSTRUCTIONS",
	});
	const chat = chatStore.createChat("side");
	const prose = assistant([text("First paragraph.\n\nSecond paragraph."), call("q9", "quiz", QUIZ_ARGS)]);
	chatStore.saveMessages(chat.id, [newUserMessage("teach me"), prose]);
	const anchor = { messageId: prose.id };
	const answer = (reply: string | AssistantMessage) =>
		faux.appendResponses([
			(context) => {
				contexts.push(context);
				return typeof reply === "string" ? fauxAssistantMessage(reply) : reply;
			},
		]);
	return { faux, service, chatId: chat.id, anchor, answer, contexts, refuse: (r: Response | null) => (refusal = r) };
}

describe("side chat service", () => {
	it("answers a first question: NDJSON wire, saved thread, usage, events, untouched messages", async () => {
		const { service, chatId, anchor, answer, contexts } = setup();
		const events: string[] = [];
		const off = subscribe((event) => {
			if ("chatId" in event && (event as { chatId?: string }).chatId === chatId) events.push(event.type);
		});
		answer("Because the limit never evaluates at zero.");
		const before = chatStore.getChat(chatId)!.messages;
		const lines = await readAll(await service.ask(chatId, { anchor, text: "why h→0?", quotes: ["the limit"] }));
		off();
		assert.equal(lines[0]!.type, "thread");
		assert.equal(lines[0]!.thread!.messages.length, 1);
		assert.ok(lines.some((line) => line.type === "text"));
		const done = lines.at(-1)!;
		assert.equal(done.type, "done");
		assert.equal(done.thread!.messages[1]!.text, "Because the limit never evaluates at zero.");

		const record = chatStore.getChat(chatId)!;
		assert.deepEqual(record.messages, before, "the teaching record never changes");
		const thread = record.sideChats![0]!;
		assert.deepEqual(thread.anchor, anchor);
		assert.deepEqual(thread.messages.map((message) => message.role), ["user", "assistant"]);
		assert.deepEqual(thread.messages[0]!.quotes, ["the limit"]);
		assert.ok(record.turns?.some((turn) => turn.messageId === thread.messages[1]!.id), "usage keyed to the side answer");
		assert.ok(events.includes("side-chats-changed"));
		assert.ok(events.includes("record-changed"));

		const context = contexts[0]!;
		assert.match(JSON.stringify(context), /SIDE-INSTRUCTIONS/);
		const firstUser = JSON.stringify(context.messages.find((message) => message.role === "user"));
		assert.match(firstUser, /<lesson>/);
		assert.match(firstUser, /Second paragraph\./);
		assert.match(firstUser, /OPEN question/);
		assert.doesNotMatch(firstUser, /QUIZ_SECRET_EXPLANATION/);
		assert.equal(service.list(chatId)!.threads.length, 1);
		assert.equal(service.list(chatId)!.threads[0]!.messages[0]!.role, "user");
	});

	it("a follow-up continues the same thread and replays earlier answers", async () => {
		const { service, chatId, anchor, answer, contexts } = setup();
		answer("one");
		const first = (await readAll(await service.ask(chatId, { anchor, text: "q1", quotes: ["first selection"] }))).at(-1)!.thread!;
		answer("two");
		await readAll(await service.ask(chatId, { threadId: first.id, text: "q2", quotes: [] }));
		const thread = chatStore.getChat(chatId)!.sideChats![0]!;
		assert.deepEqual(thread.messages.map((message) => message.text), ["q1", "one", "q2", "two"]);
		assert.deepEqual(contexts.at(-1)!.messages.map((message) => message.role), ["system", "user", "assistant", "user"]);
		assert.match(JSON.stringify(contexts.at(-1)!.messages), /first selection/);
	});

	it("refuses bad anchors, unknown threads/chats, a busy thread and a missing model; refusals save nothing", async () => {
		const { service, chatId, anchor, answer, refuse, faux } = setup();
		assert.equal((await service.ask(chatId, { anchor: { messageId: "msg_missing" }, text: "q", quotes: [] })).status, 400);
		assert.equal((await service.ask(chatId, { threadId: "side_nope", text: "q", quotes: [] })).status, 404);
		assert.equal((await service.ask("chat_nope", { anchor, text: "q", quotes: [] })).status, 404);

		refuse(Response.json({ error: "No model configured" }, { status: 503 }));
		assert.equal((await service.ask(chatId, { anchor, text: "q", quotes: [] })).status, 503);
		assert.equal(chatStore.getChat(chatId)!.sideChats, undefined, "no orphan question");
		refuse(null);

		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		faux.appendResponses([async () => (await gate, fauxAssistantMessage("held"))]);
		const res = await service.ask(chatId, { anchor, text: "q", quotes: [] });
		const threadId = chatStore.getChat(chatId)!.sideChats![0]!.id;
		assert.equal(service.list(chatId)!.answering[threadId], "");
		assert.equal((await service.ask(chatId, { threadId, text: "again", quotes: [] })).status, 409);
		release();
		await readAll(res);
		assert.deepEqual(service.list(chatId)!.answering, {});
		answer("unused");
	});

	it("deduplicates the same requestId and can reconnect to a live answer", async () => {
		const { service, chatId, anchor, faux } = setup();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		let calls = 0;
		faux.appendResponses([async () => {
			calls++;
			await gate;
			return fauxAssistantMessage("answered once");
		}]);
		const first = await service.ask(chatId, { anchor, text: "q", quotes: [], requestId: "ask_uncertain" });
		const threadId = chatStore.getChat(chatId)!.sideChats![0]!.id;
		const second = await service.ask(chatId, { anchor, text: "q", quotes: [], requestId: "ask_uncertain" });
		const third = await service.watch(chatId, threadId);
		release();
		const [a, b, c] = await Promise.all([readAll(first), readAll(second), readAll(third)]);
		assert.equal(calls, 1, "one model call for one requestId");
		assert.equal(a.at(-1)!.type, "done");
		assert.equal(b.at(-1)!.type, "done");
		assert.equal(c.at(-1)!.type, "done");
		const record = chatStore.getChat(chatId)!;
		assert.equal(record.sideChats!.length, 1);
		assert.deepEqual(record.sideChats![0]!.messages.map((message) => message.text), ["q", "answered once"]);
		const replay = await readAll(await service.ask(chatId, { anchor, text: "q", quotes: [], requestId: "ask_uncertain" }));
		assert.equal(replay.at(-1)!.type, "done");
		assert.equal(record.sideChats![0]!.messages.length, 2);
	});

	it("closing the response does not stop the answer", async () => {
		const { service, chatId, anchor, faux } = setup();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		faux.appendResponses([() => new Promise((resolve) => { void gate.then(() => resolve(fauxAssistantMessage("finished without reader"))); })]);
		const res = await service.ask(chatId, { anchor, text: "q", quotes: [] });
		const reader = res.body!.getReader();
		await reader.read();
		await reader.cancel();
		release();
		const threadId = chatStore.getChat(chatId)!.sideChats![0]!.id;
		await service.settled(chatId, threadId);
		const thread = chatStore.getChat(chatId)!.sideChats![0]!;
		assert.equal(thread.messages.at(-1)!.text, "finished without reader");
	});

	it("stop keeps the partial answer as stopped", async () => {
		const chat = chatStore.createChat("side stop");
		const prose = assistant([text("A paragraph.")]);
		chatStore.saveMessages(chat.id, [newUserMessage("teach me"), prose]);
		const baseModel = createFauxCore({}).getModel();
		const engine: PiEngine = {
			model: baseModel,
			streamFn: (_model, _context, options) => {
				const stream = createAssistantMessageEventStream();
				const partial = fauxAssistantMessage("partial answer");
				queueMicrotask(() => {
					stream.push({ type: "start", partial });
					stream.push({ type: "text_delta", contentIndex: 0, delta: "partial answer", partial });
				});
				options?.signal?.addEventListener("abort", () => {
					stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted" } });
					stream.end();
				}, { once: true });
				return stream;
			},
		};
		const service = createSideChatService({ chatStore, engineFor: async () => engine, instructions: () => "SIDE-INSTRUCTIONS" });
		const chatId = chat.id;
		const anchor = { messageId: prose.id };
		const res = await service.ask(chatId, { anchor, text: "long?", quotes: [] });
		const threadId = chatStore.getChat(chatId)!.sideChats![0]!.id;
		const reader = res.body!.getReader();
		const decoder = new TextDecoder();
		let seen = "";
		while (!seen.includes("partial answer")) seen += decoder.decode((await reader.read()).value);
		assert.equal(service.stop(chatId, threadId), true);
		await service.settled(chatId, threadId);
		const last = chatStore.getChat(chatId)!.sideChats![0]!.messages.at(-1)!;
		assert.equal(last.role, "assistant");
		assert.equal(last.stopped, true);
		assert.equal(last.text, "partial answer");
		assert.equal(service.stop(chatId, threadId), false, "nothing left to stop");
		await reader.cancel();
	});

	it("saves a failed answer and retry re-answers the same question", async () => {
		const { service, chatId, anchor, answer } = setup();
		answer(fauxAssistantMessage("", { stopReason: "error", errorMessage: "upstream 500" }));
		await readAll(await service.ask(chatId, { anchor, text: "q", quotes: [] }));
		let thread = chatStore.getChat(chatId)!.sideChats![0]!;
		assert.equal(thread.messages.at(-1)!.error, "upstream 500");
		answer("recovered");
		await readAll(await service.ask(chatId, { threadId: thread.id, retry: true }));
		thread = chatStore.getChat(chatId)!.sideChats![0]!;
		assert.deepEqual(thread.messages.map((message) => [message.role, message.text, message.error]), [["user", "q", undefined], ["assistant", "", "upstream 500"], ["assistant", "recovered", undefined]]);
		assert.equal((await service.ask(chatId, { threadId: thread.id, retry: true })).status, 409, "nothing to retry");
	});

	it("deleting the whole session stops answers and never resurrects it", async () => {
		const { service, chatId, anchor, faux } = setup();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		faux.appendResponses([async () => (await gate, fauxAssistantMessage("orphan"))]);
		const res = await service.ask(chatId, { anchor, text: "q", quotes: [] });
		const threadId = chatStore.getChat(chatId)!.sideChats![0]!.id;
		chatStore.deleteChat(chatId);
		service.stopAll(chatId);
		release();
		const lines = await readAll(res);
		assert.equal(lines.at(-1)!.type, "error");
		await service.settled(chatId, threadId);
		assert.equal(chatStore.getChat(chatId), null);
	});
});

describe("production model resolution", () => {
	it("returns 503 with a plain error when the session has no model configured", async () => {
		const { sideChats } = await import("../src/server/side-chat.ts");
		const chat = chatStore.createChat("no model");
		chatStore.saveMessages(chat.id, [newUserMessage("teach me")]);
		const missingThread = await sideChats.ask(chat.id, { threadId: "side_nope", text: "q", quotes: [] });
		assert.equal(missingThread.status, 404, "unknown thread is validated before model resolution");
		const response = await sideChats.ask(chat.id, { text: "q", quotes: [] });
		assert.equal(response.status, 503);
		const body = (await response.json()) as { error?: unknown };
		assert.equal(typeof body.error, "string");
		assert.equal(chatStore.getChat(chat.id)!.sideChats, undefined, "no thread is created on refusal");
	});
});

describe("side chat provider routing", () => {
	it("carries the chat id as the provider session for API-key providers", async () => {
		const faux = createFauxCore({});
		faux.appendResponses([() => fauxAssistantMessage("Short answer.")]);
		let seen: string | undefined;
		let tools: unknown;
		const engine: PiEngine = {
			model: { ...faux.getModel(), provider: "opencode-go", id: "claude-haiku-5-5" },
			streamFn: (model, context, options) => {
				seen = options?.sessionId;
				tools = (context.messages[0] as { content?: unknown } | undefined)?.content;
				return faux.streamSimple(model, context, options);
			},
		};
		const service = createSideChatService({ chatStore, engineFor: async () => engine, instructions: () => "SIDE-INSTRUCTIONS" });
		const chat = chatStore.createChat("side routing");
		const prose = assistant([text("A paragraph the learner selects.")]);
		chatStore.saveMessages(chat.id, [newUserMessage("teach me"), prose]);
		const lines = await readAll(await service.ask(chat.id, { anchor: { messageId: prose.id }, text: "why?", quotes: [] }));
		assert.equal(lines.at(-1)!.type, "done");
		assert.equal(seen, chat.id);
		assert.ok(tools !== undefined);
	});

	it("does not record usage refused by the provider's admission check", async () => {
		const faux = createFauxCore({});
		faux.appendResponses([() => fauxAssistantMessage("Short answer.")]);
		const engine = { model: faux.getModel(), streamFn: faux.streamSimple, sideUsageAdmitted: () => false };
		const service = createSideChatService({ chatStore, engineFor: async () => engine, instructions: () => "SIDE-INSTRUCTIONS" });
		const chat = chatStore.createChat("side refused usage");
		const prose = assistant([text("A paragraph.")]);
		chatStore.saveMessages(chat.id, [newUserMessage("teach me"), prose]);
		const lines = await readAll(await service.ask(chat.id, { anchor: { messageId: prose.id }, text: "why?", quotes: [] }));
		assert.equal(lines.at(-1)!.type, "done");
		assert.equal(chatStore.getChat(chat.id)!.turns, undefined);
	});

	it("never passes a session id to Claude Code (never reuses or disturbs the lesson CLI process)", async () => {
		const { CLAUDE_CODE_PROVIDER } = await import("../src/core/contracts/claude-code.ts");
		const faux = createFauxCore({});
		faux.appendResponses([() => fauxAssistantMessage("Short answer.")]);
		let seen: string | undefined = "sentinel";
		const engine: PiEngine = {
			model: { ...faux.getModel(), provider: CLAUDE_CODE_PROVIDER, id: "sonnet" },
			streamFn: (model, context, options) => {
				seen = options?.sessionId;
				return faux.streamSimple(model, context, options);
			},
		};
		const service = createSideChatService({ chatStore, engineFor: async () => engine, instructions: () => "SIDE-INSTRUCTIONS" });
		const chat = chatStore.createChat("side claude code");
		const prose = assistant([text("A paragraph.")]);
		chatStore.saveMessages(chat.id, [newUserMessage("teach me"), prose]);
		await readAll(await service.ask(chat.id, { anchor: { messageId: prose.id }, text: "why?", quotes: [] }));
		assert.equal(seen, undefined, "no Claude Code session id means no live process reuse");
	});
});
