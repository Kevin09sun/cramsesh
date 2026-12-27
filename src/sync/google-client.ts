/**
 * Cramsesh's Google client for signed-in sync, built in by next.config.ts from
 * LH_GOOGLE_CLIENT_ID / _SECRET (release builds: the repository's Actions
 * secrets). Kept out of the public source; still not confidential once
 * installed, which Google accepts for desktop apps: the learner's own sign-in
 * (PKCE, on this computer) is what gives access. None = sync is not offered.
 * The same two variables at run time replace the built-in client.
 */
import type { GoogleClient } from "./google-auth.ts";

// Next replaces these two expressions at build time: keep them literal.
const BUILT: GoogleClient = {
	id: process.env.LH_BUILT_GOOGLE_CLIENT_ID ?? "",
	secret: process.env.LH_BUILT_GOOGLE_CLIENT_SECRET ?? "",
};

export function googleClient(env: Record<string, string | undefined> = process.env, built: GoogleClient = BUILT): GoogleClient | null {
	const client = env.LH_GOOGLE_CLIENT_ID ? { id: env.LH_GOOGLE_CLIENT_ID, secret: env.LH_GOOGLE_CLIENT_SECRET ?? "" } : built;
	return client.id && client.secret ? client : null;
}
