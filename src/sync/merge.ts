/**
 * merge — deterministic, order-independent merging of two or more versions of
 * one synced record (see types.ts for the model). Pure: no IO, no clock, no
 * randomness. Every conflict a learner caused by editing the same record on
 * two computers is combined or preserved as an extra record.
 */

import { createHash } from "node:crypto";
import { CURRENT_CHAT_VERSION } from "../core/contracts/chat.ts";
import { CURRENT_GRAPH_FORMAT_VERSION } from "../core/contracts/graph.ts";
import { parseSourceOrganization, type SourceFolder, type SourceOrganization } from "../core/source-organization.ts";
import { applyResult, rollUpPoint, type TestItem, type TestPoint } from "../core/test-prep.ts";
import type { MergeRecord, MergeResult, MergeSide, RecordPath } from "./types.ts";

// ─── small helpers ──────────────────────────────────────────────────────────

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encode(text: string): Uint8Array {
	return encoder.encode(text);
}

function decode(bytes: Uint8Array): string {
	return decoder.decode(bytes);
}

function encodeJson(value: unknown): Uint8Array {
	return encode(JSON.stringify(value, null, "\t"));
}

function md5Hex(bytes: Uint8Array): string {
	return createHash("md5").update(bytes).digest("hex");
}

function sha256Hex(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (a === null || b === null) return false;
	if (typeof a !== typeof b) return false;
	if (Array.isArray(a)) {
		if (!Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!deepEqual(a[i], b[i])) return false;
		}
		return true;
	}
	if (Array.isArray(b)) return false;
	if (typeof a === "object") {
		const objA = a as Record<string, unknown>;
		const objB = b as Record<string, unknown>;
		const keysA = Object.keys(objA);
		const keysB = Object.keys(objB);
		if (keysA.length !== keysB.length) return false;
		for (const key of keysA) {
			if (!Object.hasOwn(objB, key)) return false;
			if (!deepEqual(objA[key], objB[key])) return false;
		}
		return true;
	}
	return false;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function sameContent(a: Uint8Array | null, b: Uint8Array | null): boolean {
	if (a === null || b === null) return a === b;
	return bytesEqual(a, b);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) {
		const diff = a[i]! - b[i]!;
		if (diff !== 0) return diff < 0 ? -1 : 1;
	}
	return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

type Parsed = { ok: true; value: unknown } | { ok: false };

function tryParseJson(bytes: Uint8Array): Parsed {
	try {
		return { ok: true, value: JSON.parse(decode(bytes)) as unknown };
	} catch {
		return { ok: false };
	}
}

/** A deterministic sort of sides that uses only their content and version id. */
function compareSides(a: MergeSide, b: MergeSide): number {
	if (a.content === null || b.content === null) {
		if (a.content === null && b.content !== null) return -1;
		if (a.content !== null && b.content === null) return 1;
	} else {
		const cmp = compareBytes(a.content, b.content);
		if (cmp !== 0) return cmp;
	}
	return compareStrings(a.id, b.id);
}

// ─── "newer" and fold metadata ───────────────────────────────────────────────

interface SideMeta {
	value: unknown;
	createdTime: string;
	id: string;
	md5: string;
}

interface Ctx {
	/** True when side a is at least as new as side b. */
	aNewer: boolean;
}

function updatedAtOf(value: unknown): string | null {
	if (!isPlainObject(value)) return null;
	return typeof value.updatedAt === "string" ? value.updatedAt : null;
}

function compareMetaNewer(a: SideMeta, b: SideMeta): number {
	const ua = updatedAtOf(a.value);
	const ub = updatedAtOf(b.value);
	if (ua !== null && ub !== null) {
		if (ua !== ub) return compareStrings(ua, ub);
		const md = compareStrings(a.md5, b.md5);
		if (md !== 0) return md;
	} else {
		const ct = compareStrings(a.createdTime, b.createdTime);
		if (ct !== 0) return ct;
		const md = compareStrings(a.md5, b.md5);
		if (md !== 0) return md;
	}
	// Total order for identical content: createdTime then id, both deterministic.
	const ct = compareStrings(a.createdTime, b.createdTime);
	if (ct !== 0) return ct;
	return compareStrings(a.id, b.id);
}

function metaFromSide(side: MergeSide, value: unknown): SideMeta {
	return {
		value,
		createdTime: side.createdTime,
		id: side.id,
		md5: side.content === null ? "" : md5Hex(side.content),
	};
}

function foldedMeta(value: unknown, a: SideMeta, b: SideMeta, aNewer: boolean): SideMeta {
	const bytes = encodeJson(value);
	return {
		value,
		createdTime: a.createdTime >= b.createdTime ? a.createdTime : b.createdTime,
		id: aNewer ? a.id : b.id,
		md5: md5Hex(bytes),
	};
}

// ─── generic JSON merge (rule c) ─────────────────────────────────────────────

const ATOMIC_TEST_KEYS = new Set(["sweep", "cheatSheet", "cheatSheetBuild"]);

function fieldString(obj: Record<string, unknown>, key: string): string | null {
	const v = obj[key];
	return typeof v === "string" ? v : null;
}

function unitTimestamp(key: string, value: unknown): string | null {
	if (!isPlainObject(value)) return null;
	if (key === "cheatSheet") return fieldString(value, "generatedAt");
	return fieldString(value, "finishedAt") ?? fieldString(value, "startedAt");
}

