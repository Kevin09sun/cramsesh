/**
 * The class-map store (browser agent stage 4): where each class's materials
 * live, confirmed by the learner, in data/browser-maps.json:
 *
 *   { version: 1, classes: ClassMap[] }
 *
 * One small read-modify-write document, not a ledger. Reads are LENIENT — a
 * malformed entry (bad URL, missing name, unknown shape) is dropped rather
 * than failing the whole file; writes are atomic (atomic-write.ts) and emit
 * browser-changed so an open panel refetches.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { parseClassMapInput, type ClassMap, type ClassMapEntry } from "../core/browser.ts";
import { emit } from "../core/events.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

export const BROWSER_MAPS_FILE = path.join(PATHS.data, "browser-maps.json");

/** How many classes the learner may keep. */
export const CLASS_MAPS_MAX = 50;

interface BrowserMapsFile {
	version: 1;
	classes: ClassMap[];
}

/** Thrown when a new class would exceed CLASS_MAPS_MAX (the route maps it to 400). */
export class ClassMapLimitError extends Error {}

function validId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 64;
}

/** One stored entry, or null when it is too malformed to keep. */
function readStoredClass(value: unknown): ClassMap | null {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	if (!validId(raw.id)) return null;
	if (typeof raw.updatedAt !== "string" || raw.updatedAt.length === 0) return null;
	const parsed = parseClassMapInput({ name: raw.name, entries: raw.entries });
	if (!parsed) return null;
	return { id: raw.id, name: parsed.name, entries: parsed.entries, updatedAt: raw.updatedAt };
}

/** Lenient read: unreadable/corrupt files and bad entries read as "none". */
function readClasses(): ClassMap[] {
	let text: string;
	try {
		text = fs.readFileSync(BROWSER_MAPS_FILE, "utf-8");
	} catch {
		return [];
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return [];
	}
	const classes = raw !== null && typeof raw === "object" && !Array.isArray(raw)
		? (raw as Record<string, unknown>).classes
		: undefined;
	if (!Array.isArray(classes)) return [];
	const out: ClassMap[] = [];
	for (const entry of classes) {
		if (out.length >= CLASS_MAPS_MAX) break;
		const map = readStoredClass(entry);
		if (map) out.push(map);
	}
	return out;
}

function writeClasses(classes: ClassMap[]): void {
	fs.mkdirSync(path.dirname(BROWSER_MAPS_FILE), { recursive: true });
	const body: BrowserMapsFile = { version: 1, classes };
	writeFileAtomicSync(BROWSER_MAPS_FILE, JSON.stringify(body, null, "\t"), { allowInPlaceFallback: true });
}

/** Every confirmed class map, in the order they were created/updated in place. */
export function listClassMaps(): ClassMap[] {
	return readClasses();
}

export interface SaveClassMapInput {
	/** Update this map when the id exists. */
	id?: string;
	name: string;
	entries: ClassMapEntry[];
}

/**
 * Create or update a map. An existing id wins; otherwise a case-insensitive
 * name match updates that map; otherwise a new map is created. Throws
 * ClassMapLimitError when a NEW map would exceed the limit.
 */
export function saveClassMap(input: SaveClassMapInput): ClassMap {
	const parsed = parseClassMapInput({ name: input.name, entries: input.entries });
	if (!parsed) throw new Error("A class map needs a name and at least one complete entry.");
	const classes = readClasses();
	const byId = typeof input.id === "string" ? classes.findIndex((map) => map.id === input.id) : -1;
	const byName = classes.findIndex((map) => map.name.toLowerCase() === parsed.name.toLowerCase());
	const index = byId >= 0 ? byId : byName;
	const updatedAt = new Date().toISOString();
	if (index >= 0) {
		const updated: ClassMap = { id: classes[index]!.id, name: parsed.name, entries: parsed.entries, updatedAt };
		classes[index] = updated;
		writeClasses(classes);
		emit("browser-changed", {});
		return updated;
	}
	if (classes.length >= CLASS_MAPS_MAX) throw new ClassMapLimitError(`You can keep at most ${CLASS_MAPS_MAX} classes.`);
	const created: ClassMap = { id: randomUUID(), name: parsed.name, entries: parsed.entries, updatedAt };
	classes.push(created);
	writeClasses(classes);
	emit("browser-changed", {});
	return created;
}

/** Remove one map; false when the id was not there. */
export function deleteClassMap(id: string): boolean {
	const classes = readClasses();
	const index = classes.findIndex((map) => map.id === id);
	if (index < 0) return false;
	classes.splice(index, 1);
	writeClasses(classes);
	emit("browser-changed", {});
	return true;
}