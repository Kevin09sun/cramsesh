/**
 * Changing a test's materials folder (owner, 2026-12-03).
 *
 * The learner picks a new folder on the test page; what the app saved for the
 * test moves with it, and a re-sweep reads whatever is new there:
 * - from the app's own folder (local app data test-materials/<id>, where the
 *   browsing agent saves for a test that had no folder) everything moves;
 * - from a folder the learner picked, only the browsing agent's `pulled/`
 *   subfolder moves — the learner's own files are never moved.
 * Nothing is overwritten: an identical file already at the destination just
 * drops the old copy, a different one with the same name arrives as
 * "name (2).ext". Relative paths are kept, so the sweep's per-file hashes
 * still match and only genuinely new files are re-read.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { testMaterialsLocation } from "../../config.ts";

const samePath = (a: string, b: string): boolean =>
	path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** `inner` is `outer` or somewhere below it. */
function isWithin(inner: string, outer: string): boolean {
	const rel = path.relative(path.resolve(outer).toLowerCase(), path.resolve(inner).toLowerCase());
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** What moves when a test leaves `oldFolder`: the whole app folder, or just
 *  the `pulled/` subfolder of a folder the learner picked. */
export function moveSource(testId: string, oldFolder: string): { from: string; to: (newFolder: string) => string } {
	if (samePath(oldFolder, testMaterialsLocation(testId))) return { from: oldFolder, to: (folder) => folder };
	return { from: path.join(oldFolder, "pulled"), to: (folder) => path.join(folder, "pulled") };
}

/** Why the move cannot happen, or null. Moving a folder into itself would
 *  loop; a destination that contains the source is fine (it just nests). */
export function moveRefusal(testId: string, oldFolder: string, newFolder: string): string | null {
	const { from } = moveSource(testId, oldFolder);
	if (isWithin(newFolder, from)) return "Pick a folder outside the one this test's files are in now.";
	return null;
}

async function fileHash(file: string): Promise<string> {
	return createHash("sha256").update(await fs.readFile(file)).digest("hex");
}

async function exists(file: string): Promise<boolean> {
	try {
		await fs.stat(file);
		return true;
	} catch {
		return false;
	}
}

/** "notes.pdf" → "notes (2).pdf", "notes (3).pdf", … — the first free name. */
async function freeName(file: string): Promise<string> {
	const ext = path.extname(file);
	const base = file.slice(0, file.length - ext.length);
	for (let n = 2; ; n += 1) {
		const candidate = `${base} (${n})${ext}`;
		if (!(await exists(candidate))) return candidate;
	}
}

async function moveFile(from: string, to: string): Promise<void> {
	await fs.mkdir(path.dirname(to), { recursive: true });
	try {
		await fs.rename(from, to);
	} catch (error) {
		// Another drive: copy, then remove the original.
		if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
		await fs.copyFile(from, to, fs.constants.COPYFILE_EXCL);
		// The copy is safe at its destination: a stuck original is only clutter.
		await fs.unlink(from).catch((reason) => console.warn(`[test-folder] could not remove ${from}:`, reason));
	}
}

async function listFiles(dir: string): Promise<string[]> {
	const entries = await fs.readdir(dir, { withFileTypes: true, recursive: true });
	return entries
		.filter((entry) => entry.isFile())
		.map((entry) => path.join(entry.parentPath, entry.name));
}

/** Remove `dir` and its subfolders when no file is left in them. */
async function removeEmptyDirs(dir: string): Promise<void> {
	let entries;
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) if (entry.isDirectory()) await removeEmptyDirs(path.join(dir, entry.name));
	// Tidying only: a folder that cannot go (in use, refilled) stays.
	try {
		if ((await fs.readdir(dir)).length === 0) await fs.rmdir(dir);
	} catch {
		// Leave it.
	}
}

/** Move what the app saved for this test from its old folder into the new
 *  one. Returns how many files arrived. A missing source moves nothing. */
export async function moveTestFiles(testId: string, oldFolder: string, newFolder: string): Promise<number> {
	const { from, to } = moveSource(testId, oldFolder);
	const target = to(newFolder);
	// The same place: every file would "already exist" and be dropped.
	if (samePath(from, target) || !(await exists(from))) return 0;
	let moved = 0;
	for (const file of await listFiles(from)) {
		let dest = path.join(target, path.relative(from, file));
		if (await exists(dest)) {
			if ((await fileHash(dest)) === (await fileHash(file))) {
				await fs.unlink(file);
				continue;
			}
			dest = await freeName(dest);
		}
		await moveFile(file, dest);
		moved += 1;
	}
	await removeEmptyDirs(from);
	return moved;
}
