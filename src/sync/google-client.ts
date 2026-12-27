/**
 * Cramsesh's Google client for signed-in sync. A desktop app cannot keep a
 * secret, and Google does not treat this one as confidential: the learner's
 * own sign-in (PKCE, on this computer) is what gives access. Empty = the
 * build offers no sync. LH_GOOGLE_CLIENT_ID / _SECRET replace it for a fork.
 */
import type { GoogleClient } from "./google-auth.ts";

const CLIENT: GoogleClient = { id: "", secret: "" };

export function googleClient(env: Record<string, string | undefined> = process.env): GoogleClient | null {
	const client = env.LH_GOOGLE_CLIENT_ID ? { id: env.LH_GOOGLE_CLIENT_ID, secret: env.LH_GOOGLE_CLIENT_SECRET ?? "" } : CLIENT;
	return client.id ? client : null;
}
