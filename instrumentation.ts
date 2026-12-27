/** Server start hooks (Next calls register once per server instance). */
export async function register() {
	if (process.env.NEXT_RUNTIME !== "nodejs") return;
	// "Use on your phone": re-point the Tailscale link at this launch's port.
	const { startPhoneAccess } = await import("./src/server/phone-access.ts");
	startPhoneAccess();
	// Signed in with Google: catch up with the learner's other computers.
	const { startSync } = await import("./src/server/sync.ts");
	startSync();
}
