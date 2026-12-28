/**
 * Runs sync inside the app server: when to pass, which records are being
 * written right now, and telling open windows what arrived. Signed in = on.
 * The rules themselves live in src/sync/.
 */
import { PATHS, googleSyncFile } from "../../config.ts";
import { extractionStatuses } from "../agent/subagents/extraction.ts";
import { isJobLive } from "../agent/subagents/aborts.ts";
import type { SyncAction, SyncStatus } from "../core/contracts/sync.ts";
import { emit, subscribe, type ServerEventType } from "../core/events.ts";
import { createSyncEngine } from "../sync/engine.ts";
import { createGoogleAuth, type GoogleAuth } from "../sync/google-auth.ts";
import { googleClient } from "../sync/google-client.ts";
import { createGoogleDrive } from "../sync/google-drive.ts";
import { mergeRecord, tooNew } from "../sync/merge.ts";
import { SyncError, type RemoteStore } from "../sync/types.ts";
import { compactionInFlight } from "./compaction.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { sideAnswerRunning } from "./side-chat.ts";

const POLL_MS = 60_000;
/** After a change, wait for the rest of it. */
const SETTLE_MS = 5_000;
const CHANGES: ReadonlySet<ServerEventType> = new Set(["turn-settled", "chats-changed", "record-changed", "side-chats-changed", "jobs-changed", "tests-changed", "ap-changed", "sources-changed"]);

const idOf = (record: string): string => record.slice(record.indexOf("/") + 1).replace(/\.json$/, "");

/** Something in this process holds the record in memory and will write it. */
export function recordBusy(record: string): boolean {
	if (record.startsWith("chats/")) return isTurnRunning(idOf(record)) || compactionInFlight(idOf(record)) || sideAnswerRunning(idOf(record));
	if (record.startsWith("jobs/")) return isJobLive(idOf(record));
	if (record.startsWith("graph/")) return extractionStatuses().length > 0;
	return false;
}

function parsed(content: Uint8Array): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(Buffer.from(content).toString("utf8"));
		return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
	} catch {
		return null;
	}
}

const statusOf = (value: unknown): unknown => (value as { status?: unknown } | undefined)?.status;

/** Work under way belongs to this computer: another one would take it for
 *  interrupted and start it again. A torn or damaged file is not shared either. */
export function recordUnfinished(record: string, content: Uint8Array): boolean {
	if (!record.endsWith(".json")) return false;
	const value = parsed(content);
	if (!value) return true;
	if (record.startsWith("jobs/")) return value.status === "running" || statusOf(value.delivery) === "pending";
	if (record.startsWith("tests/")) return statusOf(value.sweep) === "running" || statusOf(value.cheatSheetBuild) === "running";
	return false;
}

/** The study clock writes an open session every few seconds, and the map's
 *  layout moves whenever it is looked at: neither deserves its own upload. */
export function minorChange(record: string, content: Uint8Array, agreed: Uint8Array): boolean {
	if (record === "graph/positions.json") return true;
	if (!record.startsWith("chats/")) return false;
	const [after, before] = [parsed(content), parsed(agreed)];
	if (!after || !before) return false;
	delete after.studyTime;
	delete before.studyTime;
	return JSON.stringify(after) === JSON.stringify(before);
}

/** Open windows fetch again what a pass changed. */
export function announce(applied: string[]): void {
	if (applied.length === 0) return;
	const of = (folder: string) => applied.filter((record) => record.startsWith(`${folder}/`));
	if (of("tests").length > 0) emit("tests-changed", {});
	if (of("ap").length + of("ap-index").length > 0) emit("ap-changed", {});
	if (of("graph").length > 0) emit("sources-changed", {});
	if (of("jobs").length > 0) emit("jobs-changed", {});
	for (const record of of("chats")) emit("record-changed", { chatId: idOf(record) });
	if (of("chats").length > 0) emit("chats-changed", {});
	emit("synced", {});
}

export interface SyncServiceOptions {
	dataDir: string;
	auth: GoogleAuth;
	remote: RemoteStore;
}

