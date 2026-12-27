/** Small chat writes must read the record after the request body arrived: sync
 *  may have replaced the file while the body was on its way. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, it } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-stale-read-"));
process.env.LH_DATA_DIR = root;
after(() => fs.rmSync(root, { recursive: true, force: true }));
const { stores } = await import("../src/server/index.ts");
const artifactUi = await import("../app/api/chats/[id]/artifact-ui/route.ts");
const dismiss = await import("../app/api/chats/[id]/dismiss/route.ts");

const user = (id: string) => ({ id, role: "user", content: id, timestamp: 1 });
const steer = { id: "demo", role: "custom", customType: "subagent", content: "x", display: true, timestamp: 1, details: { kind: "demo" } };
const question = { id: "ask", role: "assistant", stopReason: "toolUse", timestamp: 1, content: [{ type: "toolCall", id: "call_1", name: "explain", arguments: { question: "Why?", correctAnswer: "Because.", nodeId: "n_1" } }] };

for (const [name, route, before, input] of [
	["artifact-ui", artifactUi, steer, { messageId: "demo", inverted: true }],
	["dismiss", dismiss, question, { type: "dismiss", toolCallId: "call_1", answer: { kind: "explain", dismissed: true } }],
] as const) it(`${name} keeps messages that arrive while its body is read`, async () => {
	const chat = stores.chatStore.createChat("Session");
	stores.chatStore.saveMessages(chat.id, [before] as never);
	const request = { json: async () => {
		stores.chatStore.saveMessages(chat.id, [user("from-other-computer"), before] as never);
		return { input };
	} } as unknown as Request;
	const response = await route.POST(request, { params: Promise.resolve({ id: chat.id }) });
	assert.equal(response.status, 200, await response.text());
	assert.ok(stores.chatStore.getChat(chat.id)!.messages.some((message) => message.id === "from-other-computer"));
});
