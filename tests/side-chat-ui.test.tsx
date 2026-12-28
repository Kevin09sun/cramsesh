import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { sideChatLessonDocument, type LhMessage, type SideChatThread } from "../src/core/index.ts";
import { SideMessages } from "../components/side-chat.tsx";
import { fragmentText, wordEdges } from "../components/side-chat-quote.ts";
import { canRetrySide, readSideStream, sideChatsByRecency, SideStreamLost } from "../components/use-side-chat.ts";

const thread = (id: string, messages: Partial<SideChatThread["messages"][number]>[]): SideChatThread => ({
	id, anchor: null, createdAt: "2026-12-27T10:00:00.000Z",
	messages: messages.map((m, i) => ({ id: `${id}-${i}`, role: "user", text: "", at: "2026-12-27T10:00:00.000Z", ...m }) as SideChatThread["messages"][number]),
});

describe("side chat panel", () => {
	it("shows questions with their quotes, answers, and how an answer ended", () => {
		const html = renderToStaticMarkup(<SideMessages sending={null} answer={undefined} thread={thread("a", [
			{ text: "Why?", quotes: ["the slope is velocity"] },
			{ role: "assistant", text: "Because", stopped: true },
			{ text: "And then?" },
			{ role: "assistant", text: "", error: "The model is busy." },
		])} />);
		assert.match(html, /the slope is velocity/);
		assert.match(html, /Stopped/);
		assert.match(html, /didn&#x27;t finish\. The model is busy\./);
		assert.doesNotMatch(html, /side-answer-live/);
	});
	it("shows the question at once, before the server has it", () => {
		const html = renderToStaticMarkup(<SideMessages thread={undefined} sending={{ text: "What is a node?", quotes: [] }} answer={undefined} />);
		assert.match(html, /What is a node\?/);
		assert.match(html, /side-answer-live/);
	});
	it("offers another try only when the last question has no full answer", () => {
		assert.equal(canRetrySide(undefined), false);
		assert.equal(canRetrySide(thread("a", [{ text: "Q" }])), true);
		assert.equal(canRetrySide(thread("a", [{ text: "Q" }, { role: "assistant", text: "", error: "x" }])), true);
		assert.equal(canRetrySide(thread("a", [{ text: "Q" }, { role: "assistant", text: "half", stopped: true }])), false);
	});
	it("lists the latest activity first", () => {
		const old = thread("old", [{ at: "2026-12-27T10:00:00.000Z" }, { at: "2026-12-27T12:00:00.000Z" }]);
		assert.deepEqual(sideChatsByRecency([thread("new", [{ at: "2026-12-27T11:00:00.000Z" }]), old]).map((t) => t.id), ["old", "new"]);
	});
});

describe("side answer stream", () => {
	const stream = (...chunks: string[]) => new Response(new ReadableStream({
		start(c) { for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk)); c.close(); },
	}));
	it("puts lines back together across chunks", async () => {
		const seen: string[] = [];
		await readSideStream(stream('{"type":"text","te', 'xt":"é"}\n{"type":"done","thread":{"id":"t"}}'), (e) => seen.push(e.type));
		assert.deepEqual(seen, ["text", "done"]);
	});
	it("tells a broken connection apart from a refusal", async () => {
		await assert.rejects(readSideStream(stream('{"type":"text","text":"a"}\n'), () => {}), SideStreamLost);
		await assert.rejects(readSideStream(Response.json({ error: "Type a question first." }, { status: 400 }), () => {}), /Type a question first/);
	});
});

describe("quoting the lesson", () => {
	const quote = (html: string) => fragmentText(parseHTML(`<body><div id="q">${html}</div></body>`).document.getElementById("q") as never);
	const math = (tex: string) => `<span class="katex"><span class="katex-mathml"><math><mi>x</mi><annotation encoding="application/x-tex">${tex}</annotation></math></span><span class="katex-html">x</span></span>`;
	it("writes each formula once, as it was typed", () => {
		assert.equal(quote(`<p>At ${math("t=0")}, it falls.</p>`), "At $t=0$, it falls.");
		assert.equal(quote(`<p>So</p><span class="katex-display">${math("v=at")}</span>`), "So\n\n$$\nv=at\n$$");
	});
	it("takes whole words, and nothing beyond them", () => {
		const text = "from the ground up";
		assert.deepEqual(wordEdges(text, 2, text, 11), [0, 15]);
		assert.deepEqual(wordEdges(text, 5, text, 8), [5, 8]);
		assert.deepEqual(wordEdges(text, 4, text, 9), [4, 9]);
		assert.deepEqual(wordEdges("", 3, "", 1), [3, 1], "an element's offset is left alone");
	});
	it("keeps paragraphs apart and leaves buttons out", () => {
		assert.equal(quote("<p>One</p><p>Two<button>Copy</button></p>"), "One\nTwo");
	});
});

it("names an open question's options by content: the screen shuffles them", () => {
	const messages = [{ id: "m1", role: "assistant", content: [{ type: "toolCall", id: "c1", name: "quiz", arguments: {
		type: "check", question: "How high?", options: [{ label: "20 m", value: "a" }, { label: "25 m", value: "b" }], correctAnswer: "b", explanation: "SECRET",
	} }] }] as unknown as LhMessage[];
	const doc = sideChatLessonDocument(messages);
	assert.match(doc, /- 20 m\n- 25 m/);
	assert.match(doc, /different order on the learner's screen/);
	assert.doesNotMatch(doc, /SECRET|A\. 20 m/);
});
