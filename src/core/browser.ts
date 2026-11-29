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
