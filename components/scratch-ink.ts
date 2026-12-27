/**
 * Scratch paper ink: the strokes of one handwritten page, as plain data and
 * pure functions. The pad (components/scratch-pad.tsx) owns the screen; this
 * file owns the shape of a stroke, how it is painted, erased, kept on this
 * device and turned into the picture that goes with an answer.
 */

export type InkColor = "ink" | "red";

/** One stroke. `p` is flat (x, y, x, y, …) in page pixels: a page is saved
 *  on every stroke, and pairs would double what is written. */
export interface Stroke {
	c: InkColor;
	p: number[];
}

export interface ScratchPage {
	/** The problem this page belongs to. */
	key: string;
	strokes: Stroke[];
	/** The learner chose to send the page with the answer. */
	send: boolean;
}

export interface InkBounds {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

/** What painting needs from a 2D context (a canvas, or a test's recorder). */
export type InkContext = Pick<
	CanvasRenderingContext2D,
	"beginPath" | "moveTo" | "lineTo" | "quadraticCurveTo" | "arc" | "fill" | "stroke"
> & {
	lineWidth: number;
	lineCap: CanvasLineCap;
	lineJoin: CanvasLineJoin;
	strokeStyle: string | CanvasGradient | CanvasPattern;
	fillStyle: string | CanvasGradient | CanvasPattern;
};

const PEN_WIDTH = 2.8;
const ERASER_RADIUS = 12;

export const roundInk = (n: number): number => Math.round(n * 10) / 10;

// ─── painting ───────────────────────────────────────────────────────────────

/** Paint the curve around point `i` (needs its two neighbours) and return the
 *  pen's new width: a quick stroke thins, a slow one swells, like real ink. */
export function paintSegment(ctx: InkContext, p: readonly number[], i: number, width: number): number {
	const ax = p[2 * i - 2]!, ay = p[2 * i - 1]!, bx = p[2 * i]!, by = p[2 * i + 1]!, cx = p[2 * i + 2]!, cy = p[2 * i + 3]!;
	const speed = Math.hypot(bx - ax, by - ay);
	const next = width + (Math.max(1.7, 3.5 - speed * 0.11) - width) * 0.3;
	ctx.lineWidth = next;
	ctx.beginPath();
	if (i === 1) {
		ctx.moveTo(ax, ay);
		ctx.lineTo((ax + bx) / 2, (ay + by) / 2);
	} else ctx.moveTo((ax + bx) / 2, (ay + by) / 2);
	ctx.quadraticCurveTo(bx, by, (bx + cx) / 2, (by + cy) / 2);
	ctx.stroke();
	return next;
}

/** The last half-segment, from the final midpoint to where the pen lifted. A
 *  tap leaves a dot, so an i, a decimal point and a "·" all survive. */
export function paintEnd(ctx: InkContext, p: readonly number[], width: number): void {
	const n = p.length / 2;
	const x = p[2 * n - 2]!, y = p[2 * n - 1]!;
	ctx.beginPath();
	if (n === 1) {
		ctx.arc(x, y, 1.8, 0, Math.PI * 2);
		ctx.fill();
		return;
	}
	const ax = p[2 * n - 4]!, ay = p[2 * n - 3]!;
	ctx.lineWidth = width;
	if (n === 2) ctx.moveTo(ax, ay);
	else ctx.moveTo((ax + x) / 2, (ay + y) / 2);
	ctx.lineTo(x, y);
	ctx.stroke();
}

export function startStroke(ctx: InkContext, color: string): number {
	ctx.strokeStyle = color;
	ctx.fillStyle = color;
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	return PEN_WIDTH;
}

export function paintStroke(ctx: InkContext, stroke: Stroke, color: string): void {
	let width = startStroke(ctx, color);
	for (let i = 1; i < stroke.p.length / 2 - 1; i++) width = paintSegment(ctx, stroke.p, i, width);
	paintEnd(ctx, stroke.p, width);
}

// ─── geometry ───────────────────────────────────────────────────────────────

const boundsCache = new WeakMap<Stroke, InkBounds>();

/** A finished stroke never changes, so its box is worked out once. */
export function strokeBounds(stroke: Stroke): InkBounds {
	const known = boundsCache.get(stroke);
	if (known) return known;
	const b = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
	for (let i = 0; i < stroke.p.length; i += 2) {
		b.left = Math.min(b.left, stroke.p[i]!);
		b.right = Math.max(b.right, stroke.p[i]!);
		b.top = Math.min(b.top, stroke.p[i + 1]!);
		b.bottom = Math.max(b.bottom, stroke.p[i + 1]!);
	}
	boundsCache.set(stroke, b);
	return b;
}

export function pageBounds(strokes: readonly Stroke[]): InkBounds | null {
	if (strokes.length === 0) return null;
	const b = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
	for (const stroke of strokes) {
		const s = strokeBounds(stroke);
		b.left = Math.min(b.left, s.left);
		b.right = Math.max(b.right, s.right);
		b.top = Math.min(b.top, s.top);
		b.bottom = Math.max(b.bottom, s.bottom);
	}
	return b;
}

function distanceToSegment(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
	const dx = bx - ax, dy = by - ay;
	const length = dx * dx + dy * dy;
	const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / length));
	return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}

