/**
 * Free-tier models: Gemini models that Google's API serves at no charge on a
 * key without billing (Google AI Studio pricing page, "Free of charge").
 * Pi's catalog carries paid rates for them, so this hand-kept list is the one
 * place that says "free"; tests/free-tier.test.ts checks every id still exists
 * in Pi's Google catalog. Browser-safe.
 */

import type { ModelSlotName } from "./settings.ts";

/** Where a student gets a free Gemini key (opens in the real browser). */
export const GEMINI_FREE_KEY_URL = "https://aistudio.google.com/apikey";

/** The provider whose key "Start free" asks for. */
export const FREE_TIER_PROVIDER = "google";

const GEMINI_FREE_TIER_IDS: ReadonlySet<string> = new Set([
	"gemini-3.8-flash",
	"gemini-3.6-flash",
	"gemini-3.5-flash-lite",
	"gemini-3.1-flash-lite",
	"gemini-3-flash-preview",
]);

export const FREE_TIER_MODEL_IDS: readonly string[] = [...GEMINI_FREE_TIER_IDS];

export function isFreeTierModel(provider: string, id: string): boolean {
	return provider === FREE_TIER_PROVIDER && GEMINI_FREE_TIER_IDS.has(id);
}

/** A qualified "provider:id" model string (saved turns) on a free-tier model. */
export function isFreeTierQualified(model: string): boolean {
	const colon = model.indexOf(":");
	return colon > 0 && isFreeTierModel(model.slice(0, colon), model.slice(colon + 1));
}

/** The free model suggested for each slot. The student still picks it. */
export const FREE_TIER_SUGGESTIONS: Readonly<Record<ModelSlotName, string>> = {
	strong: "gemini-3.6-flash",
	cheap: "gemini-3.5-flash-lite",
	vision: "gemini-3.6-flash",
};

export function isFreeTierSuggestion(slot: ModelSlotName, provider: string, id: string): boolean {
	return provider === FREE_TIER_PROVIDER && FREE_TIER_SUGGESTIONS[slot] === id;
}

/** Shown on every Gemini rate-limit failure, in place of Google's raw error. */
export const GEMINI_LIMIT_MESSAGE =
	"Gemini's free limit was reached. Wait a minute and try again. If it keeps happening, today's free allowance is used up: try again tomorrow, or pick another model in Settings → Agent → Models.";

/** Shown when Google turns requests away for load ("high demand", 503). */
export const GEMINI_BUSY_MESSAGE =
	"This Gemini model is overloaded right now. Try again in a minute, or pick another model in Settings → Agent → Models.";

/** The plain message for a Google failure a student can act on, or null to
 *  keep the provider's own text. */
export function geminiErrorMessage(message: string): string | null {
	if (/\b429\b|RESOURCE_EXHAUSTED/i.test(message)) return GEMINI_LIMIT_MESSAGE;
	if (/\b503\b|UNAVAILABLE|high demand/i.test(message)) return GEMINI_BUSY_MESSAGE;
	return null;
}
