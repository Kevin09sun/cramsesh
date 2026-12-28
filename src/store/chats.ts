/**
 * ChatStore — the fs JSON adapter (one file per chat in data/chats/).
 *
 * Implements core/ports.ts ChatStore; the record shapes live in
 * core/contracts.ts (ChatRecord/ChatSummary). Idioms: sync fs, tiny
 * records, id-guarded filenames, JSON with tab indentation. Wired in the
 * composition root (src/server/stores.ts); nothing else constructs it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { PATHS } from "../../config.ts";
import { emit } from "../core/events.ts";
import type { ChatStore, ChatUsageLog } from "../core/ports.ts";
import type { ChatRecord, ChatSettings, ChatSummary, ExtractionRunUsage, ImageSnapshot, PlanTree, SideChatThread, StudyTimeDay, TurnUsage } from "../core/contracts.ts";
import { CURRENT_CHAT_VERSION } from "../core/contracts.ts";
import { mergeStudyTime, studyTimeTotal } from "../core/study-time.ts";
import type { ApLearnScope, ApSitting } from "../core/ap.ts";
import type { LhMessage } from "../core/native-messages.ts";
import { activeProblemOf, danglingQuestionOf } from "../core/native-messages.ts";
import { phaseAt3Lh } from "../core/phases.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";
import { createFileCache } from "./file-cache.ts";

const CHAT_ID = /^[A-Za-z0-9_-]+$/;

function chatFile(id: string): string {
	if (!CHAT_ID.test(id)) throw new Error(`Invalid chat id: ${id}`);
	return path.join(PATHS.chats, `${id}.json`);
}

/** THE SILENCE LAW (push S6, 2026-10-02): chats-changed announces ONLY
 *  list-SHAPE mutations — createChat, renameChat, deleteChat (below,
 *  each emits post-write). The content writers (saveMessages,
 *  appendTurnUsage, appendExtractionUsage, saveSettings, saveTree,
 *  addStudyTime) are
 *  DELIBERATELY SILENT: saveMessages fires per turn-persist and would
 *  spam the bus, and every list-visible change it causes (title, order,
 *  phase, busy, pendingQuestion) is already announced by turn-started /
 *  turn-settled, which the sidebar refetches on. Silence here is law,
 *  not oversight. */
function createChat(
	title: string,
	kind?: "practice" | "testprep" | "ap",
	testId?: string,
	ap?: { courseId: string; sitting?: ApSitting; learn?: ApLearnScope },
): ChatRecord {
	const now = new Date().toISOString();
	const record: ChatRecord = {
		id: `chat_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`,
		title: title.trim() || "Untitled session",
		createdAt: now,
		updatedAt: now,
		messages: [],
		// Practice and test-prep sessions carry the marker; teach stays ABSENT
		// (absence reads as teach — pre-practice records never migrate).
		...(kind === undefined ? {} : { kind }),
		// Test prep links its test record; the other kinds carry no testId.
		...(kind === "testprep" && testId !== undefined ? { testId } : {}),
		// AP links its course record; a practice sitting also carries the
		// sitting it asks about (the course's setup session carries none).
		...(kind === "ap" && ap !== undefined
			? {
					apCourseId: ap.courseId,
					...(ap.sitting === undefined ? {} : { apSitting: ap.sitting }),
				}
			: {}),
		// Linked Learn sessions (owner, session folders): an ordinary teach
		// session (kind stays absent) that names its course and the topic or
		// unit it was opened on, so course folders can file it later.
		...(kind === undefined && ap?.learn !== undefined
			? { apCourseId: ap.courseId, apLearn: ap.learn }
			: {}),
	};
	fs.mkdirSync(PATHS.chats, { recursive: true });
	writeChat(record);
	emit("chats-changed", {});
	return { ...record, version: CURRENT_CHAT_VERSION }; // the in-memory twin of what landed on disk
}

/** THE WRITE CHOKE POINT (schema-versioning wave, owner 2026-10-10): every
 *  record persist goes through here and carries the CURRENT version stamp —
 *  lazy migration means existing files only get stamped on their next write.
 *  A future-version guard lives on the read side (getChat). */
function writeChat(record: ChatRecord): void {
	writeFileAtomicSync(chatFile(record.id), JSON.stringify({ ...record, version: CURRENT_CHAT_VERSION }, null, "\t"), { allowInPlaceFallback: true });
	digests.forget(chatFile(record.id));
}

