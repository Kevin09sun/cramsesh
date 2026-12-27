/**
 * Scratch paper: the ink engine, this device's copy of a page, and the
 * learner's choice to send a page with an answer — what the tutor is told,
 * what the record keeps, and which picture the app serves back.
 */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";

import { AnsweredCard } from "../components/answered-card.tsx";
import { FrqQuestionForm } from "../components/ap/frq-question.tsx";
import { ThinkingCard } from "../components/practice-cards.tsx";
import { PracticeDock } from "../components/practice-dock.tsx";
import { QuestionDock } from "../components/question-dock.tsx";
import { deletePage, eraseAt, loadPage, maxScroll, paintStroke, pictureFrame, savePage, type InkContext, type Stroke } from "../components/scratch-ink.ts";
import { ScratchHostContext, ScratchPad, type ScratchPadState } from "../components/scratch-pad.tsx";
import { scratchPageName, scratchPageUrl } from "../lib/scratch-page.ts";
import { parseChatInput } from "../src/core/input-events.ts";
import { newAnswerResult, newThinkingMessage, SCRATCH_PAGE_FRAME, type LhMessage } from "../src/core/native-messages.ts";
import { compactAnswerForModel, type QuestionAnswerData } from "../src/core/question-core.ts";
import { messageMarkdown } from "../src/core/session-markdown.ts";
import { scratchPageResponse } from "../src/server/uploads.ts";

const ID = "0b1c2d3e-1111-4222-8333-444455556666";
const PAGE = `C:\\Users\\me\\uploads\\2026-12-26\\${scratchPageName(ID)}`;
const line = (...p: number[]): Stroke => ({ c: "ink", p });

function memoryStorage() {
	const map = new Map<string, string>();
	return {
		map,
		getItem: (k: string) => map.get(k) ?? null,
		setItem: (k: string, v: string) => void map.set(k, v),
		removeItem: (k: string) => void map.delete(k),
	};
}

describe("scratch ink", () => {
	it("erases a whole stroke when the finger crosses between its points", () => {
		const across = line(0, 0, 200, 0);
		const far = line(0, 100, 200, 100);
		const page = [across, far];
		assert.deepEqual(eraseAt(page, 100, 5), [far]);
		assert.equal(eraseAt(page, 100, 50), page); // nothing touched: same array
		assert.deepEqual(eraseAt([line(10, 10)], 12, 12), []);
	});

	it("scrolls to fresh paper below the ink, and not past it", () => {
		assert.equal(maxScroll([], 300), 0);
		assert.equal(maxScroll([line(0, 40)], 300), 0);
		assert.equal(maxScroll([line(0, 1000)], 300), 925);
	});

	it("leaves a dot for a tap and one joined line for a stroke", () => {
		const calls: string[] = [];
		const ctx = new Proxy({} as Record<string, unknown>, {
			get: (t, k: string) => t[k] ?? (() => void calls.push(k)),
			set: (t, k: string, v) => ((t[k] = v), true),
		}) as unknown as InkContext;
		paintStroke(ctx, line(5, 5), "#000");
		assert.deepEqual(calls, ["beginPath", "arc", "fill"]);
		calls.length = 0;
		paintStroke(ctx, line(0, 0, 10, 10, 20, 0, 30, 10), "#000");
		assert.equal(calls.filter((c) => c === "quadraticCurveTo").length, 2);
		assert.equal(calls.at(-1), "stroke");
	});

	it("pictures all of the ink, also what is scrolled away, within the size a phone can draw", () => {
		assert.equal(pictureFrame([]), null);
		assert.deepEqual(pictureFrame([line(100, 50, 300, 2050)]), { left: 76, top: 26, width: 248, height: 2048, scale: 2 });
		const long = pictureFrame([line(0, 0, 800, 40_000)])!;
		assert.ok(long.width * long.height * long.scale ** 2 <= 12_000_001);
	});
});

describe("this device's copy of a page", () => {
	it("comes back for its own problem only, with the send choice", () => {
		const storage = memoryStorage();
		savePage(storage, "chat", { key: "q1", strokes: [line(1, 2, 3, 4)], send: true });
		assert.deepEqual(loadPage(storage, "chat", "q1"), { key: "q1", strokes: [line(1, 2, 3, 4)], send: true });
		assert.equal(loadPage(storage, "chat", "q2"), null);
		assert.equal(loadPage(storage, "other", "q1"), null);
		deletePage(storage, "chat");
		assert.equal(storage.map.size, 0);
	});

	it("keeps nothing for a blank page and survives damaged or refused storage", () => {
		const storage = memoryStorage();
		savePage(storage, "chat", { key: "q1", strokes: [line(1, 2)], send: false });
		savePage(storage, "chat", { key: "q1", strokes: [], send: false });
		assert.equal(storage.map.size, 0);
		storage.map.set("lh:scratch:chat", "{oops");
		assert.equal(loadPage(storage, "chat", "q1"), null);
		storage.map.set("lh:scratch:chat", JSON.stringify({ key: "q1", strokes: [{ c: "ink", p: [1, "x"] }, line(1, 2)] }));
		assert.deepEqual(loadPage(storage, "chat", "q1")?.strokes, [line(1, 2)]);
		const full = { ...storage, setItem: () => { throw new Error("quota"); } };
		assert.doesNotThrow(() => savePage(full, "chat", { key: "q1", strokes: [line(1, 2)], send: false }));
	});
});

