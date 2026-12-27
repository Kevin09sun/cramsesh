/**
 * Sync between the learner's computers (src/server/sync.ts).
 * GET: the state Settings shows. POST { action }: sign in or out, sync now.
 * Both only for the computer itself: the sign-in answers to it, not to a phone
 * looking in through Tailscale.
 */
import { loopbackHostAuthorized, sameOriginAuthorized, syncAct, syncStatus } from "@/src/server";
import type { SyncAction } from "@/src/core";

export const dynamic = "force-dynamic";

const ACTIONS: readonly SyncAction[] = ["sign-in", "cancel", "sign-out", "sync"];
const headers = { "Cache-Control": "no-store" };

export function GET(request: Request) {
	return Response.json(loopbackHostAuthorized(request) ? syncStatus() : { state: "unavailable" }, { headers });
}

export async function POST(request: Request) {
	if (!sameOriginAuthorized(request) || !loopbackHostAuthorized(request)) return Response.json({ error: "Open Cramsesh on this computer to change sync." }, { status: 403, headers });
	const body = await request.json().catch(() => null) as { action?: unknown } | null;
	const action = ACTIONS.find((known) => known === body?.action);
	if (!action) return Response.json({ error: "Unknown sync action." }, { status: 400, headers });
	try {
		return Response.json(await syncAct(action), { headers });
	} catch {
		return Response.json({ error: "Sync could not do that. Try again." }, { status: 500, headers });
	}
}
