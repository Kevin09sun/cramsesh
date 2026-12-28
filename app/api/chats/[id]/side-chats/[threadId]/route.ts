/**
 * One durable side conversation. GET attaches to its current answer (also
 * after reload). Closing never deletes it.
 */
import { sideChats } from "@/src/server";

export async function GET(_req: Request, ctx: { params: Promise<{ id: string; threadId: string }> }): Promise<Response> {
	const { id, threadId } = await ctx.params;
	return sideChats.watch(id, threadId);
}