const typed: QuestionAnswerData = {
	kind: "explain", tool: "check_point", questionText: "How long?", dontKnow: false, answers: [], text: "3 s", answeredAt: "2026-12-26T00:00:00Z",
} as QuestionAnswerData;
const textOf = (m: LhMessage) => (m as { content: { text: string }[] }).content[0]!.text;

describe("sending a page with an answer", () => {
	for (const tool of ["quiz", "probe", "explain", "recall", "check_point", "ap_mcq", "ap_frq", "ap_frq_gen"]) {
		const kind = tool === "quiz" || tool === "probe" || tool === "ap_mcq" ? "quiz" : tool.startsWith("ap_frq") ? "frq" : "explain";
		it(`${tool}: the tutor gets the page's path and how to use it, and nothing without one`, () => {
			const answer = { ...typed, kind, tool } as QuestionAnswerData;
			const kept = textOf(newAnswerResult("c1", tool, answer));
			assert.ok(!kept.includes("scratchPage"));
			const sent = textOf(newAnswerResult("c1", tool, { ...answer, scratchPage: PAGE }));
			assert.equal(compactAnswerForModel({ ...answer, scratchPage: PAGE }).scratchPage, PAGE);
			assert.ok(sent.includes(JSON.stringify(PAGE)));
			assert.ok(sent.endsWith(SCRATCH_PAGE_FRAME));
		});
	}

	it("a skipped question never carries a page", () => {
		const text = textOf(newAnswerResult("c1", "explain", { ...typed, dismissed: true, scratchPage: PAGE }));
		assert.ok(!text.includes("scratchPage"));
	});

	it("a practice submission can be the page alone, but never empty", () => {
		const input = { type: "thinking", problemCallId: "p1", text: "", scratchPage: PAGE };
		assert.deepEqual(parseChatInput(input), input);
		assert.throws(() => parseChatInput({ type: "thinking", problemCallId: "p1", text: " " }));
		assert.throws(() => parseChatInput({ ...input, scratchPage: "" }));
		const marker = newThinkingMessage("p1", "", PAGE);
		assert.ok(marker.content.includes(PAGE) && marker.content.endsWith(SCRATCH_PAGE_FRAME));
		assert.equal(newThinkingMessage("p1", "try").content, "Your thinking:\ntry");
	});

	it("exports say a page was attached, never where it is", () => {
		const md = messageMarkdown(newAnswerResult("c1", "explain", { ...typed, scratchPage: PAGE }), "m1")!;
		assert.ok(md.includes("Scratch page attached") && !md.includes(ID));
	});
});

