import { NextResponse, type NextRequest } from "next/server";
import { desktopAPIAuthorized, desktopServer, forwardedRequest, loopbackHost, phoneHostRequest, phoneRequestAuthorized } from "./src/server/desktop-access.ts";

function forbidden(api: boolean, message: string) {
	const headers = { "Cache-Control": "no-store" };
	return api ? NextResponse.json({ error: message }, { status: 403, headers }) : new NextResponse(message, { status: 403, headers });
}

/** Every page and API method, including SSE and spending/settings routes.
 * No public callback or worker bypass: internal jobs call server functions,
 * and any legitimate self-HTTP request must carry the private capability.
 * Requests through Tailscale (src/server/phone-access.ts) must be addressed
 * to the phone address from the owner's account; the desktop server's own
 * pages answer loopback names only. */
export function proxy(request: NextRequest) {
	const api = request.nextUrl.pathname === "/api" || request.nextUrl.pathname.startsWith("/api/");
	// Anything Tailscale delivered is the phone path, whatever Host it claims.
	if (phoneHostRequest(request.headers) || forwardedRequest(request.headers)) {
		if (!phoneRequestAuthorized(request.headers, api ? "api" : "page")) return forbidden(api, "This Cramsesh link only opens on your own Tailscale devices.");
		// Another site open on the phone must not frame the owner's page and steer its taps.
		const response = NextResponse.next();
		response.headers.set("Content-Security-Policy", "frame-ancestors 'self'");
		response.headers.set("X-Frame-Options", "SAMEORIGIN");
		return response;
	}
	if (api) {
		return desktopAPIAuthorized(request.headers)
			? NextResponse.next()
			: forbidden(true, "Desktop API access requires the trusted Cramsesh window.");
	}
	if (desktopServer() && !loopbackHost(request.headers.get("host") ?? request.nextUrl.host)) return forbidden(false, "Cramsesh only opens on this computer.");
	return NextResponse.next();
}

export const config = { matcher: "/((?!_next/static|_next/image|favicon.ico).*)" };