export function createSyncService({ dataDir, auth, remote }: SyncServiceOptions) {
	const engine = createSyncEngine({ dataDir, remote, merge: mergeRecord, tooNew, busy: recordBusy, unfinished: recordUnfinished, minor: minorChange });
	let running: Promise<void> | null = null;
	let again = false;
	let announcing = false;
	let timer: NodeJS.Timeout | null = null;
	let poll: NodeJS.Timeout | null = null;
	let stopListening: (() => void) | null = null;
	let email: string | null = null;
	let lastSyncedAt: string | null = null;
	/** Google ended the access: the learner has to sign in again. */
	let withdrawn = false;
	let problem: Extract<SyncStatus, { state: "on" }>["problem"];

	async function pass(): Promise<void> {
		try {
			email ??= (await remote.account()).email;
			const result = await engine.pass();
			lastSyncedAt = new Date().toISOString();
			problem = result.updateApp ? "update-app" : undefined;
			announcing = true;
			try { announce(result.applied); } finally { announcing = false; }
		} catch (error) {
			const code = error instanceof SyncError ? error.code : "failed";
			if (!(error instanceof SyncError)) console.warn(`[sync] ${(error as Error).name}: ${(error as NodeJS.ErrnoException).code ?? "pass failed"}`);
			if (code === "signed-out") withdrawn = true;
			else problem = code === "gone" ? "failed" : code;
		}
	}

	function run(): Promise<void> {
		if (timer) { clearTimeout(timer); timer = null; }
		if (running) { again = true; return running; }
		if (!auth.signedIn()) { stop(); return Promise.resolve(); }
		running = pass().finally(() => {
			running = null;
			if (again) { again = false; soon(); }
		});
		return running;
	}

	function soon(): void {
		if (timer || !poll) return;
		timer = setTimeout(() => { timer = null; void run(); }, SETTLE_MS);
		timer.unref();
	}

	function start(): void {
		if (poll || !auth.signedIn()) return;
		poll = setInterval(() => void run(), POLL_MS);
		poll.unref();
		stopListening = subscribe((event) => { if (!announcing && CHANGES.has(event.type)) soon(); });
		void run();
	}

	function stop(): void {
		if (poll) clearInterval(poll);
		if (timer) clearTimeout(timer);
		stopListening?.();
		poll = timer = stopListening = null;
		again = false;
		email = lastSyncedAt = null;
		problem = undefined;
	}

	return {
		start,
		status(): SyncStatus {
			const url = auth.pending();
			if (url) return { state: "signing-in", url };
			if (!auth.signedIn()) {
				const error = auth.lastError() ?? (withdrawn ? "expired" : null);
				return { state: "signed-out", ...(error ? { error } : {}) };
			}
			withdrawn = false;
			start(); // just signed in
			return { state: "on", email, syncing: running !== null, lastSyncedAt, ...(problem ? { problem } : {}) };
		},
		async act(action: SyncAction): Promise<void> {
			if (action === "sign-in") await auth.signIn();
			else if (action === "cancel") auth.cancel();
			else if (action === "sync") await run();
			else {
				stop();
				await auth.signOut();
				await running;
				stop();
				withdrawn = false;
			}
		},
	};
}
export type SyncService = ReturnType<typeof createSyncService>;

const SERVICE = Symbol.for("cramsesh.sync");
/** One per process, whichever route or start-up hook asks first. */
function service(): SyncService | null {
	const global = globalThis as typeof globalThis & { [SERVICE]?: SyncService | null };
	if (global[SERVICE] === undefined) {
		const client = googleClient();
		if (client) {
			const auth = createGoogleAuth({ client, tokenFile: googleSyncFile(), onChange: () => global[SERVICE]?.start() });
			global[SERVICE] = createSyncService({ dataDir: PATHS.data, auth, remote: createGoogleDrive({ accessToken: (options) => auth.accessToken(options) }) });
		} else global[SERVICE] = null;
	}
	return global[SERVICE] ?? null;
}

export function syncStatus(): SyncStatus {
	return service()?.status() ?? { state: "unavailable" };
}

export async function syncAct(action: SyncAction): Promise<SyncStatus> {
	await service()?.act(action);
	return syncStatus();
}

export function startSync(): void {
	service()?.start();
}
