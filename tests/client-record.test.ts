/**
 * The record the chat screen loads leaves tool output it doesn't render on
 * the server (src/core/client-record.ts). Pinned: nothing a card renders
 * goes missing, and opening on the newest parts never skips one.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clientMessages, deferredOutputId, INLINE_OUTPUT_CHARS, projectView, type LhMessage } from "../src/core/index.ts";
import { recentStart } from "../components/chat.tsx";

const result = (toolName: string, details: unknown, isError = false): LhMessage =>
	({ id: `r_${toolName}`, role: "toolResult", toolCallId: `c_${toolName}`, toolName, isError, content: [{ type: "text", text: "model text" }], details, timestamp: 1 }) as unknown as LhMessage;
const call = (name: string): LhMessage =>
	({ id: `a_${name}`, role: "assistant", content: [{ type: "toolCall", id: `c_${name}`, name, arguments: {} }], timestamp: 1 }) as unknown as LhMessage;
const LONG = "x".repeat(INLINE_OUTPUT_CHARS + 1);

describe("clientMessages", () => {
	it("leaves a long trace output behind, under the result's own id", () => {
		const [message] = clientMessages([result("read", LONG)]) as [Extract<LhMessage, { role: "toolResult" }>];
		assert.equal(deferredOutputId(message.details), "r_read");
		assert.deepEqual(message.content, []);
	});

	it("keeps short trace outputs and every output another card renders", () => {
		for (const [tool, details] of [["read", "short"], ["propose_plan", { ok: true, text: LONG }], ["check_point", { questionText: LONG }]] as const) {
			const [message] = clientMessages([result(tool, details)]) as [Extract<LhMessage, { role: "toolResult" }>];
			assert.deepEqual(message.details, details, tool);
		}
	});

	it("keeps failed results and every other message untouched", () => {
		const messages = [call("read"), result("read", LONG, true), { id: "u", role: "user", content: LONG, timestamp: 1 } as LhMessage];
		assert.deepEqual(clientMessages(messages), messages);
	});

	it("projects to the same view, long trace outputs aside", () => {
		const messages = ["read", "propose_plan", "check_point"].flatMap((tool) => [call(tool), result(tool, { ok: true, text: LONG })]);
		const strip = (list: readonly LhMessage[]) => projectView(list).map((m) => m.parts.map((p) => (p.type === "tool-read" ? { ...p, output: null } : p)));
		assert.deepEqual(strip(clientMessages(messages)), strip(messages));
	});
});

describe("recentStart", () => {
	const parts = (n: number) => ({ parts: Array.from({ length: n }, () => ({ type: "text" })) });
	it("cuts inside one long message, or between messages, or not at all", () => {
		assert.deepEqual(recentStart([parts(2), parts(100)], 30), { message: 1, part: 70 });
		assert.deepEqual(recentStart([parts(40), parts(10)], 30), { message: 0, part: 20 });
		assert.deepEqual(recentStart([parts(5), parts(30)], 30), { message: 1, part: 0 });
		assert.deepEqual(recentStart([parts(3), parts(4)], 30), { message: 0, part: 0 });
		assert.deepEqual(recentStart([], 30), { message: 0, part: 0 });
	});
});
