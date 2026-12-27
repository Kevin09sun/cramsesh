/**
 * One sync pass over the data folder (the model is described in types.ts).
 *
 * Per record, a pass first stores this computer's own change as a new
 * version, then looks at the heads: one head is taken over, several are
 * merged. Every network wait is followed by a re-check that the file on disk
 * is still the one the decision was made on; if not, the record waits for the
 * next pass. The check and the write run without an await between them, so no
 * store in this process can write in the gap.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { MAX_ANCESTORS, SyncError, versionKey, type MergeRecord, type RecordPath, type RemoteStore, type RemoteVersion, type SyncRecord, type SyncState } from "./types.ts";

/** What travels, in the order it is applied: a chat never arrives before its
 *  test or course. Settings, prompts, AP papers, class-site maps and view
 *  settings belong to one computer. Also the gate for paths read from Drive. */
const KINDS: RegExp[] = [
	/^tests\/[\w-]+\.json$/,
	/^tests\/[\w-]+\/sweep\/[\w-]+\.md$/,
	/^ap-index\/[\w-]+\.json$/,
	/^ap\/[\w-]+\.json$/,
	/^graph\/format\.json$/, // decides whether this app understands the rest of graph/
	/^graph\/(?:sources|source-organization|positions)\.json$/,
	/^graph\/(?:nodes|chains|sessions|coverage)\.jsonl$/,
	/^speed-tests\/runs\/[\w-]+\.json$/,
	/^chats\/[\w-]+\.json$/,
	/^jobs\/[\w-]+\.json$/,
];
/** Records whose earlier contents help a merge. */
const KEEPS_ORIGIN = /^(?:tests\/[\w-]+\.json|ap\/|ap-index\/|graph\/|chats\/)/;
const KEPT_VERSIONS = 3;
const MANY_RECORDS = 10;
const PARALLEL = 6;
/** Drive's listing can lag behind an upload or a removal for a moment. */
const LISTING_LAG_MS = 5 * 60_000;
/** How long a minor change (study time ticking) may wait for company. */
const MINOR_CHANGE_MS = 10 * 60_000;

export function syncsPath(record: RecordPath): boolean {
	return KINDS.some((kind) => kind.test(record));
}

export interface SyncEngineOptions {
	dataDir: string;
	remote: RemoteStore;
	merge: MergeRecord;
	/** The content was written by a newer version of the app. */
	tooNew(record: RecordPath, content: Uint8Array): boolean;
	/** Work in this process is about to write the record: leave it alone. */
	busy(record: RecordPath): boolean;
	/** The record describes unfinished work of this computer: do not share it. */
	unfinished(record: RecordPath, content: Uint8Array): boolean;
	/** The change alone is not worth an upload yet. */
	minor?(record: RecordPath, content: Uint8Array, agreed: Uint8Array): boolean;
	now?(): number;
}

export interface PassResult {
	/** Records that changed on this computer. */
	applied: RecordPath[];
	uploaded: number;
	/** Something in Drive needs a newer version of the app. */
	updateApp: boolean;
	/** Records left for the next pass. */
	waiting: number;
}

interface LocalFile {
	md5: string;
	content: Uint8Array;
}

const DELETED = "";
const md5Of = (content: Uint8Array): string => createHash("md5").update(content).digest("hex");
const keysOf = (version: { id: string; ancestors: string[] }): string[] => [versionKey(version.id), ...version.ancestors];
const unique = (keys: string[]): string[] => [...new Set(keys)].slice(0, MAX_ANCESTORS);

/** Runs `work` over `items`, a few at a time. The first failure stops the rest,
 *  and is thrown once those under way have ended: passes never overlap. */
async function pool<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	let failed = false;
	const ends = await Promise.allSettled(Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
		while (!failed && next < items.length) {
			try {
				await work(items[next++]!);
			} catch (error) {
				failed = true;
				throw error;
			}
		}
	}));
	const failure = ends.find((end) => end.status === "rejected");
	if (failure) throw failure.reason;
}

