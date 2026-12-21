/** "Use on your phone" link state (src/server/phone-access.ts → GET /api/phone-access). */
export type PhoneAccessStatus =
	| { state: "off" }
	| { state: "starting" }
	| { state: "on"; url: string }
	| { state: "not-installed" }
	| { state: "signed-out" }
	/** Tailscale refused; `enableUrl` is the admin page it named, when it named one. */
	| { state: "failed"; enableUrl?: string };
