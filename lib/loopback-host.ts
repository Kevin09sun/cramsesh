/** Addressed to this computer by a loopback name (localhost, 127.x, [::1]).
 *  Browser-safe: the server's DNS-rebinding guard and the client's "am I on
 *  another device?" check share it. */
export function loopbackHost(host: string | null): boolean {
	const name = (host ?? "").replace(/:\d+$/, "").toLowerCase();
	return name === "localhost" || name === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(name);
}