/** The strokes left after the eraser touches (x, y): it lifts whole strokes.
 *  Returns the SAME array when nothing was touched. Distance is to the line,
 *  not its points: a fast stroke's points lie far apart. */
export function eraseAt(strokes: Stroke[], x: number, y: number, radius = ERASER_RADIUS): Stroke[] {
	const kept = strokes.filter((stroke) => {
		const b = strokeBounds(stroke);
		if (x < b.left - radius || x > b.right + radius || y < b.top - radius || y > b.bottom + radius) return true;
		const p = stroke.p;
		if (p.length === 2) return Math.hypot(x - p[0]!, y - p[1]!) > radius;
		for (let i = 2; i < p.length; i += 2) {
			if (distanceToSegment(x, y, p[i - 2]!, p[i - 1]!, p[i]!, p[i + 1]!) <= radius) return false;
		}
		return true;
	});
	return kept.length === strokes.length ? strokes : kept;
}

/** How far down the paper may scroll: to a fresh screen just below the ink. */
export function maxScroll(strokes: readonly Stroke[], viewHeight: number): number {
	const bottom = pageBounds(strokes)?.bottom ?? 0;
	return Math.max(0, bottom - viewHeight * 0.25);
}

// ─── this device's copy ─────────────────────────────────────────────────────

const pageStorageKey = (chatId: string) => `lh:scratch:${chatId}`;
type PageStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const validStroke = (value: unknown): value is Stroke => {
	const s = value as Partial<Stroke> | null;
	return typeof s === "object" && s !== null && (s.c === "ink" || s.c === "red") && Array.isArray(s.p) &&
		s.p.length >= 2 && s.p.length % 2 === 0 && s.p.every((n) => typeof n === "number" && Number.isFinite(n));
};

/** The page saved for this problem, or null. One page is kept per chat, so
 *  another problem's page is never shown and is replaced by the next save. */
export function loadPage(storage: PageStorage, chatId: string, key: string): ScratchPage | null {
	try {
		const saved = JSON.parse(storage.getItem(pageStorageKey(chatId)) ?? "null") as Partial<ScratchPage> | null;
		if (saved?.key !== key || !Array.isArray(saved.strokes)) return null;
		return { key, strokes: saved.strokes.filter(validStroke), send: saved.send === true };
	} catch {
		return null;
	}
}

export function savePage(storage: PageStorage, chatId: string, page: ScratchPage): void {
	try {
		if (page.strokes.length === 0) storage.removeItem(pageStorageKey(chatId));
		else storage.setItem(pageStorageKey(chatId), JSON.stringify(page));
	} catch {
		/* Storage full or blocked: the page still works until it is closed. */
	}
}

export function deletePage(storage: PageStorage, chatId: string): void {
	try {
		storage.removeItem(pageStorageKey(chatId));
	} catch {
		/* Storage blocked: nothing was saved either. */
	}
}

// ─── the picture that goes with an answer ───────────────────────────────────

const PICTURE_MARGIN = 24;
/** iPhones refuse a canvas over about 16 million pixels. */
const PICTURE_MAX_PIXELS = 12_000_000;

/** The picture's crop (all of the ink, on or off screen) and its scale. */
export function pictureFrame(strokes: readonly Stroke[]): { left: number; top: number; width: number; height: number; scale: number } | null {
	const b = pageBounds(strokes);
	if (!b) return null;
	const width = Math.ceil(b.right - b.left + 2 * PICTURE_MARGIN);
	const height = Math.ceil(b.bottom - b.top + 2 * PICTURE_MARGIN);
	return {
		left: b.left - PICTURE_MARGIN,
		top: b.top - PICTURE_MARGIN,
		width,
		height,
		scale: Math.min(2, Math.sqrt(PICTURE_MAX_PIXELS / (width * height))),
	};
}

/** Always dark ink on light paper, whatever the app's theme: it is the
 *  easiest to read, for the tutor and on the answered card. */
const PICTURE_COLORS: Record<InkColor, string> = { ink: "#1f3a5f", red: "#c2452d" };

export async function pagePicture(strokes: readonly Stroke[]): Promise<Blob> {
	const frame = pictureFrame(strokes);
	const canvas = document.createElement("canvas");
	const ctx = canvas.getContext("2d");
	if (!frame || !ctx) throw new Error("The page could not be drawn.");
	canvas.width = Math.round(frame.width * frame.scale);
	canvas.height = Math.round(frame.height * frame.scale);
	ctx.fillStyle = "#fffcf4";
	ctx.fillRect(0, 0, canvas.width, canvas.height);
	ctx.scale(frame.scale, frame.scale);
	ctx.translate(-frame.left, -frame.top);
	for (const stroke of strokes) paintStroke(ctx, stroke, PICTURE_COLORS[stroke.c]);
	return new Promise((resolve, reject) => {
		canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The page could not be drawn."))), "image/png");
	});
}
