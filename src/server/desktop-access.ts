import { timingSafeEqual } from "node:crypto";
import { loopbackHost } from "../../lib/loopback-host.ts";

export { loopbackHost };

type Env = Record<string, string | undefined>;

/** Per-launch desktop HTTP capability. This is not an OS-user malware
 * boundary and is not an OAuth credential. Browser-only mode is unchanged.
 * Requests from the owner's phone pass through phoneRequestAuthorized. */
export function desktopAPIAuthorized(
	headers: Headers,
	env: Env = process.env,
): boolean {
	if (phoneRequestAuthorized(headers, "api", env)) return true;
	const expected = env.LH_DESKTOP_API_SECRET;
	if (env.LH_DESKTOP_SERVER !== "1" && !expected) return true;
	if (!expected || expected.length < 64) return false;
	const supplied = headers.get("x-learnharness-desktop");
	if (!supplied) return false;
	const actual = Buffer.from(supplied);
	const wanted = Buffer.from(expected);
	return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

export function desktopServer(env: Env = process.env): boolean {
	return env.LH_DESKTOP_SERVER === "1" || Boolean(env.LH_DESKTOP_API_SECRET);
}

/** Addressed to this app's phone address (src/server/phone-access.ts);
 *  false while phone access is off. */
export function phoneHostRequest(headers: Headers, env: Env = process.env): boolean {
	const host = env.LH_PHONE_HOST;
	return Boolean(host) && headers.get("host")?.toLowerCase() === host!.toLowerCase();
}

/** Came through a proxy (Tailscale) rather than straight from this computer,
 * whatever Host it claims: Tailscale keeps the client's Host header, so a
 * peer can send "Host: localhost". Tailscale always adds its own
 * X-Forwarded-For (the peer's tailnet address) and, for signed-in users,
 * tailscale-* identity headers; a peer cannot remove either. Next fills in
 * X-Forwarded-For with the socket address (loopback) only when absent. The
 * desktop server is never behind another proxy; a browser-build deployment
 * behind one keeps working unless it turns phone access on. */
export function forwardedRequest(headers: Headers, env: Env = process.env): boolean {
	for (const name of headers.keys()) if (name.startsWith("tailscale-")) return true;
	if (!desktopServer(env) && !env.LH_PHONE_HOST) return false;
	const client = headers.get("x-forwarded-for")?.split(",")[0]?.trim().toLowerCase();
	return Boolean(client) && !/^(?:127(?:\.\d{1,3}){3}|::1|::ffff:127(?:\.\d{1,3}){3})$/.test(client!);
}

/** Delivered by Tailscale from the owner's own account to the phone
 * address. Tailscale sets tailscale-user-login itself and drops a value a
 * client sends; a page on another site cannot address this host name.
 * Data requests must also come from this app's own pages: with Tailscale
 * on, any site open on the phone can reach the address, and Tailscale
 * would vouch for it. */
export function phoneRequestAuthorized(headers: Headers, kind: "page" | "api", env: Env = process.env): boolean {
	const login = env.LH_PHONE_LOGIN;
	if (!login || !phoneHostRequest(headers, env)) return false;
	if (headers.get("tailscale-user-login") !== login) return false;
	return kind === "page" || headers.get("sec-fetch-site") === "same-origin";
}
