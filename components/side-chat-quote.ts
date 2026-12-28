/** Turning selected lesson text into a quote. Maths is drawn twice in the page
 *  (for eyes and for screen readers), so plain selected text comes out doubled;
 *  each formula is replaced by the source it was written in. */

const BLOCKS = "p,li,h1,h2,h3,h4,h5,h6,tr,pre,blockquote,div";

export function fragmentText(root: ParentNode & Node): string {
	const doc = root.ownerDocument!;
	for (const math of [...root.querySelectorAll(".katex")]) {
		const source = math.querySelector("annotation")?.textContent;
		if (!source) continue;
		math.replaceWith(doc.createTextNode(math.closest(".katex-display") ? `\n$$\n${source}\n$$\n` : `$${source}$`));
	}
	for (const control of [...root.querySelectorAll("button,svg,style,script")]) control.remove();
	for (const block of [...root.querySelectorAll(BLOCKS)]) block.append(doc.createTextNode("\n"));
	for (const cell of [...root.querySelectorAll("td,th")]) cell.append(doc.createTextNode(" "));
	return (root.textContent ?? "").replace(/[ \t]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function elementOf(node: Node): Element | null {
	return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

const WORD = /[\p{L}\p{N}'’]/u;

/** Grow a cut to the ends of the words it falls in. */
export function wordEdges(before: string, from: number, after: string, to: number): [number, number] {
	if (WORD.test(before[from] ?? "")) while (from > 0 && WORD.test(before[from - 1]!)) from--;
	if (WORD.test(after[to - 1] ?? "")) while (to < after.length && WORD.test(after[to]!)) to++;
	return [from, to];
}

export function rangeQuote(range: Range): string {
	const whole = range.cloneRange();
	const text = (node: Node) => (node.nodeType === 3 ? node.textContent ?? "" : "");
	const [start, end] = wordEdges(text(range.startContainer), range.startOffset, text(range.endContainer), range.endOffset);
	whole.setStart(range.startContainer, start);
	whole.setEnd(range.endContainer, end);
	// Half a formula has no source of its own: take all of it.
	const from = elementOf(whole.startContainer)?.closest(".katex");
	const to = elementOf(whole.endContainer)?.closest(".katex");
	if (from) whole.setStartBefore(from);
	if (to) whole.setEndAfter(to);
	const holder = document.createElement("div");
	holder.append(whole.cloneContents());
	return fragmentText(holder);
}
