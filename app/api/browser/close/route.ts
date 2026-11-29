/** POST /api/browser/close — close the owner's browser if it is open. */
import { browserDriver, sameOriginAuthorized } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
	if (!sameOriginAuthorized(request)) {
		return Response.json({ error: "Closing the browser requires a trusted same-origin request." }, { status: 403 });
	}
	await browserDriver().close();
	return Response.json(await browserDriver().status());
}
