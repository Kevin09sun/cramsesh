/** POST /api/browser/open — { url? }: start (or reuse) the owner's browser and show `url`. */
import { normalizeBrowserUrl } from "@/src/core";
import { BrowserUnavailableError, browserDriver, sameOriginAuthorized } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
	if (!sameOriginAuthorized(request)) {
		return Response.json({ error: "Opening the browser requires a trusted same-origin request." }, { status: 403 });
	}
	const body = (await request.json().catch(() => null)) as { url?: unknown } | null;
	let url: string | undefined;
	if (body?.url !== undefined) {
		const normalized = normalizeBrowserUrl(body.url);
		if (normalized === null) return Response.json({ error: "That isn't a web address starting with https:// or http://" }, { status: 400 });
		url = normalized;
	}
	try {
		await browserDriver().open(url);
	} catch (error) {
		const unavailable = error instanceof BrowserUnavailableError;
		return Response.json(
			{ error: error instanceof Error ? error.message : String(error) },
			{ status: unavailable ? 503 : 500 },
		);
	}
	return Response.json(await browserDriver().status());
}
