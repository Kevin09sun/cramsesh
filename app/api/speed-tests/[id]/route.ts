/**
 * DELETE /api/speed-tests/[id] — delete a speed-test run with its session,
 * test and downloaded files. 409 while the run's session is still working.
 * Carries the shared same-origin guard.
 */

import { deleteSpeedTestRun, sameOriginAuthorized } from "@/src/server";

export const dynamic = "force-dynamic";

export async function DELETE(
	request: Request,
	ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
	if (!sameOriginAuthorized(request)) {
		return Response.json({ error: "Speed tests require a trusted same-origin request." }, { status: 403 });
	}
	const { id } = await ctx.params;
	const outcome = await deleteSpeedTestRun(id);
	if (!outcome.ok) return Response.json({ error: outcome.error }, { status: outcome.status });
	return Response.json({ ok: true });
}
