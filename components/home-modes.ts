/** The composer's four session kinds (test prep joined Teach/Practice,
 *  2026-11-10; AP joined them 2026-11-13 — the course's setup session).
 *  Shared by the home composer and the welcome guide. */
export const HOME_MODES = ["teach", "practice", "testprep", "ap"] as const;
export type HomeMode = (typeof HOME_MODES)[number];
export const HOME_MODE_LABELS: Record<HomeMode, string> = {
	teach: "Teach",
	practice: "Practice",
	testprep: "Test prep",
	ap: "AP",
};

/** Where a mode's new session starts (the sidebar's doors use the same). */
export function newSessionHref(mode: HomeMode): string {
	return mode === "teach" ? "/chat/new" : `/chat/new?mode=${mode}`;
}