function chooseAtomic(key: string, a: unknown, b: unknown, ctx: Ctx): unknown {
	if (deepEqual(a, b)) return a;
	const ta = unitTimestamp(key, a);
	const tb = unitTimestamp(key, b);
	if (ta !== null && tb !== null && ta !== tb) return ta > tb ? a : b;
	return ctx.aNewer ? a : b;
}

function startsWithArray(longer: readonly unknown[], prefix: readonly unknown[]): boolean {
	if (longer.length < prefix.length) return false;
	for (let i = 0; i < prefix.length; i++) {
		if (!deepEqual(longer[i], prefix[i])) return false;
	}
	return true;
}

function arrayIdentity(arr: readonly unknown[]): "id" | "questionId" | null {
	if (arr.length === 0) return null;
	for (const field of ["id", "questionId"] as const) {
		if (!arr.every((el) => isPlainObject(el) && typeof el[field] === "string")) continue;
		const seen = new Set<string>();
		let unique = true;
		for (const el of arr) {
			const key = (el as Record<string, unknown>)[field] as string;
			if (seen.has(key)) {
				unique = false;
				break;
			}
			seen.add(key);
		}
		if (unique) return field;
	}
	return null;
}

function mergeValue(a: unknown, b: unknown, baseVal: unknown, baseKnown: boolean, ctx: Ctx): unknown {
	if (deepEqual(a, b)) return a;
	if (baseKnown) {
		if (deepEqual(a, baseVal)) return b;
		if (deepEqual(b, baseVal)) return a;
	}
	if (isPlainObject(a) && isPlainObject(b)) {
		const baseIsObj = baseKnown && isPlainObject(baseVal);
		return mergeObjects(a, b, baseIsObj ? baseVal : {}, baseIsObj, ctx);
	}
	if (Array.isArray(a) && Array.isArray(b)) {
		return mergeArrays(a, b, baseVal, baseKnown && Array.isArray(baseVal), ctx);
	}
	return ctx.aNewer ? a : b;
}

function mergeObjects(
	a: Record<string, unknown>,
	b: Record<string, unknown>,
	baseObj: Record<string, unknown>,
	baseKnown: boolean,
	ctx: Ctx,
): Record<string, unknown> {
	const keys: string[] = [];
	const seen = new Set<string>();
	const add = (key: string) => {
		if (!seen.has(key)) {
			seen.add(key);
			keys.push(key);
		}
	};
	if (baseKnown) for (const key of Object.keys(baseObj)) add(key);
	for (const key of Object.keys(a)) add(key);
	for (const key of Object.keys(b)) add(key);

	const out: Record<string, unknown> = {};
	const set = (key: string, value: unknown) => {
		if (value !== undefined) out[key] = value;
	};

	for (const key of keys) {
		const aHas = Object.hasOwn(a, key);
		const bHas = Object.hasOwn(b, key);
		const inBase = baseKnown && Object.hasOwn(baseObj, key);
		const atomic = ATOMIC_TEST_KEYS.has(key);
		if (inBase) {
			const baseVal = baseObj[key];
			if (!aHas && !bHas) continue;
			if (!aHas) {
				if (bHas && !deepEqual(b[key], baseVal)) set(key, b[key]);
				continue;
			}
			if (!bHas) {
				if (!deepEqual(a[key], baseVal)) set(key, a[key]);
				continue;
			}
			const aVal = a[key];
			const bVal = b[key];
			if (deepEqual(aVal, baseVal)) {
				set(key, bVal);
				continue;
			}
			if (deepEqual(bVal, baseVal)) {
				set(key, aVal);
				continue;
			}
			if (atomic) {
				set(key, chooseAtomic(key, aVal, bVal, ctx));
				continue;
			}
			if (key === "updatedAt" && typeof aVal === "string" && typeof bVal === "string") {
				set(key, aVal >= bVal ? aVal : bVal);
				continue;
			}
			set(key, mergeValue(aVal, bVal, baseVal, true, ctx));
		} else if (aHas && bHas) {
			if (atomic) {
				set(key, chooseAtomic(key, a[key], b[key], ctx));
			} else if (
				key === "updatedAt" &&
				typeof a[key] === "string" &&
				typeof b[key] === "string"
			) {
				const av = a[key] as string;
				const bv = b[key] as string;
				set(key, av >= bv ? av : bv);
			} else {
				set(key, mergeValue(a[key], b[key], undefined, false, ctx));
			}
		} else if (aHas) {
			set(key, a[key]);
		} else if (bHas) {
			set(key, b[key]);
		}
	}
	return out;
}

/** Answers on record: each stamped with its time and session. */
function isAnswerLog(arr: readonly unknown[]): arr is Record<string, unknown>[] {
	return arr.every((el) => isPlainObject(el) && typeof el.at === "string" && typeof el.chatId === "string");
}

/** One computer adds answers while another forgets a deleted session's: what
 *  either removed is gone, what either added stays. */
function mergeAnswerLogs(a: Record<string, unknown>[], b: Record<string, unknown>[], base: unknown[]): unknown[] {
	const has = (list: readonly unknown[], el: unknown) => list.some((other) => deepEqual(other, el));
	const kept = a.filter((el) => has(b, el) || !has(base, el));
	const added = b.filter((el) => !has(a, el) && !has(base, el));
	return [...kept, ...added].sort((x, y) => compareStrings(x.at as string, y.at as string) || compareStrings(JSON.stringify(x), JSON.stringify(y)));
}

