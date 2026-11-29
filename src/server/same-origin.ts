/**
 * Trusted same-origin browser intent for mutating routes — not user
 * authentication. In the desktop build every /api request carries the
 * per-launch capability header (electron/desktop-api.cjs), so that check
 * applies; in the browser build the supplied Origin must match the
 * addressed Host and an explicit cross-site fetch is refused. Forwarded-
 * origin headers are never trusted. A public deployment needs its own
 * access gate.
 */
import { desktopAPIAuthorized } from "./desktop-access.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";

export function sameOriginAuthorized(request: Request): boolean {
	const desktop = process.env.LH_DESKTOP_SERVER === "1" || Boolean(process.env.LH_DESKTOP_API_SECRET);
	if (desktop) return desktopAPIAuthorized(request.headers);
	const origin = request.headers.get("origin");
	if (!origin || origin === "null") return false;
	try {
		// Next's standalone Request URL can use its internal hostname. Match
		// the actual addressed Host through the app's existing origin seam;
		// never trust forwarded-origin headers.
		return (
			origin === subscriptionRequestOrigin(request) &&
			(!request.headers.has("sec-fetch-site") || request.headers.get("sec-fetch-site") === "same-origin")
		);
	} catch {
		return false;
	}
}

/**
 * Trusted same-origin READ for sensitive GETs that a page embeds (the live
 * browser view is an <img>, so no Origin header is sent): the desktop
 * capability header, or the browser's own Sec-Fetch-Site = same-origin.
 * A request without Sec-Fetch-Site (old browser, curl) is refused, and so
 * is one addressed to anything but this computer: a DNS-rebinding page
 * looks same-origin to the browser but carries its own host name.
 */
export function sameOriginReadAuthorized(request: Request): boolean {
	const desktop = process.env.LH_DESKTOP_SERVER === "1" || Boolean(process.env.LH_DESKTOP_API_SECRET);
	if (desktop) return desktopAPIAuthorized(request.headers);
	return loopbackHostAuthorized(request) && request.headers.get("sec-fetch-site") === "same-origin";
}

/** The request was addressed to this computer by a loopback name (localhost,
 *  127.x, [::1]) — the DNS-rebinding guard for the owner's local server. */
export function loopbackHostAuthorized(request: Request): boolean {
	const raw = request.headers.get("host") ?? (() => { try { return new URL(request.url).host; } catch { return ""; } })();
	const host = raw.replace(/:\d+$/, "").toLowerCase();
	return host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host);
}
