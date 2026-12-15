/**
 * POST /api/speed-tests {chatId} — register a just-created test prep session
 * as a speed-test run, before its prompt is sent (the speed test page
 * creates the session through POST /api/chats first). 409 while another run
 * is still going. Carries the shared same-origin guard.
 */

import { registerSpeedTestRun, sameOriginAuthorized } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
	if (!sameOriginAuthorized(request)) {
		return Response.json({ error: "Speed tests require a trusted same-origin request." }, { status: 403 });
	}
	const body = (await request.json().catch(() => null)) as { chatId?: unknown } | null;
	if (typeof body?.chatId !== "string") return Response.json({ error: "chatId is required." }, { status: 400 });
	const outcome = await registerSpeedTestRun(body.chatId);
	if (!outcome.ok) return Response.json({ error: outcome.error }, { status: outcome.status });
	return Response.json(outcome.run);
}
