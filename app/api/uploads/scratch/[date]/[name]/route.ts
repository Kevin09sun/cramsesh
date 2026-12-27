import { scratchPageResponse } from "@/src/server";

/** One scratch page the learner sent with an answer, for the answered card. */
export async function GET(_req: Request, { params }: { params: Promise<{ date: string; name: string }> }) {
	const { date, name } = await params;
	return scratchPageResponse(date, name);
}
