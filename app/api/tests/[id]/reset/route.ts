/**
 * POST /api/tests/[id]/reset — the readiness page's "Reset progress": every
 * item goes back to unchecked with no answers on record; the plan, folder,
 * sweep and cheat sheet stay. Answers 200 with the updated record, 404 for
 * an unknown test. Carries the shared same-origin guard.
 */

import { sameOriginAuthorized, stores } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(
	request: Request,
	ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
	if (!sameOriginAuthorized(request)) {
		return Response.json({ error: "Progress changes require a trusted same-origin request." }, { status: 403 });
	}
	const { id } = await ctx.params;
	if (!stores.testStore.get(id)) return Response.json({ error: "Unknown test" }, { status: 404 });
	return Response.json(stores.testStore.resetProgress(id));
}