function mergeArrays(
	a: unknown[],
	b: unknown[],
	baseArr: unknown,
	baseKnown: boolean,
	ctx: Ctx,
): unknown[] {
	if (baseKnown) {
		if (deepEqual(a, baseArr)) return b;
		if (deepEqual(b, baseArr)) return a;
	}
	// Before the identity check: two answers to one question are two answers.
	if (isAnswerLog(a) && isAnswerLog(b)) return mergeAnswerLogs(a, b, baseKnown && Array.isArray(baseArr) ? baseArr : []);
	const identA = arrayIdentity(a);
	const identB = arrayIdentity(b);
	if (identA !== null && identA === identB) {
		const baseIdent = baseKnown && Array.isArray(baseArr) ? arrayIdentity(baseArr) : null;
		const idBaseKnown = baseKnown && baseIdent === identA;
		return mergeIdArrays(
			a,
			b,
			idBaseKnown ? (baseArr as unknown[]) : null,
			idBaseKnown,
			identA,
			ctx,
		);
	}
	const newer = ctx.aNewer ? a : b;
	const older = ctx.aNewer ? b : a;
	if (baseKnown && Array.isArray(baseArr) && startsWithArray(a, baseArr) && startsWithArray(b, baseArr)) {
		const out = [...baseArr];
		for (const el of newer.slice(baseArr.length)) out.push(el);
		for (const el of older.slice(baseArr.length)) {
			if (!out.some((existing) => deepEqual(existing, el))) out.push(el);
		}
		return out;
	}
	if (!baseKnown) {
		if (startsWithArray(a, b)) return a;
		if (startsWithArray(b, a)) return b;
		const out = [...newer];
		for (const el of older) {
			if (!out.some((existing) => deepEqual(existing, el))) out.push(el);
		}
		return out;
	}
	return newer;
}

function mergeIdArrays(
	a: unknown[],
	b: unknown[],
	baseArr: unknown[] | null,
	baseKnown: boolean,
	ident: "id" | "questionId",
	ctx: Ctx,
): unknown[] {
	const idOf = (el: unknown) => (el as Record<string, unknown>)[ident] as string;
	const mapA = new Map<string, unknown>();
	for (const el of a) mapA.set(idOf(el), el);
	const mapB = new Map<string, unknown>();
	for (const el of b) mapB.set(idOf(el), el);
	const mapBase = new Map<string, unknown>();
	if (baseKnown && baseArr !== null) {
		for (const el of baseArr) mapBase.set(idOf(el), el);
	}

	const allIds = new Set<string>([...mapA.keys(), ...mapB.keys(), ...(baseKnown ? mapBase.keys() : [])]);
	const result = new Map<string, unknown>();
	for (const id of allIds) {
		const aHas = mapA.has(id);
		const bHas = mapB.has(id);
		const aVal = mapA.get(id);
		const bVal = mapB.get(id);
		if (baseKnown && mapBase.has(id)) {
			const baseVal = mapBase.get(id);
			if (!aHas && !bHas) continue;
			if (!aHas) {
				if (!deepEqual(bVal, baseVal)) result.set(id, bVal);
				continue;
			}
			if (!bHas) {
				if (!deepEqual(aVal, baseVal)) result.set(id, aVal);
				continue;
			}
			if (deepEqual(aVal, baseVal)) result.set(id, bVal);
			else if (deepEqual(bVal, baseVal)) result.set(id, aVal);
			else result.set(id, mergeValue(aVal, bVal, baseVal, true, ctx));
		} else if (aHas && bHas) {
			if (deepEqual(aVal, bVal)) result.set(id, aVal);
			else result.set(id, mergeValue(aVal, bVal, undefined, false, ctx));
		} else if (aHas) {
			result.set(id, aVal);
		} else if (bHas) {
			result.set(id, bVal);
		}
	}

	const newer = ctx.aNewer ? a : b;
	const older = ctx.aNewer ? b : a;
	const out: unknown[] = [];
	const emitted = new Set<string>();
	for (const el of newer) {
		const id = idOf(el);
		if (result.has(id) && !emitted.has(id)) {
			out.push(result.get(id));
			emitted.add(id);
		}
	}
	for (const el of older) {
		const id = idOf(el);
		if (result.has(id) && !emitted.has(id)) {
			out.push(result.get(id));
			emitted.add(id);
		}
	}
	return out;
}

// ─── chats (rule a) ──────────────────────────────────────────────────────────

const SPECIAL_CHAT_KEYS = new Set([
	"messages",
	"turns",
	"extractions",
	"studyTime",
	"imageSnapshots",
	"tree",
	"sideChats",
]);

function withoutKeys(obj: Record<string, unknown>, keys: ReadonlySet<string>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(obj)) {
		if (!keys.has(key) && value !== undefined) out[key] = value;
	}
	return out;
}