export function createSyncEngine(options: SyncEngineOptions) {
	const { dataDir, remote, merge, tooNew, busy, unfinished } = options;
	const now = options.now ?? Date.now;
	const syncDir = path.join(dataDir, ".sync");
	const stateFile = path.join(syncDir, "state.json");
	const originsDir = path.join(syncDir, "base");
	const fileOf = (record: RecordPath): string => path.join(dataDir, ...record.split("/"));

	const created = new Map<string, { version: RemoteVersion; at: number }>();
	const removed = new Map<string, number>();
	const sentAt = new Map<RecordPath, number>();
	const stamps = new Map<RecordPath, { stamp: string; md5: string }>();
	let state: SyncState | null = null;
	let savedState = "";

	// ── this computer ──────────────────────────────────────────────────────

	function readLocal(record: RecordPath): LocalFile | null {
		let content: Uint8Array;
		try {
			content = fs.readFileSync(fileOf(record));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
		return { md5: md5Of(content), content };
	}

	/** The md5, read again only when the file's stamp moved. */
	function localMd5(record: RecordPath): string | null {
		let stat: fs.BigIntStats;
		try {
			stat = fs.statSync(fileOf(record), { bigint: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
		const stamp = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
		const known = stamps.get(record);
		if (known?.stamp === stamp) return known.md5;
		const local = readLocal(record);
		if (!local) return null;
		stamps.set(record, { stamp, md5: local.md5 });
		return local.md5;
	}

	function localRecords(): RecordPath[] {
		const found: RecordPath[] = [];
		const walk = (folder: string, depth: number) => {
			let entries: fs.Dirent[];
			try {
				entries = fs.readdirSync(path.join(dataDir, ...folder.split("/").filter(Boolean)), { withFileTypes: true });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
				throw error;
			}
			for (const entry of entries) {
				const name = folder ? `${folder}/${entry.name}` : entry.name;
				if (entry.isDirectory()) {
					if (depth < 3 && !entry.name.startsWith(".")) walk(name, depth + 1);
				} else if (entry.isFile() && syncsPath(name)) found.push(name);
			}
		};
		for (const top of ["tests", "ap-index", "ap", "graph", "speed-tests", "chats", "jobs"]) walk(top, 1);
		return found;
	}

	/** Writes or deletes, only if the file is still the one the pass decided on. */
	function putLocal(record: RecordPath, content: Uint8Array | null, expected: string | null): boolean {
		if (busy(record) || (readLocal(record)?.md5 ?? null) !== expected) return false;
		const file = fileOf(record);
		if (content === null) {
			fs.rmSync(file, { force: true });
			return true;
		}
		const text = Buffer.from(content).toString("utf8");
		if (!Buffer.from(text, "utf8").equals(content)) throw new Error("the record is not text");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		writeFileAtomicSync(file, text);
		return true;
	}

	// ── what was agreed ────────────────────────────────────────────────────

	function loadState(accountId: string): SyncState {
		try {
			const saved = JSON.parse(fs.readFileSync(stateFile, "utf8")) as SyncState;
			if (saved.version === 1 && saved.accountId === accountId && saved.records && typeof saved.records === "object") return saved;
		} catch { /* first sync, or a damaged file: both sides are combined */ }
		return { version: 1, accountId, records: {} };
	}

	/** Deleting records leaves their folder standing, and happens one at a time.
	 *  A folder that is gone, or lost all its many records at once, was moved or
	 *  wiped from outside: its records are fetched again and never passed on as
	 *  deletions. A test's reading cache goes with its test and counts for
	 *  nothing; the app never deletes a graph file. */
	function forgetWipedFolders(known: SyncState): void {
		const folders = new Map<string, RecordPath[]>();
		for (const [record, { md5 }] of Object.entries(known.records)) {
			if (!md5) continue; // agreed to be deleted
			const folder = record.split("/")[0]!;
			folders.set(folder, [...(folders.get(folder) ?? []), record]);
		}
		for (const [folder, records] of folders) {
			const gone = records.filter((record) => !fs.existsSync(fileOf(record)));
			const own = records.filter((record) => record.split("/").length === 2);
			const wiped = !fs.existsSync(path.join(dataDir, folder))
				|| (own.length >= MANY_RECORDS && own.every((record) => gone.includes(record)));
			if (wiped || folder === "graph") for (const record of gone) delete known.records[record];
		}
	}

	function saveState(): void {
		const text = state ? JSON.stringify(state) : savedState;
		if (text === savedState) return; // a quiet pass writes nothing
		fs.mkdirSync(syncDir, { recursive: true });
		writeFileAtomicSync(stateFile, text);
		savedState = text;
	}

	function origin(md5: string): Uint8Array | null {
		try {
			const content = fs.readFileSync(path.join(originsDir, md5));
			return md5Of(content) === md5 ? content : null;
		} catch {
			return null;
		}
	}

	function agree(record: RecordPath, version: RemoteVersion, content: Uint8Array | null): void {
		const before = state!.records[record];
		const key = versionKey(version.id);
		let kept = before?.kept ?? [];
		if (content && KEEPS_ORIGIN.test(record) && kept[0]?.key !== key) {
			fs.mkdirSync(originsDir, { recursive: true });
			const file = path.join(originsDir, version.md5);
			if (!fs.existsSync(file)) writeFileAtomicSync(file, Buffer.from(content).toString("utf8"));
			kept = [{ key, md5: version.md5 }, ...kept.filter((entry) => entry.key !== key)].slice(0, KEPT_VERSIONS);
		}
		// Deleted means deleted: earlier contents go too.
		if (version.deleted) kept = [];
		state!.records[record] = { version: version.id, md5: version.deleted ? DELETED : version.md5, ancestors: version.ancestors, kept };
	}

	function dropUnusedOrigins(): void {
		const used = new Set(Object.values(state!.records).flatMap((record) => record.kept.map((entry) => entry.md5)));
		let files: string[] = [];
		try { files = fs.readdirSync(originsDir); } catch { return; }
		for (const file of files) if (!used.has(file)) fs.rmSync(path.join(originsDir, file), { force: true });
	}

	// ── Drive ──────────────────────────────────────────────────────────────

	async function listing(): Promise<Map<RecordPath, RemoteVersion[]>> {
		const listed = new Map((await remote.list()).map((version) => [version.id, version]));
		for (const [id, entry] of created) {
			if (listed.has(id) || now() - entry.at > LISTING_LAG_MS) created.delete(id);
			else listed.set(id, entry.version);
		}
		for (const [id, at] of removed) {
			if (now() - at > LISTING_LAG_MS) removed.delete(id);
			else listed.delete(id);
		}
		const groups = new Map<RecordPath, RemoteVersion[]>();
		for (const version of listed.values()) {
			if (!syncsPath(version.path)) continue; // from a newer app: not ours to judge
			// Without its checksum a record would look like a deletion.
			if (!version.deleted && !/^[0-9a-f]{32}$/.test(version.md5)) throw new SyncError("failed", "Drive listed a record without its checksum");
			const group = groups.get(version.path);
			if (group) group.push(version);
			else groups.set(version.path, [version]);
		}
		return groups;
	}

	async function store(record: RecordPath, ancestors: string[], content: Uint8Array | null, group: RemoteVersion[]): Promise<RemoteVersion> {
		const version = await remote.create({ path: record, ancestors: unique(ancestors), content });
		created.set(version.id, { version, at: now() });
		sentAt.set(record, now());
		group.push(version);
		result.uploaded++;
		return version;
	}

	async function fetchContent(version: RemoteVersion): Promise<Uint8Array | null> {
		if (version.deleted) return null;
		const content = await remote.read(version.id);
		if (md5Of(content) !== version.md5) throw new SyncError("failed", "a downloaded record was damaged");
		return content;
	}

	function headsOf(group: RemoteVersion[]): RemoteVersion[] {
		const superseded = new Set(group.flatMap((version) => version.ancestors));
		return group.filter((version) => !superseded.has(versionKey(version.id))).sort((a, b) => (a.id < b.id ? -1 : 1));
	}

	// ── one record ─────────────────────────────────────────────────────────

	let graphTooNew = false;
	let result: PassResult = { applied: [], uploaded: 0, updateApp: false, waiting: 0 };

	async function syncRecord(record: RecordPath, group: RemoteVersion[], groups: Map<RecordPath, RemoteVersion[]>): Promise<void> {
		const wait = () => { result.waiting++; };
		if (busy(record) || (graphTooNew && record.startsWith("graph/"))) return wait();
		const newer = () => { result.updateApp = true; graphTooNew ||= record === "graph/format.json"; wait(); };
		const records = state!.records;
		const contentOf = (version: RemoteVersion) => version.deleted ? DELETED : version.md5;
		const localIs = localMd5(record);
		let heads = headsOf(group);

		// An agreed version Drive no longer knows, not even as someone's ancestor,
		// proves nothing any more (the learner cleared the app's data).
		let agreed: SyncRecord | undefined = records[record];
		if (agreed) {
			const key = versionKey(agreed.version);
			if (!group.some((version) => version.id === agreed!.version || version.ancestors.includes(key))) {
				delete records[record];
				agreed = undefined;
			}
		}
		if (localIs === null && !agreed && heads.length === 0) return;
		const mine = localIs ?? DELETED;

		// 1. This computer's own change becomes a version.
		const changed = agreed ? mine !== agreed.md5 : localIs !== null;
		if (changed) {
			const local = localIs === null ? null : readLocal(record);
			if ((local?.md5 ?? null) !== localIs) return wait();
			if (local && unfinished(record, local.content)) return wait();
			const same = heads.filter((head) => contentOf(head) === mine);
			if (same.length > 0) {
				agree(record, same[0]!, local?.content ?? null);
			} else {
				const alone = agreed && heads.every((head) => contentOf(head) === agreed!.md5);
				if (alone && local && options.minor && now() - (sentAt.get(record) ?? 0) < MINOR_CHANGE_MS) {
					const before = agreed!.kept[0] && origin(agreed!.kept[0].md5);
					if (before && options.minor(record, local.content, before)) return wait();
				}
				// Heads equal to what was agreed are what this change was made on.
				const from = agreed
					? [versionKey(agreed.version), ...heads.filter((head) => contentOf(head) === agreed!.md5).map((head) => versionKey(head.id)), ...agreed.ancestors]
					: [];
				agree(record, await store(record, from, local?.content ?? null, group), local?.content ?? null);
				heads = headsOf(group);
			}
		}

		// 2. One content: take it over.
		if (new Set(heads.map(contentOf)).size === 1) {
			const head = heads[0]!;
			if (contentOf(head) === mine) {
				if (records[record]?.version !== head.id) agree(record, head, localIs === null ? null : readLocalAs(record, localIs));
			} else {
				const content = await fetchContent(head);
				if (content && tooNew(record, content)) return newer();
				if (!putLocal(record, content, localIs)) return wait();
				agree(record, head, content);
				result.applied.push(record);
			}
			return clean(group);
		}

		// 3. Several: merge them.
		const distinct = heads.filter((head, index) => heads.findIndex((other) => contentOf(other) === contentOf(head)) === index);
		const sides = await Promise.all(distinct.map(async (head) => ({ id: head.id, createdTime: head.createdTime, content: await fetchContent(head) })));
		if (sides.some((side) => side.content && tooNew(record, side.content))) return newer();
		const common = records[record]?.kept.find((entry) => heads.every((head) => head.ancestors.includes(entry.key)));
		const merged = merge(record, sides, common ? origin(common.md5) : null);
		// The parts that cannot be combined are safe in Drive before the versions
		// they came from are superseded.
		for (const extra of merged.extra) {
			if (!syncsPath(extra.path)) throw new Error("a merge produced a record that does not sync");
			const others = groups.get(extra.path) ?? [];
			if (others.length > 0 || localMd5(extra.path) !== null) continue;
			groups.set(extra.path, others);
			const version = await store(extra.path, [], extra.content, others);
			if (putLocal(extra.path, extra.content, null)) {
				agree(extra.path, version, extra.content);
				result.applied.push(extra.path);
			}
		}
		// Interleaved so that a cut-off list still names every head.
		const lines = heads.map(keysOf);
		const ancestors = Array.from({ length: MAX_ANCESTORS + 1 }, (_, index) => lines.flatMap((line) => line[index] ?? [])).flat();
		const version = await store(record, ancestors, merged.content, group);
		if (contentOf(version) === mine) agree(record, version, merged.content);
		else if (putLocal(record, merged.content, localIs)) {
			agree(record, version, merged.content);
			result.applied.push(record);
		} else wait();
		return clean(group);
	}

	function readLocalAs(record: RecordPath, md5: string): Uint8Array | null {
		const local = readLocal(record);
		return local?.md5 === md5 ? local.content : null;
	}

	/** Superseded versions have a stored successor: they can go. */
	async function clean(group: RemoteVersion[]): Promise<void> {
		const heads = new Set(headsOf(group).map((version) => version.id));
		for (const version of group) {
			if (heads.has(version.id)) continue;
			await remote.remove(version.id);
			removed.set(version.id, now());
			created.delete(version.id);
		}
	}

	return {
		/** Throws SyncError when Drive cannot be reached; what was done so far is kept. */
		async pass(): Promise<PassResult> {
			result = { applied: [], uploaded: 0, updateApp: false, waiting: 0 };
			graphTooNew = false;
			const account = await remote.account();
			if (state?.accountId !== account.id || (savedState && !fs.existsSync(stateFile))) {
				state = loadState(account.id);
				savedState = "";
				created.clear();
				removed.clear();
			}
			forgetWipedFolders(state);
			const groups = await listing();
			const all = new Set([...localRecords(), ...groups.keys(), ...Object.keys(state.records).filter(syncsPath)]);
			try {
				for (const kind of KINDS) {
					await pool([...all].filter((record) => kind.test(record)), async (record) => {
						const group = groups.get(record) ?? [];
						groups.set(record, group);
						try {
							await syncRecord(record, group, groups);
						} catch (error) {
							if (error instanceof SyncError && error.code !== "gone") throw error;
							// One unreadable or locked file must not hold up the others.
							result.waiting++;
							console.warn(`[sync] ${record.split("/")[0]} record left for later: ${(error as NodeJS.ErrnoException).code ?? (error as Error).name}`);
						}
					});
					saveState();
				}
			} finally {
				saveState();
			}
			dropUnusedOrigins();
			return result;
		},
	};
}

export type SyncEngine = ReturnType<typeof createSyncEngine>;