describe("the page on the answered problem", () => {
	it("shows on question, free-response and practice cards", () => {
		const url = `/api/uploads/scratch/2026-12-26/${scratchPageName(ID)}`;
		assert.equal(scratchPageUrl(PAGE), url);
		for (const answer of [
			typed,
			{ ...typed, kind: "frq", tool: "ap_frq", parts: [] },
			{ ...typed, kind: "frq", tool: "ap_frq_gen", parts: [] },
		] as QuestionAnswerData[]) {
			assert.ok(renderToStaticMarkup(<AnsweredCard answer={{ ...answer, scratchPage: PAGE }} />).includes(url));
			assert.ok(!renderToStaticMarkup(<AnsweredCard answer={answer} />).includes("scratch"));
		}
		const alone = renderToStaticMarkup(<ThinkingCard data={{ problemCallId: "p", text: "", scratchPage: PAGE }} />);
		assert.ok(alone.includes(url) && !alone.includes("thinking-card"));
	});

	it("serves only pages the pad made", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-scratch-"));
		const before = process.env.LH_UPLOADS_DIR;
		process.env.LH_UPLOADS_DIR = root;
		try {
			fs.mkdirSync(path.join(root, "2026-12-26"));
			fs.writeFileSync(path.join(root, "2026-12-26", scratchPageName(ID)), "png");
			fs.writeFileSync(path.join(root, "2026-12-26", "notes.png"), "private");
			const ok = await scratchPageResponse("2026-12-26", scratchPageName(ID));
			assert.equal(ok.status, 200);
			assert.equal(ok.headers.get("content-type"), "image/png");
			assert.equal((await scratchPageResponse("2026-12-26", "notes.png")).status, 404);
			assert.equal((await scratchPageResponse("..", scratchPageName(ID))).status, 404);
			assert.equal((await scratchPageResponse("2026-12-25", scratchPageName(ID))).status, 404);
		} finally {
			if (before === undefined) delete process.env.LH_UPLOADS_DIR;
			else process.env.LH_UPLOADS_DIR = before;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("an attached page standing in for the typed answer", () => {
	const submitDisabled = (html: string, label: string) => {
		const at = html.lastIndexOf(label);
		return /\sdisabled=""/.test(html.slice(html.lastIndexOf("<button", at), at));
	};
	const dock = (toolName: "explain" | "quiz", input: unknown, pageAttached: boolean) =>
		renderToStaticMarkup(
			<QuestionDock toolName={toolName} toolCallId="c" questionKey="c" input={input as never} expanded onExpand={() => {}} onSubmit={() => {}} pageAttached={pageAttached} />,
		);

	it("typed questions accept it; multiple choice still needs a pick", () => {
		const explain = { question: "Why?", correctAnswer: "Because." };
		assert.equal(submitDisabled(dock("explain", explain, false), "Submit answer"), true);
		assert.equal(submitDisabled(dock("explain", explain, true), "Submit answer"), false);
		const quiz = { question: "Which?", options: [{ label: "A", value: "a" }, { label: "B", value: "b" }], correctAnswer: "a", explanation: "A" };
		const html = dock("quiz", quiz, true);
		assert.ok(html.includes("Submit answer"));
		assert.equal(submitDisabled(html, "Submit answer"), true);
	});

	it("free-response and practice accept it", () => {
		const question = { id: "q", title: "FRQ", file: "f.pdf", pages: [1], present: true, parts: [{ label: "a" }] };
		const frq = (attached: boolean) => renderToStaticMarkup(
			<FrqQuestionForm toolCallId="c" apCourseId="ap" question={question} writtenAhead onSubmit={() => {}} pageAttached={attached} />,
		);
		assert.equal(submitDisabled(frq(false), "Submit answer"), true);
		assert.equal(submitDisabled(frq(true), "Submit answer"), false);
		const practice = (attached: boolean) => renderToStaticMarkup(
			<PracticeDock problemCallId="p" input={{ statement: "Solve" }} expanded onExpand={() => {}} onSubmit={() => {}} pageAttached={attached} />,
		);
		assert.equal(submitDisabled(practice(false), "Submit thinking"), true);
		assert.equal(submitDisabled(practice(true), "Submit thinking"), false);
	});
});

describe("the pad", () => {
	const pad = (over: Partial<ScratchPadState>): ScratchPadState => ({
		strokes: [], canUndo: false, send: false, attached: false, paperHidden: false,
		setStrokes() {}, undo() {}, setSend() {}, setPaperHidden() {}, upload: async () => "", ...over,
	});

	it("cannot send a blank page, and hidden paper leaves one way back", () => {
		const blank = renderToStaticMarkup(<ScratchPad pad={pad({ send: true })} problem="P" />);
		assert.match(blank, /role="switch" aria-checked="false" disabled=""/);
		const inked = renderToStaticMarkup(<ScratchPad pad={pad({ send: true, strokes: [line(1, 1)] })} problem="P" />);
		assert.match(inked, /role="switch" aria-checked="true"/);
		const hidden = renderToStaticMarkup(<ScratchPad pad={pad({ paperHidden: true })} problem="P" />);
		assert.ok(hidden.includes("Show scratch paper") && !hidden.includes("<canvas") && !hidden.includes("Hide problem"));
	});

	it("is locked while its page is being saved, on the sheet and in the full-screen AP paper", async () => {
		assert.match(renderToStaticMarkup(<ScratchPad pad={pad({})} problem="P" saving />), /data-testid="scratch-pad" inert=""/);
		const dom = parseHTML("<html><body></body></html>");
		Object.assign(globalThis, {
			window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
		});
		const question = { id: "q", title: "FRQ", file: "f.pdf", pages: [1], present: true, parts: [] };
		const stage = async (saving: boolean) => {
			const root = createRoot(dom.document.body.appendChild(dom.document.createElement("div")));
			await act(async () => root.render(
				<ScratchHostContext.Provider value={{ setSlot: () => {}, saving }}>
					<FrqQuestionForm toolCallId="c" apCourseId="ap" question={question} onSubmit={() => {}} />
				</ScratchHostContext.Provider>,
			));
			const locked = dom.document.querySelector('[data-testid="frq-stage"] [inert] [type="submit"]') !== null;
			assert.ok(dom.document.querySelector('[data-testid="frq-stage"] [type="submit"]'));
			await act(async () => root.unmount());
			return locked;
		};
		assert.equal(await stage(true), true);
		assert.equal(await stage(false), false);
	});
});
