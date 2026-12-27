/**
 * Sync between a learner's computers through the hidden app folder of their
 * own Google Drive. The contract every part is built against.
 *
 * THE MODEL. Drive has no compare-and-swap, so nothing in Drive is ever
 * overwritten. Each upload is a new immutable VERSION of a record that names
 * the versions it was made from, recent first (its ancestors). A version no
 * other version names is a HEAD.
 *  - one head: that is the record; a computer without local changes takes it.
 *  - several heads: two computers changed it apart. Any computer merges them
 *    (deterministically, so two merging at once agree) and uploads the result
 *    as the successor of all of them.
 * Superseded versions are deleted once their successor is stored, so the names
 * travel with every version: they prove whether an old copy is a common origin.
 * Without that proof a merge keeps everything: a line one side never had must
 * not be read as a line it deleted.
 *
 * DELETION is an explicit version with `deleted`. A record that is merely
 * absent from Drive (the learner cleared the app's data) is uploaded again,
 * never removed locally.
 *
 * STATE lives inside the data folder (.sync/state.json), so wiping, restoring
 * or copying the folder takes its sync memory along: a wiped folder is a first
 * sync, not thousands of deletions.
 */

import { createHash } from "node:crypto";

/** Data-folder path with forward slashes: "chats/chat_x.json". */
export type RecordPath = string;

export interface RemoteVersion {
	/** Drive file id. */
	id: string;
	path: RecordPath;
	/** Keys (versionKey) of the versions this one came from, recent first. */
	ancestors: string[];
	/** md5 of the content; empty for a deletion. */
	md5: string;
	deleted: boolean;
	createdTime: string;
}

/** Eight characters naming a version: Drive allows only 124 bytes per property. */
export function versionKey(id: string): string {
	return createHash("sha256").update(id).digest("base64url").slice(0, 8);
}

/** Older names are dropped. */
export const MAX_ANCESTORS = 60;

/** Drive, as the engine sees it (google-drive.ts; an in-memory fake in tests).
 *  Every method may throw SyncError. */
export interface RemoteStore {
	/** Stable id of the signed-in account: another account means another sync. */
	account(): Promise<{ id: string; email: string | null }>;
	/** Every version in the app folder. */
	list(): Promise<RemoteVersion[]>;
	read(id: string): Promise<Uint8Array>;
	/** `content` null stores a deletion. */
	create(version: { path: RecordPath; ancestors: string[]; content: Uint8Array | null }): Promise<RemoteVersion>;
	/** Already gone counts as removed. */
	remove(id: string): Promise<void>;
}

export type SyncErrorCode =
	| "offline" // no answer from Google
	| "signed-out" // access was withdrawn or expired: sign in again
	| "full" // the learner's Google storage is full
	| "gone" // the version was superseded and removed meanwhile
	| "busy" // rate limit or a Google outage: later
	| "failed";

export class SyncError extends Error {
	readonly code: SyncErrorCode;
	constructor(code: SyncErrorCode, message: string = code) {
		super(message);
		this.name = "SyncError";
		this.code = code;
	}
}

/** The version this folder agreed on last, per record. */
export interface SyncRecord {
	version: string;
	/** Empty = agreed that it is deleted. */
	md5: string;
	ancestors: string[];
	/** Agreed contents kept in .sync/base/<md5>, recent first: merge origins. */
	kept: { key: string; md5: string }[];
}

export interface SyncState {
	version: 1;
	accountId: string;
	records: Record<RecordPath, SyncRecord>;
}

/** One side of a merge; null = deleted on that side. */
export type MergeSide = { id: string; createdTime: string; content: Uint8Array | null };

export interface MergeResult {
	/** The record's merged content; null = it stays deleted. */
	content: Uint8Array | null;
	/** Further records to create, for versions that cannot be combined. Paths and
	 *  contents are deterministic, so two computers create identical ones. */
	extra: { path: RecordPath; content: Uint8Array }[];
}

/** Pure and independent of the order of `sides` (merge.ts). `base` is the
 *  content every side provably came from, when this computer still has it. */
export type MergeRecord = (path: RecordPath, sides: MergeSide[], base: Uint8Array | null) => MergeResult;
