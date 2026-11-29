/** DELETE /api/browser/maps/[id] — forget one class map (browser agent
 *  stage 4). Same-origin only; 404 when the id is unknown. */
import { deleteClassMap, sameOriginAuthorized } from "@/src/server";

export const dynamic = "force-dynamic";

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
	if (!sameOriginAuthorized(request)) {
		return Response.json({ error: "Deleting a class map requires a trusted same-origin request." }, { status: 403 });
	}
	const { id } = await params;
	if (!deleteClassMap(id)) return Response.json({ error: "No such class map." }, { status: 404 });
	return Response.json({ ok: true });
}