function unionField(
	aVal: unknown,
	bVal: unknown,
	baseVal: unknown,
	baseKnown: boolean,
	keyOf: (item: unknown) => string,
	timeOf: (item: unknown) => string | number | null,
): unknown {
	if (aVal === undefined && bVal === undefined) return undefined;
	if (baseKnown) {
		if (deepEqual(aVal, baseVal)) return bVal;
		if (deepEqual(bVal, baseVal)) return aVal;
	}
	const a = Array.isArray(aVal) ? aVal : [];
	const b = Array.isArray(bVal) ? bVal : [];
	if (!Array.isArray(aVal) && !Array.isArray(bVal)) return undefined;
	const out: unknown[] = [];
	const seen = new Set<string>();
	for (const item of [...a, ...b]) {
		const key = keyOf(item);
		if (!seen.has(key)) {
			seen.add(key);
			out.push(item);
		}
	}
	// A deterministic order keeps the log stable whatever order the inputs
	// were folded in.
	out.sort((x, y) => {
		const tx = timeOf(x);
		const ty = timeOf(y);
		if (tx !== null && ty !== null && tx !== ty) {
			if (typeof tx === "number" && typeof ty === "number") return tx - ty;
			return compareStrings(String(tx), String(ty));
		}
		return compareStrings(keyOf(x), keyOf(y));
	});
	return out;
}

function turnTime(item: unknown): string | number | null {
	if (!isPlainObject(item)) return null;
	if (typeof item.startedAt === "string" || typeof item.startedAt === "number") return item.startedAt;
	return typeof item.at === "string" ? item.at : null;
}

function extractionTime(item: unknown): string | number | null {
	if (!isPlainObject(item)) return null;
	const startedAt = item.startedAt;
	return typeof startedAt === "string" || typeof startedAt === "number" ? startedAt : null;
}

/** Turns: keyed by messageId + startedAt (the record's `at` when there is no
 *  startedAt), else by unique content. */
function turnKey(item: unknown): string {
	if (isPlainObject(item) && typeof item.messageId === "string") {
		const startedAt =
			typeof item.startedAt === "string"
				? item.startedAt
				: typeof item.at === "string"
					? item.at
					: null;
		if (startedAt !== null) return `m:${item.messageId}\n${startedAt}`;
	}
	return `j:${JSON.stringify(item)}`;
}

function extractionKey(item: unknown): string {
	if (isPlainObject(item)) {
		const startedAt = item.startedAt;
		if (typeof startedAt === "string" || typeof startedAt === "number") {
			return `s:${String(startedAt)}`;
		}
	}
	return `j:${JSON.stringify(item)}`;
}

function mergeImageSnapshots(
	aVal: unknown,
	bVal: unknown,
	baseVal: unknown,
	baseKnown: boolean,
	ctx: Ctx,
): unknown {
	if (aVal === undefined && bVal === undefined) return undefined;
	if (baseKnown) {
		if (deepEqual(aVal, baseVal)) return bVal;
		if (deepEqual(bVal, baseVal)) return aVal;
	}
	if (aVal === undefined) return bVal;
	if (bVal === undefined) return aVal;
	if (!isPlainObject(aVal) || !isPlainObject(bVal)) return ctx.aNewer ? aVal : bVal;
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(aVal)) {
		if (Object.hasOwn(bVal, key)) {
			out[key] = deepEqual(aVal[key], bVal[key]) ? aVal[key] : ctx.aNewer ? aVal[key] : bVal[key];
		} else {
			out[key] = aVal[key];
		}
	}
	for (const key of Object.keys(bVal)) {
		if (!Object.hasOwn(aVal, key)) out[key] = bVal[key];
	}
	return out;
}

function studyTimeMap(value: unknown): Map<string, number> {
	const map = new Map<string, number>();
	if (!Array.isArray(value)) return map;
	for (const entry of value) {
		if (isPlainObject(entry) && typeof entry.day === "string" && typeof entry.ms === "number") {
			map.set(entry.day, (map.get(entry.day) ?? 0) + entry.ms);
		}
	}
	return map;
}

function mergeStudyTime(
	aVal: unknown,
	bVal: unknown,
	baseVal: unknown,
	baseKnown: boolean,
): unknown {
	if (aVal === undefined && bVal === undefined) return undefined;
	if (baseKnown) {
		if (deepEqual(aVal, baseVal)) return bVal;
		if (deepEqual(bVal, baseVal)) return aVal;
	}
	const am = studyTimeMap(aVal);
	const bm = studyTimeMap(bVal);
	const baseMap = baseKnown ? studyTimeMap(baseVal) : new Map<string, number>();
	const days = new Set<string>([...am.keys(), ...bm.keys(), ...baseMap.keys()]);
	const out: Array<{ day: string; ms: number }> = [];
	for (const day of [...days].sort(compareStrings)) {
		let ms: number;
		if (baseKnown) {
			const baseMs = baseMap.get(day) ?? 0;
			const aMs = am.get(day) ?? baseMs;
			const bMs = bm.get(day) ?? baseMs;
			ms = baseMs + Math.max(0, aMs - baseMs) + Math.max(0, bMs - baseMs);
		} else {
			ms = Math.max(am.get(day) ?? 0, bm.get(day) ?? 0);
		}
		if (ms > 0 || am.has(day) || bm.has(day) || baseMap.has(day)) out.push({ day, ms });
	}
	return out;
}

type MessagesChoice =
	| { diverge: false; messages: unknown[]; taken: "a" | "b" | "both" }
	| { diverge: true };