function getChat(id: string): ChatRecord | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(chatFile(id), "utf-8"));
	} catch {
		return null;
	}
	// Honest refusal (owner ruling 2026-10-10): a record stamped NEWER than
	// this build (the downgrade scenario) reads as absent, never misparsed —
	// the next read-modify-write must not rewrite what it doesn't understand.
	const v = (parsed as { version?: unknown }).version;
	if (typeof v === "number" && v > CURRENT_CHAT_VERSION) {
		console.error(`[chat ${id}] record stamped with schema version ${v} > ${CURRENT_CHAT_VERSION} — this app build is older; refusing to read it`);
		return null;
	}
	return parsed as ChatRecord;
}

/** What the lists need from one record, projected once per version of the file. */
interface ChatDigest {
	/** Null when the messages fail the projection: the row is left out of the
	 *  list (per-record isolation, Wave B), its usage logs still count. */
	summary: ChatSummary | null;
	usage: ChatUsageLog;
	studyTime: StudyTimeDay[];
}

const digests = createFileCache<ChatDigest>((file) => {
	const record = getChat(path.basename(file, ".json"));
	return record && digestOf(record);
});

function digestOf(record: ChatRecord): ChatDigest {
	const { messages, tree: _tree, turns, extractions, studyTime, imageSnapshots: _imageSnapshots, sideChats: _sideChats, ...summary } = record;
	const digest = {
		usage: { title: record.title, turns: turns ?? [], extractions: extractions ?? [] },
		studyTime: studyTime ?? [],
	};
	// Per-record isolation (Wave B): a record whose messages fail the
	// projection (e.g. pre-Wave-B UIMessage-format scratch — the
	// zero-back-compat wipe makes these "corrupt") must not blank the
	// whole sidebar — same isolation getChat's per-file catch gives.
	try {
		return {
			...digest,
			summary: {
				// turns and extractions stay out of the list payload (list =
				// summaries; usage aggregates ride the full record, the picker
				// never needs them).
				...summary,
				// Study time (issue #16): the per-day log stays out of the list
				// too — rows and the study boxes only need the total.
				...(studyTimeTotal(studyTime) > 0 ? { timeMs: studyTimeTotal(studyTime) } : {}),
				// Normalized kind: absent record field reads as teach.
				kind: summary.kind ?? "teach",
				messageCount: messages.length,
				// Record-derived status for the session picker: phase from the
				// transcript's explicit events (probe_done concluded / verdict
				// accepted — docs/archive/probe-teach-split.md §4), pending question
				// from the native dangling-call scan. Wave D: both folds read
				// the NATIVE record (core/phases.ts phaseAt3Lh +
				// native-messages.ts danglingQuestionOf). Liveness (busy) is
				// NOT record-derived — the API route merges it (ChatListItem).
				phase: phaseAt3Lh(messages),
				pendingQuestion: danglingQuestionOf(messages) !== null,
				// Practice: a posed problem with no conclude (the sidebar's
				// "Problem waiting"); false on teaching sessions, which
				// have no problem tool.
				pendingProblem: activeProblemOf(messages) !== null,
			},
		};
	} catch (err) {
		console.error(`[chat ${summary.id}] summary projection failed:`, err);
		return { ...digest, summary: null };
	}
}

function listChats(): ChatSummary[] {
	try {
		fs.mkdirSync(PATHS.chats, { recursive: true });
		return digests
			.readAll(PATHS.chats)
			.flatMap(({ summary }) => (summary ? [{ ...summary }] : []))
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	} catch {
		return [];
	}
}

/** A session's title and usage logs without its messages. Shared and
 *  remembered between calls: read-only. */
function chatUsage(id: string): ChatUsageLog | null {
	return CHAT_ID.test(id) ? digests.read(chatFile(id))?.usage ?? null : null;
}

/** Persist the full native message list (the record IS the agent state —
 *  Wave B: replay is state.messages = record.messages). SILENT by the
 *  events law — see the SILENCE LAW comment at createChat. */
function saveMessages(id: string, messages: LhMessage[]): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.messages = messages;
	record.updatedAt = new Date().toISOString();
	writeChat(record);
}

/** A synchronous read/merge/write keeps concurrent worker and turn writes from losing snapshots. */
function saveImageSnapshot(id: string, snapshotId: string, image: ImageSnapshot): void {
	if (!/^[a-f0-9]{64}$/.test(snapshotId) || createHash("sha256").update(Buffer.from(image.data, "base64")).digest("hex") !== snapshotId) {
		throw new Error("Invalid image snapshot identity");
	}
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	if (record.imageSnapshots?.[snapshotId]) return;
	record.imageSnapshots = { ...record.imageSnapshots, [snapshotId]: {
		mimeType: image.mimeType, data: image.data, width: image.width, height: image.height,
	} };
	writeChat(record);
}

/** Append one usage entry to the record's turn log — idempotent per
 * turn id: each REQUEST carries its own id, so a replay of the same turn's
 * persist appends once, while continuation turns (which share a response
 *  message id) each keep their usage. */
