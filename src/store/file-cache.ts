/**
 * What a listing needs from each record file, remembered between listings.
 *
 * Listing chats or jobs used to read and parse every record on every call
 * (9 MB of chats per sidebar refresh). A FileCache keeps one small projection
 * per file and reads a file again only when its stamp (inode, size, modified
 * and changed times) moved. The disk stays the truth: every read checks the
 * stamp, so a write by another module instance or process is seen.
 *
 * Projections are SHARED between callers: treat them as read-only.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface FileCache<T> {
	/** The file's projection, or null when it is missing or unreadable. */
	read(file: string): T | null;
	/** Projections of every .json file in the folder; forgets deleted files. */
	readAll(dir: string): T[];
	/** Drop one entry. Writers call this, so two same-size writes within one
	 *  clock tick can never leave the older projection behind. */
	forget(file: string): void;
}

export function createFileCache<T>(project: (file: string) => T | null): FileCache<T> {
	const entries = new Map<string, { stamp: string; value: T }>();

	function read(file: string): T | null {
		let stamp: string;
		try {
			const stat = fs.statSync(file, { bigint: true });
			stamp = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
		} catch {
			entries.delete(file);
			return null;
		}
		const known = entries.get(file);
		if (known?.stamp === stamp) return known.value;
		// Stamped BEFORE the read: a write in between leaves an old stamp on
		// newer content, which the next read simply refreshes.
		const value = project(file);
		// A failure is never remembered: it may be another program's brief lock.
		if (value === null) entries.delete(file);
		else entries.set(file, { stamp, value });
		return value;
	}

	return {
		read,
		readAll(dir) {
			const files = fs.readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => path.join(dir, name));
			const present = new Set(files);
			for (const file of entries.keys()) if (path.dirname(file) === dir && !present.has(file)) entries.delete(file);
			return files.map(read).filter((value): value is T => value !== null);
		},
		forget(file) {
			entries.delete(file);
		},
	};
}