function chooseMessages(
	aMsgs: unknown[],
	bMsgs: unknown[],
	baseMsgs: unknown[] | null,
): MessagesChoice {
	if (baseMsgs !== null) {
		const aEq = deepEqual(aMsgs, baseMsgs);
		const bEq = deepEqual(bMsgs, baseMsgs);
		if (aEq && bEq) return { diverge: false, messages: aMsgs, taken: "both" };
		if (aEq) return { diverge: false, messages: bMsgs, taken: "b" };
		if (bEq) return { diverge: false, messages: aMsgs, taken: "a" };
	}
	if (deepEqual(aMsgs, bMsgs)) return { diverge: false, messages: aMsgs, taken: "both" };
	if (aMsgs.length < bMsgs.length && startsWithArray(bMsgs, aMsgs)) {
		return { diverge: false, messages: bMsgs, taken: "b" };
	}
	if (bMsgs.length < aMsgs.length && startsWithArray(aMsgs, bMsgs)) {
		return { diverge: false, messages: aMsgs, taken: "a" };
	}
	return { diverge: true };
}

function chooseTree(
	aVal: unknown,
	bVal: unknown,
	baseVal: unknown,
	baseKnown: boolean,
	taken: "a" | "b" | "both",
	aNewer: boolean,
): unknown {
	const aChanged = baseKnown ? !deepEqual(aVal, baseVal) : false;
	const bChanged = baseKnown ? !deepEqual(bVal, baseVal) : false;
	if (taken === "a") {
		if (baseKnown && !aChanged && bChanged) return bVal;
		return aVal;
	}
	if (taken === "b") {
		if (baseKnown && !bChanged && aChanged) return aVal;
		return bVal;
	}
	if (baseKnown) {
		if (aChanged && !bChanged) return aVal;
		if (bChanged && !aChanged) return bVal;
	}
	return aNewer ? aVal : bVal;
}

interface ExtraRecord {
	path: RecordPath;
	content: Uint8Array;
}

interface TwoResult {
	value: unknown;
	extras: ExtraRecord[];
}

function chatCopyExtra(loser: Record<string, unknown>): ExtraRecord {
	const originalId = typeof loser.id === "string" ? loser.id : "";
	const loserMsgs = Array.isArray(loser.messages) ? loser.messages : [];
	const newId = "chat_copy_" + sha256Hex(`${originalId}\n${JSON.stringify(loserMsgs)}`).slice(0, 12);
	const originalTitle = typeof loser.title === "string" ? loser.title : "";
	const title = originalTitle.endsWith(" (other computer)")
		? originalTitle
		: `${originalTitle} (other computer)`;
	const copy: Record<string, unknown> = { ...loser, id: newId, title };
	return { path: `chats/${newId}.json`, content: encodeJson(copy) };
}

function deterministicPick(a: unknown, b: unknown): unknown {
	if (deepEqual(a, b)) return a;
	const sa = JSON.stringify(a) ?? "";
	const sb = JSON.stringify(b) ?? "";
	return compareStrings(sa, sb) <= 0 ? a : b;
}

/** Side threads union by id; each thread's messages union by id, ordered by
 *  `at`. Every choice is content-determined, so the result never depends on
 *  argument or fold order. */
function mergeSideChats(aVal: unknown, bVal: unknown): unknown {
	if (aVal === undefined && bVal === undefined) return undefined;
	interface SideThreadAcc {
		id: string;
		anchor: unknown;
		createdAt: unknown;
		messages: Map<string, Record<string, unknown>>;
	}
	const threads = new Map<string, SideThreadAcc>();
	const readMessages = (thread: Record<string, unknown>): Map<string, Record<string, unknown>> => {
		const out = new Map<string, Record<string, unknown>>();
		if (!Array.isArray(thread.messages)) return out;
		for (const item of thread.messages) {
			if (isPlainObject(item) && typeof item.id === "string") out.set(item.id, item);
		}
		return out;
	};
	const addSide = (side: unknown) => {
		if (!Array.isArray(side)) return;
		for (const raw of side) {
			if (!isPlainObject(raw) || typeof raw.id !== "string") continue;
			const existing = threads.get(raw.id);
			const incoming = readMessages(raw);
			if (!existing) {
				threads.set(raw.id, { id: raw.id, anchor: raw.anchor === undefined ? null : raw.anchor, createdAt: raw.createdAt, messages: incoming });
				continue;
			}
			existing.anchor = deterministicPick(existing.anchor, raw.anchor === undefined ? null : raw.anchor);
			existing.createdAt = deterministicPick(existing.createdAt, raw.createdAt);
			for (const [id, message] of incoming) {
				const previous = existing.messages.get(id);
				existing.messages.set(id, previous === undefined ? message : (deterministicPick(previous, message) as Record<string, unknown>));
			}
		}
	};
	addSide(aVal);
	addSide(bVal);
	if (threads.size === 0) return undefined;
	return [...threads.values()]
		.map((thread) => ({
			id: thread.id,
			anchor: thread.anchor,
			createdAt: thread.createdAt,
			messages: [...thread.messages.values()].sort((x, y) => {
				const atX = typeof x.at === "string" ? x.at : "";
				const atY = typeof y.at === "string" ? y.at : "";
				// Saved in the same instant: the question comes before its answer.
				return compareStrings(atX, atY) || compareStrings(String(y.role), String(x.role)) || compareStrings(String(x.id), String(y.id));
			}),
		}))
		.sort((x, y) => {
			const cx = typeof x.createdAt === "string" ? x.createdAt : "";
			const cy = typeof y.createdAt === "string" ? y.createdAt : "";
			return compareStrings(cx, cy) || compareStrings(String(x.id), String(y.id));
		});
}

