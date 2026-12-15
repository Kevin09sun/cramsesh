/**
 * PUT /api/speed-tests/prompt {text} — save the speed test's prompt. A
 * changed text gets the next version, so runs are only compared within one
 * version. Carries the shared same-origin guard.
 */

import { sameOriginAuthorized, saveSpeedTestPrompt } from "@/src/server";

export const dynamic = "force-dynamic";

export async function PUT(request: Request): Promise<Response> {
	if (!sameOriginAuthorized(request)) {
		return Response.json({ error: "Speed tests require a trusted same-origin request." }, { status: 403 });
	}
	const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
	if (typeof body?.text !== "string" || body.text.trim() === "") {
		return Response.json({ error: "The prompt can't be empty." }, { status: 400 });
	}
	return Response.json(saveSpeedTestPrompt(body.text));
}
