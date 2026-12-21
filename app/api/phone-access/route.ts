/**
 * GET /api/phone-access — the live "Use on your phone" link state
 * (src/server/phone-access.ts). The switch itself is the `phone` settings
 * section; writing it applies the change before the PUT returns.
 */
import { applyPhoneAccess, phoneAccessEnabled, phoneAccessStatus } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET() {
	const status = phoneAccessStatus();
	// The setting can be on before this server applied it (start-up still running).
	const settled = phoneAccessEnabled() && status.state === "off" ? await applyPhoneAccess(true) : status;
	return Response.json({ enabled: phoneAccessEnabled(), status: settled }, { headers: { "Cache-Control": "no-store" } });
}
