/** /api/browser/maps — where each class's materials live (browser agent
 *  stage 4). GET is a same-origin loopback read; POST upserts one map. */
import { parseClassMapInput } from "@/src/core";
import {
	ClassMapLimitError,
	listClassMaps,
	sameOriginAuthorized,
	sameOriginReadAuthorized,
	saveClassMap,
} from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
	if (!sameOriginReadAuthorized(request)) return Response.json({ error: "Forbidden" }, { status: 403 });
	return Response.json({ classes: listClassMaps() });
}

export async function POST(request: Request): Promise<Response> {
	if (!sameOriginAuthorized(request)) {
		return Response.json({ error: "Saving a class map requires a trusted same-origin request." }, { status: 403 });
	}
	const body = (await request.json().catch(() => null)) as unknown;
	if (body === null || typeof body !== "object" || Array.isArray(body)) {
		return Response.json({ error: "Send the class name and its pages." }, { status: 400 });
	}
	const raw = body as Record<string, unknown>;
	const id = raw.id;
	if (id !== undefined && (typeof id !== "string" || id.length > 64)) {
		return Response.json({ error: "That class id isn't valid." }, { status: 400 });
	}
	const parsed = parseClassMapInput(raw);
	if (!parsed) {
		return Response.json({ error: "A class map needs a name and at least one complete page entry." }, { status: 400 });
	}
	try {
		const saved = saveClassMap({
			...(typeof id === "string" ? { id } : {}),
			name: parsed.name,
			entries: parsed.entries,
		});
		return Response.json(saved);
	} catch (error) {
		if (error instanceof ClassMapLimitError) {
			return Response.json({ error: error.message }, { status: 400 });
		}
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
	}
}