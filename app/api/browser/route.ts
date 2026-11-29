/** GET /api/browser — is Chrome available, and the owner's browser state
 *  (tabs and their addresses: same-origin, loopback-addressed reads only). */
import { browserDriver, sameOriginReadAuthorized } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
	if (!sameOriginReadAuthorized(request)) return Response.json({ error: "Forbidden" }, { status: 403 });
	return Response.json(await browserDriver().status());
}
