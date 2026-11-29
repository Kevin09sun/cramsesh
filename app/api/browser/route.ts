/** GET /api/browser — is Chrome available, and is the owner's browser open. */
import { browserDriver } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
	return Response.json(await browserDriver().status());
}
