import { sameOriginReadAuthorized, scratchPageResponse } from "@/src/server";

/** One scratch page the learner sent with an answer, for the answered card. */
export async function GET(request: Request, { params }: { params: Promise<{ date: string; name: string }> }) {
	if (!sameOriginReadAuthorized(request)) return Response.json({ error: "Forbidden" }, { status: 403 });
	const { date, name } = await params;
	return scratchPageResponse(date, name);
}
