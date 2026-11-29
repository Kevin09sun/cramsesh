/**
 * The owner's own browser (browser agent, stage 1): the settings shape for
 * the places the tutor starts from, and the one URL rule shared by the
 * settings parser, the sanitizer and the open route. Pure and browser-safe.
 */

/** A place the owner's class materials live (Canvas, Schoology, Nelson …). */
export interface StartingPlace {
	name: string;
	url: string;
}

export interface BrowserSettings {
	startingPlaces?: StartingPlace[];
}

/** What GET /api/browser answers. `available` = a Chrome was found. */
export interface BrowserStatus {
	available: boolean;
	open: boolean;
	/** The open tabs, in strip order (empty when closed). */
	tabs: BrowserTab[];
	/** Who is driving: the owner (any input in the live view) or the agent. */
	controller: BrowserController;
	/** The real Chrome window is on screen (otherwise parked off-screen). */
	windowShown: boolean;
	/** A page dialog (alert/confirm/prompt) is waiting for an answer. */
	dialog: BrowserDialog | null;
	/** Why the real window is needed right now (e.g. a passkey prompt), else null. */
	needsWindow: string | null;
	/** The browsing agent, when one is running (stage 3). */
	agent: BrowserAgentState | null;
}

export interface BrowserAgentState {
	/** The chat that started the run. */
	chatId: string;
	/** The goal the tutor gave it. */
	goal: string;
	/** One line on what it is doing now, e.g. "Opening Modules". */
	activity: string;
	/** Set when it asked the learner to do something; cleared on hand back. */
	waitingFor: string | null;
}

export type BrowserController = "owner" | "agent";

export interface BrowserTab {
	id: string;
	title: string;
	url: string;
	active: boolean;
}

export interface BrowserDialog {
	type: "alert" | "confirm" | "prompt" | "beforeunload";
	message: string;
	defaultPrompt?: string;
}

/** Owner input from the live view. x/y are fractions (0–1) of the frame. */
export type BrowserInput =
	| { kind: "mouse"; type: "down" | "up" | "move"; x: number; y: number; button: "left" | "middle" | "right" | "none"; clickCount: number; modifiers: number }
	| { kind: "wheel"; x: number; y: number; deltaX: number; deltaY: number; modifiers: number }
	| { kind: "key"; type: "down" | "up"; key: string; code: string; text?: string; modifiers: number }
	| { kind: "text"; text: string };

/** Strict parse of an input event from the network; null when malformed. */
export function parseBrowserInput(raw: unknown): BrowserInput | null {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	const frac = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
	const mods = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 15;
	const str = (v: unknown, max: number) => typeof v === "string" && v.length <= max;
	switch (r.kind) {
		case "mouse":
			if (!["down", "up", "move"].includes(r.type as string) || !frac(r.x) || !frac(r.y)) return null;
			if (!["left", "middle", "right", "none"].includes(r.button as string) || !mods(r.modifiers)) return null;
			if (typeof r.clickCount !== "number" || !Number.isInteger(r.clickCount) || r.clickCount < 0 || r.clickCount > 3) return null;
			return { kind: "mouse", type: r.type as "down", x: r.x as number, y: r.y as number, button: r.button as "left", clickCount: r.clickCount, modifiers: r.modifiers as number };
		case "wheel": {
			const delta = (v: unknown) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 10_000;
			if (!frac(r.x) || !frac(r.y) || !delta(r.deltaX) || !delta(r.deltaY) || !mods(r.modifiers)) return null;
			return { kind: "wheel", x: r.x as number, y: r.y as number, deltaX: r.deltaX as number, deltaY: r.deltaY as number, modifiers: r.modifiers as number };
		}
		case "key":
			if (!["down", "up"].includes(r.type as string) || !str(r.key, 32) || !str(r.code, 32) || !mods(r.modifiers)) return null;
			if (r.text !== undefined && !str(r.text, 4)) return null;
			return { kind: "key", type: r.type as "down", key: r.key as string, code: r.code as string, ...(r.text !== undefined ? { text: r.text as string } : {}), modifiers: r.modifiers as number };
		case "text":
			if (!str(r.text, 2000) || (r.text as string).length === 0) return null;
			return { kind: "text", text: r.text as string };
		default:
			return null;
	}
}

export const STARTING_PLACES_MAX = 20;
export const STARTING_PLACE_NAME_MAX = 60;
export const BROWSER_URL_MAX = 2048;

/** An http(s) URL with no embedded credentials, normalized; else null. */
export function normalizeBrowserUrl(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const text = raw.trim();
	if (text.length === 0 || text.length > BROWSER_URL_MAX) return null;
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return null;
	if (url.username || url.password) return null;
	return url.href;
}

/** A starting place's name: trimmed, 1–60 characters; else null. */
export function normalizeStartingPlaceName(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const name = raw.trim();
	return name.length > 0 && name.length <= STARTING_PLACE_NAME_MAX ? name : null;
}

/** Lenient read of a stored section: invalid entries are dropped. */
export function sanitizeBrowserSettings(raw: unknown): BrowserSettings {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
	const places = (raw as Record<string, unknown>).startingPlaces;
	if (!Array.isArray(places)) return {};
	const out: StartingPlace[] = [];
	for (const entry of places) {
		if (out.length >= STARTING_PLACES_MAX) break;
		if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
		const name = normalizeStartingPlaceName((entry as Record<string, unknown>).name);
		const url = normalizeBrowserUrl((entry as Record<string, unknown>).url);
		if (name !== null && url !== null) out.push({ name, url });
	}
	return { startingPlaces: out };
}

// ─── Class maps (browser agent stage 4) ─────────────────────────────────────

/** One place a class's materials live. */
export interface ClassMapEntry {
	/** The site, e.g. "Canvas", "Google Classroom", "Nelson". */
	site: string;
	/** The account it's signed in with, when known (e.g. a school Google address). */
	account?: string;
	/** The page that matters (http/https). */
	page: string;
	/** What is there, e.g. "Modules → Unit 4", "posted worksheets". */
	what: string;
}

/** Where one class's materials live, as confirmed by the learner. */
export interface ClassMap {
	id: string;
	/** The class's name, e.g. "Chem P3". */
	name: string;
	entries: ClassMapEntry[];
	updatedAt: string;
}

export const CLASS_MAP_ENTRIES_MAX = 12;
export const CLASS_MAP_TEXT_MAX = 200;

/** Strict parse of a proposed/edited map body; null when malformed. */
export function parseClassMapInput(raw: unknown): { name: string; entries: ClassMapEntry[] } | null {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	const text = (v: unknown, required: boolean): string | null | undefined => {
		if (v === undefined || v === null || v === "") return required ? null : undefined;
		if (typeof v !== "string") return null;
		const t = v.trim().replace(/\s+/g, " ");
		if (t.length === 0) return required ? null : undefined;
		return t.length <= CLASS_MAP_TEXT_MAX ? t : null;
	};
	const name = text(r.name, true);
	if (!name) return null;
	if (!Array.isArray(r.entries) || r.entries.length === 0 || r.entries.length > CLASS_MAP_ENTRIES_MAX) return null;
	const entries: ClassMapEntry[] = [];
	for (const e of r.entries) {
		if (e === null || typeof e !== "object" || Array.isArray(e)) return null;
		const x = e as Record<string, unknown>;
		const site = text(x.site, true);
		const what = text(x.what, true);
		const account = text(x.account, false);
		const page = normalizeBrowserUrl(x.page);
		if (!site || !what || page === null || account === null) return null;
		entries.push({ site, ...(account ? { account } : {}), page, what });
	}
	return { name, entries };
}