function appendTurnUsage(id: string, entry: TurnUsage): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.turns = record.turns?.some((t) => t.id === entry.id)
		? record.turns
		: [...(record.turns ?? []), entry];
	writeChat(record);
}

/** Append one extraction-run usage entry to the record's extractions
 * log — idempotent per startedAt: a retry that reaches the append twice
 * (abort replays) does not double-count spend. */
function appendExtractionUsage(id: string, entry: ExtractionRunUsage): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.extractions = record.extractions?.some((r) => r.startedAt === entry.startedAt)
		? record.extractions
		: [...(record.extractions ?? []), entry];
	writeChat(record);
}

/** Persist the per-chat model/thinking settings — replace-whole (the
 * picker sends the complete object; absent = config defaults). */
function saveSettings(id: string, settings: ChatSettings): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	// Like saveTree: a settings tweak is not conversation activity, so it
	// deliberately does NOT bump updatedAt (sidebar order must not churn).
	record.settings = settings;
	writeChat(record);
}

/** Rename a session (the header's click-to-edit title, 2026-09-17). Like
 * saveSettings, a rename is NOT conversation activity: updatedAt stays put
 * so sidebar order never churns. Same fallback as createChat — the empty
 * string becomes "Untitled session" (the API gate rejects it first; this
 * is the honest floor for any other caller). */
function renameChat(id: string, title: string): ChatRecord {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.title = title.trim() || "Untitled session";
	writeChat(record);
	emit("chats-changed", {});
	return record;
}

/** Delete the session record file entirely (session-deletion wave 6,
 *  owner 2026-09-22). False when the id is unknown — the route turns that
 *  into a 404. The record's graph traces and jobs are the route's
 *  choreography (core/graph-deletion.ts), not the store's. */
function deleteChat(id: string): boolean {
	try {
		fs.unlinkSync(chatFile(id));
		digests.forget(chatFile(id));
		removeLeftoverTemps(chatFile(id));
		emit("chats-changed", {}); // only a real removal — the present-entry law
		return true;
	} catch {
		return false; // never existed, already deleted, or unreadable — same answer
	}
}

/** Side-question threads: one synchronous read-modify-write, so a concurrent
 *  turn's saveMessages (which re-reads the record) never loses a thread and a
 *  thread write never loses messages. Null when the chat is gone (a side
 *  answer finishing after deletion never recreates the record). Silent and
 *  not conversation activity, like saveSettings. */
function updateSideChats(id: string, update: (threads: SideChatThread[]) => SideChatThread[]): SideChatThread[] | null {
	const record = getChat(id);
	if (!record) return null;
	const next = update(structuredClone(record.sideChats ?? []));
	if (next.length > 0) record.sideChats = next;
	else delete record.sideChats;
	writeChat(record);
	return next;
}

/** Persist the session plan tree (plan tools call this in execute). */
function saveTree(id: string, tree: PlanTree): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.tree = tree;
	// Deliberately does NOT bump updatedAt: tree mutations piggyback on the
	// turn's saveMessages, and sidebar ordering shouldn't churn on tree edits.
	writeChat(record);
}

/** Merge one study-time chunk into the record's per-day log (issue #16).
 *  Deliberately does NOT bump updatedAt: the clock heartbeats every 15
 *  seconds, and a timer is not conversation activity — sidebar order must
 *  never churn on it. Silently merged per day, so a session's record holds
 *  at most one entry per day however many chunks arrive. Returns the
 *  session's new total in milliseconds. */
function addStudyTime(id: string, day: string, ms: number): number {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.studyTime = mergeStudyTime(record.studyTime, day, ms);
	writeChat(record);
	return studyTimeTotal(record.studyTime);
}

/** Every session's study time folded per local calendar day — the Study
 *  time tracker's read. One directory pass, same per-file isolation as
 *  listChats: a corrupt record contributes nothing instead of blanking the
 *  tracker. */
function studyTimeByDay(): StudyTimeDay[] {
	try {
		fs.mkdirSync(PATHS.chats, { recursive: true });
		const totals = new Map<string, number>();
		for (const { studyTime } of digests.readAll(PATHS.chats)) {
			for (const entry of studyTime) totals.set(entry.day, (totals.get(entry.day) ?? 0) + entry.ms);
		}
		return [...totals]
			.map(([day, ms]) => ({ day, ms }))
			.sort((a, b) => a.day.localeCompare(b.day));
	} catch {
		return [];
	}
}

export const chatStore: ChatStore = {
	createChat,
	getChat,
	listChats,
	chatUsage,
	saveMessages,
	saveImageSnapshot,
	updateSideChats,
	saveTree,
	saveSettings,
	renameChat,
	deleteChat,
	appendTurnUsage,
	appendExtractionUsage,
	addStudyTime,
	studyTimeByDay,
};