function mergeChatTwo(
	a: SideMeta,
	b: SideMeta,
	baseVal: unknown,
	baseKnown: boolean,
	ctx: Ctx,
): TwoResult {
	if (deepEqual(a.value, b.value)) return { value: a.value, extras: [] };
	if (baseKnown) {
		if (deepEqual(a.value, baseVal)) return { value: b.value, extras: [] };
		if (deepEqual(b.value, baseVal)) return { value: a.value, extras: [] };
	}
	const av = a.value;
	const bv = b.value;
	if (!isPlainObject(av) || !isPlainObject(bv)) {
		return { value: mergeValue(av, bv, baseVal, baseKnown, ctx), extras: [] };
	}
	const baseRec = baseKnown && isPlainObject(baseVal) ? baseVal : null;
	const baseMsgs = baseRec && Array.isArray(baseRec.messages) ? baseRec.messages : null;
	const aMsgs = Array.isArray(av.messages) ? av.messages : [];
	const bMsgs = Array.isArray(bv.messages) ? bv.messages : [];
	const choice = chooseMessages(aMsgs, bMsgs, baseMsgs);
	if (choice.diverge) {
		const winner = ctx.aNewer ? av : bv;
		const loser = ctx.aNewer ? bv : av;
		return { value: winner, extras: [chatCopyExtra(loser)] };
	}

	const baseKnownRec = baseRec !== null;
	const baseRest = baseRec ? withoutKeys(baseRec, SPECIAL_CHAT_KEYS) : undefined;
	const aRest = withoutKeys(av, SPECIAL_CHAT_KEYS);
	const bRest = withoutKeys(bv, SPECIAL_CHAT_KEYS);
	const restValue = mergeValue(aRest, bRest, baseRest, baseKnownRec, ctx);
	const result: Record<string, unknown> = isPlainObject(restValue) ? { ...restValue } : {};
	result.messages = choice.messages;

	const turns = unionField(av.turns, bv.turns, baseRec?.turns, baseKnownRec, turnKey, turnTime);
	if (turns !== undefined) result.turns = turns;
	const extractions = unionField(
		av.extractions,
		bv.extractions,
		baseRec?.extractions,
		baseKnownRec,
		extractionKey,
		extractionTime,
	);
	if (extractions !== undefined) result.extractions = extractions;
	const studyTime = mergeStudyTime(av.studyTime, bv.studyTime, baseRec?.studyTime, baseKnownRec);
	if (studyTime !== undefined) result.studyTime = studyTime;
	const snapshots = mergeImageSnapshots(
		av.imageSnapshots,
		bv.imageSnapshots,
		baseRec?.imageSnapshots,
		baseKnownRec,
		ctx,
	);
	if (snapshots !== undefined) result.imageSnapshots = snapshots;
	const tree = chooseTree(
		av.tree,
		bv.tree,
		baseRec?.tree,
		baseKnownRec,
		choice.taken,
		ctx.aNewer,
	);
	if (tree !== undefined) result.tree = tree;
	const sideChats = mergeSideChats(av.sideChats, bv.sideChats);
	if (sideChats !== undefined) result.sideChats = sideChats;
	return { value: result, extras: [] };
}

// ─── ledgers (rule b) ────────────────────────────────────────────────────────

const LEDGER_PATHS = new Set([
	"graph/nodes.jsonl",
	"graph/chains.jsonl",
	"graph/sessions.jsonl",
	"graph/coverage.jsonl",
]);

interface LedgerLine {
	line: string;
	at: string;
}

function ledgerLines(value: unknown): string {
	if (!isPlainObject(value)) return "";
	const createdAt = value.createdAt;
	if (typeof createdAt === "string") return createdAt;
	const foldedAt = value.foldedAt;
	return typeof foldedAt === "string" ? foldedAt : "";
}

function parseLedger(bytes: Uint8Array): { ordered: LedgerLine[]; byLine: Map<string, LedgerLine> } {
	const ordered: LedgerLine[] = [];
	const byLine = new Map<string, LedgerLine>();
	for (const line of decode(bytes).split("\n")) {
		if (line.trim() === "") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue; // torn line: skipped
		}
		if (byLine.has(line)) continue;
		const entry = { line, at: ledgerLines(parsed) };
		byLine.set(line, entry);
		ordered.push(entry);
	}
	return { ordered, byLine };
}

function mergeLedger(sides: MergeSide[], base: Uint8Array | null): MergeResult {
	// A side identical to base changes nothing; drop it. When it was the only
	// other side, the remaining side is the merge result as-is (keeps the
	// merge idempotent when a result is merged again with one of its inputs).
	if (base !== null) {
		const changed = sides.filter((side) => !bytesEqual(side.content as Uint8Array, base));
		if (changed.length > 0 && changed.length < sides.length) {
			if (changed.length === 1) {
				return { content: new Uint8Array(changed[0]!.content as Uint8Array), extra: [] };
			}
			sides = changed;
		}
	}
	const sideLines = sides.map((side) => parseLedger(side.content as Uint8Array));
	const baseParsed = base === null ? null : parseLedger(base);
	const baseByLine = baseParsed?.byLine ?? new Map<string, LedgerLine>();

	const surviving: LedgerLine[] = [];
	if (baseParsed !== null) {
		for (const entry of baseParsed.ordered) {
			if (sideLines.every((set) => set.byLine.has(entry.line))) surviving.push(entry);
		}
	}

	const newLines = new Map<string, LedgerLine>();
	for (const set of sideLines) {
		for (const entry of set.ordered) {
			if (baseByLine.has(entry.line)) continue;
			if (!newLines.has(entry.line)) newLines.set(entry.line, entry);
		}
	}
	const fresh = [...newLines.values()].sort((x, y) => {
		const byTime = compareStrings(x.at, y.at);
		return byTime !== 0 ? byTime : compareStrings(x.line, y.line);
	});

	const lines = [...surviving.map((entry) => entry.line), ...fresh.map((entry) => entry.line)];
	const text = lines.length === 0 ? "" : lines.join("\n") + "\n";
	return { content: encode(text), extra: [] };
}

