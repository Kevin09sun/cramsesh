/**
 * POST /api/ap/[id]/reset — the course page's "Reset progress": every topic
 * goes back to unchecked with no answers on record; units, documents and
 * past-paper scores stay. Answers 200 with the updated record, 404 for an
 * unknown course. Carries the shared same-origin guard.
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
	if (!stores.apCourseStore.get(id)) return Response.json({ error: "Unknown AP course" }, { status: 404 });
	return Response.json(stores.apCourseStore.resetProgress(id));
}
