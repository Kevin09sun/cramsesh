/** Names of sent scratch pages (browser-safe): one page is one picture in the
 *  uploads folder, saved as uploads/<YYYY-MM-DD>/scratch-page-<uuid>.png. */
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const NAME = /^scratch-page-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.png$/;

export const scratchPageName = (id: string): string => `scratch-page-${id}.png`;

export function isScratchPage(date: string, name: string): boolean {
	return DATE.test(date) && NAME.test(name);
}

/** Where the browser loads a sent page from, given its saved path. */
export function scratchPageUrl(path: string): string | null {
	const [name = "", date = ""] = path.split(/[\\/]/).reverse();
	return isScratchPage(date, name) ? `/api/uploads/scratch/${date}/${name}` : null;
}
