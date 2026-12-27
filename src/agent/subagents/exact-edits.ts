/** Exact text replacements for the demo builder and the figure maker: a fix
 *  costs the changed lines, not a rewrite of the whole document. */

export interface ExactEdit {
	old_text: string;
	new_text: string;
}

/** Applies every edit in order, or none: a miss or an ambiguous match
 *  reports which edit failed and leaves the document as it was. */
export function applyExactEdits(text: string, edits: readonly ExactEdit[]): { ok: true; text: string } | { ok: false; error: string } {
	let next = text;
	for (const [index, { old_text, new_text }] of edits.entries()) {
		const found = old_text ? next.split(old_text).length - 1 : 0;
		if (found !== 1) {
			const problem = found === 0
				? `old_text not found. Closest line for reference:\n${snippetAround(next, old_text)}`
				: `old_text appears ${found} times — it must match EXACTLY ONCE. Include more surrounding context to make it unique.`;
			return { ok: false, error: `edit ${index + 1} of ${edits.length}: ${problem}\nNo edit was applied.` };
		}
		next = next.replace(old_text, () => new_text);
	}
	return { ok: true, text: next };
}

/** A 3-line numbered context window around the closest fuzzy match for a
 *  failed edit — enough for the model to see what went wrong and retry
 *  (the pi svg_tools snippetAround semantics). */
function snippetAround(text: string, target: string): string {
	const words = target.trim().split(/\s+/).filter(Boolean);
	if (words.length === 0) return "(empty old_text)";
	const lines = text.split("\n");
	let bestAt = -1;
	let bestScore = -1;
	for (let i = 0; i < lines.length; i++) {
		const score = words.filter((w) => lines[i]!.includes(w)).length;
		if (score > bestScore) {
			bestScore = score;
			bestAt = i;
		}
	}
	if (bestAt < 0) return "(no similar line found)";
	const from = Math.max(0, bestAt - 1);
	const to = Math.min(lines.length, bestAt + 2);
	return lines
		.slice(from, to)
		.map((line, idx) => `${from + idx + 1} | ${line}`)
		.join("\n");
}
