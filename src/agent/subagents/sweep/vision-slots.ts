/**
 * THE SHARED VISION SLOT POOL: one process-wide bound on picture descriptions
 * in flight. Every file, slide, PDF page and document picture being read
 * draws from it — the sweep, the browse prefetch and a re-sweep alike — so
 * several picture-heavy files can be described side by side instead of four
 * pictures per file at a time, while the provider still sees a bounded burst.
 *
 * FIFO; abort-aware: a caller that aborts while queued leaves a dead ticket
 * and the permit handoff skips it (the same discipline as
 * bg-llm-semaphore.ts, so a handed-off permit is not counted twice).
 */

/** Pictures described at once, process-wide. The old per-document bound was
 *  4; a 15-picture Word file took a minute because of it. Twelve keeps a
 *  single file from flooding the provider while letting a folder of picture
 *  files make progress together. */
export const VISION_SLOTS = 12;

export interface VisionSlotState {
	active: number;
	queue: { resolve: () => void; dead: boolean }[];
}

interface VisionSlotGlobal {
	__lhVisionSlots?: VisionSlotState;
}

/** The process's single vision pool (globalThis, like the background-LLM
 *  pool: Next dev compiles each route entry as its own module instance, and
 *  one process must mean one truth). */
export function visionSlots(): VisionSlotState {
	const g = globalThis as typeof globalThis & VisionSlotGlobal;
	return (g.__lhVisionSlots ??= { active: 0, queue: [] });
}

/** Run `describe` under one permit of the shared vision pool. */
export async function withVisionSlot<T>(signal: AbortSignal | undefined, describe: () => Promise<T>): Promise<T> {
	const slots = visionSlots();
	let freshTake = true;
	if (slots.active >= VISION_SLOTS) {
		freshTake = false;
		await new Promise<void>((resolve, reject) => {
			const ticket = { resolve, dead: false };
			slots.queue.push(ticket);
			if (!signal) return;
			const die = (): void => {
				ticket.dead = true;
				const error = new Error("vision description aborted while queued for a slot");
				error.name = "AbortError";
				reject(error);
			};
			if (signal.aborted) die();
			else signal.addEventListener("abort", die, { once: true });
		});
	}
	if (freshTake) slots.active++;
	try {
		return await describe();
	} finally {
		for (;;) {
			const next = slots.queue.shift();
			if (!next) {
				slots.active--;
				break;
			}
			if (next.dead) continue;
			next.resolve();
			break;
		}
	}
}