/**
 * Browser agent stage 4 — deleting a chat removes the browsing agent's
 * saved-files folder for that chat (and only that chat's folder). Runs under
 * isolated LH_DATA_DIR and LH_CHAT_FILES_DIR, set before any config-loading
 * import.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

// ── the seams, BEFORE any config-loading import ─────────────────────────────
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-chat-files-data-"));
const TMP_FILES = fs.mkdtempSync(path.join(os.tmpdir(), "lh-chat-files-root-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_CHAT_FILES_DIR = TMP_FILES;

const { chatStore } = await import("../src/store/chats.ts");
const { deleteChatSession } = await import("../src/server/chats.ts");
const { chatFilesLocation } = await import("../config.ts");

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
	fs.rmSync(TMP_FILES, { recursive: true, force: true });
	delete process.env.LH_DATA_DIR;
	delete process.env.LH_CHAT_FILES_DIR;
});

test("deleting a chat removes its saved-files folder and leaves another chat's alone", async () => {
	const keep = chatStore.createChat("Keep").id;
	const gone = chatStore.createChat("Gone").id;
	const keepDir = chatFilesLocation(keep);
	const goneDir = chatFilesLocation(gone);
	assert.ok(goneDir.startsWith(TMP_FILES), "the folder lives under the scratch root");

	fs.mkdirSync(keepDir, { recursive: true });
	fs.mkdirSync(goneDir, { recursive: true });
	fs.writeFileSync(path.join(keepDir, "keep.pdf"), "%PDF-1.4");
	fs.writeFileSync(path.join(goneDir, "gone.pdf"), "%PDF-1.4");
	fs.writeFileSync(path.join(goneDir, "problems-gone.md"), "# Problems\n");

	const outcome = await deleteChatSession(gone, "preserve-graph");
	assert.equal(outcome.ok, true);
	assert.equal(chatStore.getChat(gone), null, "the chat record is gone");
	assert.equal(fs.existsSync(goneDir), false, "the chat's saved files are gone");
	assert.equal(fs.existsSync(path.join(keepDir, "keep.pdf")), true, "the other chat's files stay");
});

test("deleting a chat with no saved files still succeeds", async () => {
	const chat = chatStore.createChat("No files").id;
	const outcome = await deleteChatSession(chat, "preserve-graph");
	assert.equal(outcome.ok, true);
	assert.equal(fs.existsSync(chatFilesLocation(chat)), false);
});