import { getChat } from "@/src/server";

/** One tool result's full output, fetched when its card is opened (the record
 *  the screen loads leaves long ones out: src/core/client-record.ts). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string; messageId: string }> }) {
	const { id, messageId } = await params;
	const message = getChat(id)?.messages.find((m) => m.role === "toolResult" && m.id === messageId);
	if (message?.role !== "toolResult") return Response.json({ error: "Not found" }, { status: 404 });
	return Response.json({ output: message.details ?? null });
}