// ─── raw paths (rule d) ──────────────────────────────────────────────────────

function mergeRawNewer(sides: MergeSide[]): MergeResult {
	let winner = sides[0]!;
	let winnerMeta: SideMeta = rawMeta(winner);
	for (let i = 1; i < sides.length; i++) {
		const side = sides[i]!;
		const meta = rawMeta(side);
		if (compareMetaNewer(meta, winnerMeta) > 0) {
			winner = side;
			winnerMeta = meta;
		}
	}
	return { content: winner.content === null ? null : new Uint8Array(winner.content), extra: [] };
}

function rawMeta(side: MergeSide): SideMeta {
	const bytes = side.content as Uint8Array;
	const parsed = tryParseJson(bytes);
	return {
		value: parsed.ok ? parsed.value : null,
		createdTime: side.createdTime,
		id: side.id,
		md5: md5Hex(bytes),
	};
}

// ─── JSON dispatch (chats, generic, positions) ───────────────────────────────

type TwoMerger = (
	a: SideMeta,
	b: SideMeta,
	baseVal: unknown,
	baseKnown: boolean,
	ctx: Ctx,
) => TwoResult;

function mergeJsonSides(sides: MergeSide[], base: Uint8Array | null, mergeTwo: TwoMerger): MergeResult {
	const parsedSides = sides.map((side) => {
		const parsed = tryParseJson(side.content as Uint8Array);
		return { side, parsed };
	});
	const good = parsedSides.filter(
		(entry): entry is { side: MergeSide; parsed: { ok: true; value: unknown } } => entry.parsed.ok,
	);
	if (good.length === 0) {
		// Both unparseable: the one that sorts last (sides are already sorted).
		const last = sides[sides.length - 1]!;
		return { content: new Uint8Array(last.content as Uint8Array), extra: [] };
	}
	if (good.length === 1) {
		return { content: new Uint8Array(good[0]!.side.content as Uint8Array), extra: [] };
	}

	let baseVal: unknown;
	let baseKnown = false;
	if (base !== null) {
		const parsedBase = tryParseJson(base);
		if (parsedBase.ok) {
			baseVal = parsedBase.value;
			baseKnown = true;
		}
	}

	const extras = new Map<string, Uint8Array>();
	let acc = metaFromSide(good[0]!.side, good[0]!.parsed.value);
	for (let i = 1; i < good.length; i++) {
		const entry = good[i]!;
		const other = metaFromSide(entry.side, entry.parsed.value);
		const aNewer = compareMetaNewer(acc, other) >= 0;
		const ctx: Ctx = { aNewer };
		const result = mergeTwo(acc, other, baseVal, baseKnown, ctx);
		for (const extra of result.extras) extras.set(extra.path, extra.content);
		acc = foldedMeta(result.value, acc, other, aNewer);
	}

	const content = encodeJson(acc.value);
	const extra = [...extras.entries()]
		.sort((a, b) => compareStrings(a[0], b[0]))
		.map(([path, bytes]) => ({ path, content: bytes }));
	return { content, extra };
}

function mergeGenericTwo(
	a: SideMeta,
	b: SideMeta,
	baseVal: unknown,
	baseKnown: boolean,
	ctx: Ctx,
): TwoResult {
	return { value: mergeValue(a.value, b.value, baseVal, baseKnown, ctx), extras: [] };
}

/** An item's status follows from its answers: with answers from both sides it
 *  is worked out again, and with one side's answers it is that side's. */
function settleAnswers(merged: unknown, sides: unknown[]): unknown {
	const pointsOf = (record: unknown): Record<string, unknown>[] => {
		const sections = isPlainObject(record) && Array.isArray(record.sections) ? record.sections : [];
		return sections.flatMap((section) => (isPlainObject(section) && Array.isArray(section.points) ? section.points.filter(isPlainObject) : []));
	};
	const itemsOf = (point: Record<string, unknown>): TestItem[] =>
		(Array.isArray(point.items) ? point.items : []).filter((item): item is TestItem => isPlainObject(item) && Array.isArray(item.history));
	const from = sides.map((side) => new Map(pointsOf(side).flatMap((point) => itemsOf(point).map((item) => [`${String(point.id)}\n${item.id}`, item] as const))));
	for (const point of pointsOf(merged)) {
		const items = itemsOf(point);
		if (items.length === 0 || items.length !== (point.items as unknown[]).length) continue;
		const settled = items.map((item) => {
			const versions = from.flatMap((side) => side.get(`${String(point.id)}\n${item.id}`) ?? []);
			if (versions.some((version) => version.status === item.status && version.fixedIn === item.fixedIn && deepEqual(version.history, item.history))) return item;
			const { fixedIn: _, ...rest } = item;
			let next: TestItem = { ...rest, status: "unchecked", history: [] };
			for (const attempt of item.history) next = applyResult(next, attempt.result, attempt.chatId, attempt.at);
			return next;
		});
		Object.assign(point, rollUpPoint({ ...(point as unknown as TestPoint), items: settled }));
	}
	return merged;
}

