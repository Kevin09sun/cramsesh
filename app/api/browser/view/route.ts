/**
 * GET /api/browser/view — the live picture of the owner's browser as an
 * MJPEG stream (multipart/x-mixed-replace), shown by the panel's <img>.
 * Same-origin only: the frames show the owner's signed-in pages. Slow
 * readers get the newest frame, never a backlog.
 */
import { browserDriver, sameOriginReadAuthorized } from "@/src/server";

export const dynamic = "force-dynamic";

const BOUNDARY = "lhframe";

export async function GET(request: Request): Promise<Response> {
	if (!sameOriginReadAuthorized(request)) return new Response("Forbidden", { status: 403 });
	const driver = browserDriver();
	if (!(await driver.status()).open) return new Response("The browser is closed.", { status: 409 });
	const encoder = new TextEncoder();
	let stop: (() => void) | null = null;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			// Each part ENDS with the next boundary: a browser shows a part only
			// once it sees the boundary after it, and a still page sends just one
			// frame — trailing boundaries make every frame show at once.
			controller.enqueue(encoder.encode(`--${BOUNDARY}\r\n`));
			const unsubscribe = driver.subscribeFrames((frame) => {
				// Backpressure: drop this frame rather than queue stale ones.
				if ((controller.desiredSize ?? 1) <= 0) return;
				controller.enqueue(encoder.encode(`Content-Type: image/jpeg\r\nContent-Length: ${frame.jpeg.length}\r\n\r\n`));
				controller.enqueue(new Uint8Array(frame.jpeg));
				controller.enqueue(encoder.encode(`\r\n--${BOUNDARY}\r\n`));
			});
			const onAbort = () => {
				stop?.();
				try { controller.close(); } catch { /* already closed */ }
			};
			stop = () => {
				unsubscribe();
				request.signal.removeEventListener("abort", onAbort);
				stop = null;
			};
			request.signal.addEventListener("abort", onAbort);
		},
		cancel() {
			stop?.();
		},
	}, { highWaterMark: 4 });
	return new Response(stream, {
		headers: {
			"Content-Type": `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
			"Cache-Control": "no-store, no-transform",
			"X-Accel-Buffering": "no",
		},
	});
}
