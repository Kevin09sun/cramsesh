/**
 * POST /api/browser/act — everything the live-view panel does, one action
 * per request: { action, ...fields }. Same-origin guarded; answers with
 * the fresh BrowserStatus (input answers { ok: true } to stay cheap).
 */
import { normalizeBrowserUrl, parseBrowserInput } from "@/src/core";
import { browserDriver, sameOriginAuthorized } from "@/src/server";

export const dynamic = "force-dynamic";

type Act = (body: Record<string, unknown>) => Promise<string | null>;

function bad(error: string, status = 400): Response {
	return Response.json({ error }, { status });
}

export async function POST(request: Request): Promise<Response> {
	if (!sameOriginAuthorized(request)) return bad("Browser actions require a trusted same-origin request.", 403);
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body.action !== "string") return bad("Missing action.");
	const driver = browserDriver();
	const id = (value: unknown) => (typeof value === "string" && value.length > 0 && value.length <= 128 ? value : null);
	const actions: Record<string, Act> = {
		async input(b) {
			const input = parseBrowserInput(b.input);
			if (!input) return "Malformed input.";
			await driver.input(input);
			return null;
		},
		async navigate(b) {
			const url = normalizeBrowserUrl(b.url);
			if (!url) return "That isn't a web address starting with https:// or http://";
			await driver.navigate(url);
			return null;
		},
		async back() { await driver.back(); return null; },
		async forward() { await driver.forward(); return null; },
		async reload() { await driver.reload(); return null; },
		async "new-tab"(b) {
			let url: string | undefined;
			if (b.url !== undefined) {
				const normalized = normalizeBrowserUrl(b.url);
				if (!normalized) return "That isn't a web address starting with https:// or http://";
				url = normalized;
			}
			await driver.newTab(url);
			return null;
		},
		async "activate-tab"(b) {
			const tab = id(b.id);
			if (!tab) return "Missing tab.";
			await driver.activateTab(tab);
			return null;
		},
		async "close-tab"(b) {
			const tab = id(b.id);
			if (!tab) return "Missing tab.";
			await driver.closeTab(tab);
			return null;
		},
		// The learner gives the wheel back to a paused browsing run; a real window
		// brought up for a sign-in goes back out of sight.
		async "hand-back"() {
			const status = await driver.status();
			if (!status.agent) return "No browsing agent is waiting.";
			if (status.windowShown) await driver.hideWindow();
			driver.setController("agent");
			return null;
		},
		async "show-window"() { await driver.showWindow(); return null; },
		async "hide-window"() { await driver.hideWindow(); return null; },
		async dialog(b) {
			if (typeof b.accept !== "boolean") return "Missing answer.";
			if (b.promptText !== undefined && (typeof b.promptText !== "string" || b.promptText.length > 2000)) return "Answer is too long.";
			await driver.answerDialog(b.accept, b.promptText as string | undefined);
			return null;
		},
	};
	const act = actions[body.action];
	if (!act) return bad(`Unknown action "${body.action}".`);
	try {
		const invalid = await act(body);
		if (invalid) return bad(invalid);
	} catch (error) {
		return bad(error instanceof Error ? error.message : String(error), 409);
	}
	if (body.action === "input") return Response.json({ ok: true });
	return Response.json(await driver.status());
}
