/** One line being typed, with a cursor that can go inside stacked fractions,
 *  exponents and roots. */

import { cloneRow, SLOTS, type Node, type Row, type Template, type TemplateKind } from "./parse.ts";

export interface Step { at: number; slot: number }
const isTemplate = (node: Node | undefined): node is Template => typeof node === "object" && node.t !== "grid";
const partOfNumber = (node: Node | undefined) => typeof node === "string" && /^([\d.A-Zθπ]|Ans)$/.test(node);
export const blank = (kind: TemplateKind): Template => ({ t: kind, s: Array.from({ length: SLOTS[kind] }, (): Row => []) });

export class LineEditor {
	row: Row;
	path: Step[] = [];
	i: number;
	/** INS: new keys push the rest along instead of typing over it. */
	insert = false;

	constructor(row: Row = []) { this.row = cloneRow(row); this.i = this.row.length; }

	/** The row the cursor is in. */
	get here(): Row {
		let row = this.row;
		for (const { at, slot } of this.path) row = (row[at] as Template).s[slot]!;
		return row;
	}
	get empty() { return this.row.length === 0; }
	set(row: Row): void { this.row = cloneRow(row); this.path = []; this.i = this.row.length; this.insert = false; }
	clear(): void { this.set([]); }

	put(nodes: Row): void {
		for (const node of cloneRow(nodes)) {
			const row = this.here;
			const over = !this.insert && this.i < row.length && !isTemplate(row[this.i]);
			if (isTemplate(node) && node.t === "frac" && node.s.every((s) => s.length === 0)) {
				// "3" then n/d puts the 3 on top.
				let from = this.i;
				while (from > 0 && partOfNumber(row[from - 1])) from--;
				if (from < this.i) {
					node.s[0] = row.splice(from, this.i - from);
					row.splice(from, 0, node);
					this.path.push({ at: from, slot: 1 });
					this.i = 0;
					continue;
				}
			}
			row.splice(this.i, over && !isTemplate(node) ? 1 : 0, node);
			const open = isTemplate(node) ? node.s.findIndex((s) => s.length === 0) : -1;
			if (open >= 0) { this.path.push({ at: this.i, slot: open }); this.i = 0; } else this.i++;
		}
	}

	left(): boolean {
		if (this.i > 0) {
			const before = this.here[this.i - 1];
			if (isTemplate(before)) { this.enter(this.i - 1, before.s.length - 1, true); return true; }
			this.i--;
			return true;
		}
		const up = this.path.pop();
		if (!up) return false;
		if (up.slot > 0) this.enter(up.at, up.slot - 1, true);
		else this.i = up.at;
		return true;
	}
	right(): boolean {
		const row = this.here;
		if (this.i < row.length) {
			const node = row[this.i];
			if (isTemplate(node)) this.enter(this.i, 0, false); else this.i++;
			return true;
		}
		const up = this.path.pop();
		if (!up) return false;
		const parent = this.here[up.at] as Template;
		if (up.slot + 1 < parent.s.length) this.enter(up.at, up.slot + 1, false);
		else this.i = up.at + 1;
		return true;
	}
	private enter(at: number, slot: number, end: boolean): void {
		this.path.push({ at, slot });
		this.i = end ? this.here.length : 0;
	}
	/** Up and down move between the parts of a fraction, sum or integral. */
	vertical(by: 1 | -1): boolean {
		const up = this.path.at(-1);
		if (!up) return false;
		this.path.pop();
		const parent = this.here[up.at] as Template;
		const order: Partial<Record<TemplateKind, number[]>> = { frac: [0, 1], mixed: [1, 2], fnint: [1, 0], sum: [2, 1] };
		const slots = order[parent.t] ?? [];
		const next = slots[slots.indexOf(up.slot) + by];
		if (slots.includes(up.slot) && next !== undefined) { this.enter(up.at, next, true); return true; }
		// Down out of an exponent, up out of a bottom row: back beside it.
		if (parent.t === "pow" && by === 1) { this.i = up.at + 1; return true; }
		this.path.push(up);
		return this.path.length > 1 ? this.climb(by) : false;
	}
	private climb(by: 1 | -1): boolean {
		const kept = this.path.pop()!, i = this.i;
		if (this.vertical(by)) return true;
		this.path.push(kept);
		this.i = i;
		return false;
	}
	home(): void { this.path = []; this.i = 0; }
	end(): void { this.path = []; this.i = this.row.length; }
	placeAt(path: Step[], i: number): void { this.path = path; this.i = Math.min(i, this.here.length); }

	/** DEL: the key under the cursor, or the last one at the end of a line. */
	del(): void {
		const row = this.here;
		if (this.i < row.length) row.splice(this.i, 1);
		else this.backspace();
	}
	backspace(): void {
		if (this.i > 0) { this.here.splice(--this.i, 1); return; }
		const up = this.path.pop();
		if (!up) return;
		// Backing out of a template unwraps it, so nothing typed is lost.
		const inside = (this.here[up.at] as Template).s;
		const before = inside.slice(0, up.slot).flat().length;
		this.here.splice(up.at, 1, ...inside.flat());
		this.i = up.at + before;
	}
}
