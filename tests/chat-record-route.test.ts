/**
 * What GET /api/chats/[id] sends: the transcript without tool output nobody
 * opened, that output on its own when a card opens, and no transcript at all
 * for the widgets that need one field.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-chat-record-route-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { chatStore } = await import("../src/store/chats.ts");
const record = await import("../app/api/chats/[id]/route.ts");
const output = await import("../app/api/chats/[id]/output/[messageId]/route.ts");

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

const FILE_TEXT = "line of a long file\n".repeat(200);
const chat = chatStore.createChat("Route fixture");
chatStore.saveMessages(chat.id, [
	{ id: "a1", role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "notes.txt" } }], timestamp: 1 },
	{ id: "r1", role: "toolResult", toolCallId: "c1", toolName: "read", isError: false, content: [{ type: "text", text: FILE_TEXT }], details: FILE_TEXT, timestamp: 2 },
] as never);

const read = async (query = "") => {
	const res = await record.GET(new Request(`http://localhost/api/chats/${chat.id}${query}`), { params: Promise.resolve({ id: chat.id }) });
	return { status: res.status, text: await res.text() };
};
const readOutput = (messageId: string, id = chat.id) =>
	output.GET(new Request("http://localhost/"), { params: Promise.resolve({ id, messageId }) });

describe("GET /api/chats/[id]", () => {
	it("sends the transcript without the long file text", async () => {
		const { status, text } = await read();
		assert.equal(status, 200);
		assert.ok(!text.includes("line of a long file"));
		assert.deepEqual(JSON.parse(text).messages.map((m: { id: string }) => m.id), ["a1", "r1"]);
	});

	it("?messages=none leaves the transcript out and keeps the rest", async () => {
		const body = JSON.parse((await read("?messages=none")).text);
		assert.equal("messages" in body, false);
		assert.equal(body.turnInFlight, false);
		assert.ok("coverage" in body && "tokens" in body && "pricing" in body);
	});

	it("serves the full output on its own; the stored record is unchanged", async () => {
		assert.deepEqual(await (await readOutput("r1")).json(), { output: FILE_TEXT });
		assert.equal((await readOutput("a1")).status, 404);
		assert.equal((await readOutput("r1", "chat_missing")).status, 404);
		assert.equal(chatStore.chatUsage("../settings"), null, "a malformed id is absent, not an error");
		assert.ok(JSON.stringify(chatStore.getChat(chat.id)).includes("line of a long file"));
	});
});