function mergeStudyRecordTwo(a: SideMeta, b: SideMeta, baseVal: unknown, baseKnown: boolean, ctx: Ctx): TwoResult {
	const { value } = mergeGenericTwo(a, b, baseVal, baseKnown, ctx);
	return { value: settleAnswers(structuredClone(value), [a.value, b.value]), extras: [] };
}

/** Folders one computer removed or nested while another used them: a folder
 *  still in use comes back, and a circle is opened at its first folder. The
 *  app refuses the whole file otherwise. */
function mergeOrganizationTwo(a: SideMeta, b: SideMeta, baseVal: unknown, baseKnown: boolean, ctx: Ctx): TwoResult {
	const newer = ctx.aNewer ? a.value : b.value;
	try {
		const sides = [newer, ctx.aNewer ? b.value : a.value].map((side) => parseSourceOrganization(structuredClone(side)));
		const state = structuredClone(mergeGenericTwo(a, b, baseVal, baseKnown, ctx).value) as SourceOrganization;
		const folders = new Map(state.folders.map((folder) => [folder.id, folder]));
		const need = (id: string | null): void => {
			if (id === null || folders.has(id)) return;
			const folder = sides.flatMap((side) => side.folders).find((known) => known.id === id);
			if (!folder) return;
			folders.set(id, structuredClone(folder));
			need(folder.parentId);
		};
		for (const folder of [...folders.values()]) need(folder.parentId);
		for (const placement of Object.values(state.placements)) need(placement.folderId);
		const inCircle = (folder: SourceFolder): boolean => {
			const seen = new Set<string>();
			for (let next = folder.parentId; next !== null && !seen.has(next); next = folders.get(next)?.parentId ?? null) {
				if (next === folder.id) return true;
				seen.add(next);
			}
			return false;
		};
		for (const id of [...folders.keys()].sort(compareStrings)) {
			const folder = folders.get(id)!;
			if (inCircle(folder)) folder.parentId = null;
		}
		state.folders = [...folders.values()];
		return { value: parseSourceOrganization(state), extras: [] };
	} catch {
		// A damaged side: the newest one the app can read.
		const readable = [newer, ctx.aNewer ? b.value : a.value].find((side) => {
			try { return Boolean(parseSourceOrganization(side)); } catch { return false; }
		});
		return { value: readable ?? newer, extras: [] };
	}
}

// ─── path routing and the entry point ────────────────────────────────────────

function isChatPath(path: string): boolean {
	return /^chats\/[^/]+\.json$/.test(path);
}

export const mergeRecord: MergeRecord = (path, sides, base) => {
	const sorted = [...sides].sort(compareSides);
	if (sorted.length === 0) return { content: null, extra: [] };
	if (sorted.every((side) => sameContent(side.content, sorted[0]!.content))) {
		const content = sorted[0]!.content;
		return { content: content === null ? null : new Uint8Array(content), extra: [] };
	}

	// Deletion vs edit: the edit wins when it differs from base (or base is
	// unknown); all live sides unchanged from base means the deletion wins.
	let live = sorted.filter((side) => side.content !== null);
	if (live.length === 0) return { content: null, extra: [] };
	if (live.length < sorted.length) {
		const editWins = base === null || live.some((side) => !bytesEqual(side.content as Uint8Array, base));
		if (!editWins) return { content: null, extra: [] };
		if (live.length === 1) {
			return { content: new Uint8Array(live[0]!.content as Uint8Array), extra: [] };
		}
	}

	if (isChatPath(path)) return mergeJsonSides(live, base, mergeChatTwo);
	if (LEDGER_PATHS.has(path)) return mergeLedger(live, base);
	if (/^(?:tests|ap)\/[^/]+\.json$/.test(path)) return mergeJsonSides(live, base, mergeStudyRecordTwo);
	if (path === "graph/source-organization.json") return mergeJsonSides(live, base, mergeOrganizationTwo);
	if (path.endsWith(".json")) return mergeJsonSides(live, base, mergeGenericTwo);
	return mergeRawNewer(live);
};

// ─── format version guard ────────────────────────────────────────────────────

const SYNCED_RECORD_VERSION = 1;

function formatVersionFor(path: string): number | null {
	if (/^chats\/[^/]+\.json$/.test(path)) return CURRENT_CHAT_VERSION;
	if (path === "graph/format.json") return CURRENT_GRAPH_FORMAT_VERSION;
	if (/^tests\/[^/]+\.json$/.test(path)) return SYNCED_RECORD_VERSION;
	if (/^ap\/[^/]+\.json$/.test(path)) return SYNCED_RECORD_VERSION;
	if (/^ap-index\/[^/]+\.json$/.test(path)) return SYNCED_RECORD_VERSION;
	if (path === "graph/source-organization.json") return SYNCED_RECORD_VERSION;
	return null;
}

export function tooNew(path: string, content: Uint8Array): boolean {
	const understood = formatVersionFor(path);
	if (understood === null) return false;
	const parsed = tryParseJson(content);
	if (!parsed.ok || !isPlainObject(parsed.value)) return false;
	const version = parsed.value.version;
	if (typeof version !== "number") return false;
	return version > understood;
}
