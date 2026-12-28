/**
 * The side-chat routes sit under /api/chats/[id] like their neighbours:
 * the proxy gates desktop capability and phone same-origin access, and the
 * handlers themselves impose no extra loopback-only rule (so the owner's
 * phone can use side questions).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch as unstable_doesProxyMatch } from "next/experimental/testing/server";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-side-access-"));
process.env.LH_DATA_DIR = path.join(scratch, "data");
process.env.LH_AUTH_FILE = path.join(scratch, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { proxy, config } = await import("../proxy.ts");
const { HEADER } = await import("node:module").then(({ createRequire }) => createRequire(import.meta.url)("../electron/desktop-api.cjs") as { HEADER: string });
const sideRoute = await import("../app/api/chats/[id]/side-chats/route.ts");
const threadRoute = await import("../app/api/chats/[id]/side-chats/[threadId]/route.ts");
const stopRoute = await import("../app/api/chats/[id]/side-chats/[threadId]/stop/route.ts");

after(() => {
	fs.rmSync(scratch, { recursive: true, force: true });
});

const secret = "a".repeat(64);
const origin = "http://127.0.0.1:12345";
const phoneHost = "pc.tail-fixture.ts.net:8443";
const owner = "owner@example.test";

function withEnv(values: Record<string, string | undefined>, run: () => void) {
	const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
	try {
		for (const [key, value] of Object.entries(values)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		run();
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

const passes = (response: Response) => response.headers.get("x-middleware-next") === "1";
const phone = (pathname: string, headers: Record<string, string> = {}, method = "POST") =>
	new NextRequest(`http://127.0.0.1:12345${pathname}`, { method, headers: { host: phoneHost, "tailscale-user-login": owner, ...headers } });

test("the proxy matcher covers the new side-chat routes", () => {
	for (const pathname of [
		"/api/chats/chat_1/side-chats",
		"/api/chats/chat_1/side-chats/side_1",
		"/api/chats/chat_1/side-chats/side_1/stop",
	]) {
		assert.ok(unstable_doesProxyMatch({ config, nextConfig: {}, url: origin + pathname }), pathname);
	}
});

test("desktop capability is required for side-chat API methods like neighbouring chat routes", () => {
	withEnv({ LH_DESKTOP_SERVER: "1", LH_DESKTOP_API_SECRET: secret, LH_PHONE_HOST: undefined, LH_PHONE_LOGIN: undefined }, () => {
		for (const [pathname, method] of [
			["/api/chats/chat_1/side-chats", "GET"],
			["/api/chats/chat_1/side-chats", "POST"],
			["/api/chats/chat_1/side-chats/side_1", "GET"],
			["/api/chats/chat_1/side-chats/side_1/stop", "POST"],
		] as const) {
			assert.equal(proxy(new NextRequest(origin + pathname, { method })).status, 403, `${method} ${pathname} without capability`);
			assert.ok(passes(proxy(new NextRequest(origin + pathname, { method, headers: { [HEADER]: secret } }))), `${method} ${pathname} with capability`);
		}
	});
});

test("phone access allows the owner's same-origin side-chat requests and refuses other sites/accounts", () => {
	withEnv({ LH_DESKTOP_SERVER: "1", LH_DESKTOP_API_SECRET: secret, LH_PHONE_HOST: phoneHost, LH_PHONE_LOGIN: owner }, () => {
		for (const pathname of ["/api/chats/chat_1/side-chats", "/api/chats/chat_1/side-chats/side_1", "/api/chats/chat_1/side-chats/side_1/stop"]) {
			assert.ok(passes(proxy(phone(pathname, { "sec-fetch-site": "same-origin" }))), pathname);
			for (const site of ["cross-site", "same-site", "none"]) {
				assert.equal(proxy(phone(pathname, { "sec-fetch-site": site })).status, 403, `${pathname} ${site}`);
			}
			assert.equal(proxy(phone(pathname)).status, 403, `${pathname} missing sec-fetch-site`);
			assert.equal(proxy(phone(pathname, { "sec-fetch-site": "same-origin", "tailscale-user-login": "someone@example.test" })).status, 403);
		}
	});
});

test("the route handlers impose no loopback-only restriction; they return ordinary JSON errors", async () => {
	const headers = { "Content-Type": "application/json", host: phoneHost, "tailscale-user-login": owner, "sec-fetch-site": "same-origin" };
	const missingGet = await sideRoute.GET(
		new Request("http://127.0.0.1:12345/api/chats/chat_missing/side-chats", { headers }),
		{ params: Promise.resolve({ id: "chat_missing" }) },
	);
	assert.equal(missingGet.status, 404);
	assert.ok(typeof ((await missingGet.json()) as { error?: string }).error === "string");

	const badPost = await sideRoute.POST(
		new Request("http://127.0.0.1:12345/api/chats/chat_missing/side-chats", { method: "POST", headers, body: "{}" }),
		{ params: Promise.resolve({ id: "chat_missing" }) },
	);
	assert.equal(badPost.status, 400);

	const missingThread = await threadRoute.GET(
		new Request("http://127.0.0.1:12345/api/chats/chat_missing/side-chats/side_x", { headers }),
		{ params: Promise.resolve({ id: "chat_missing", threadId: "side_x" }) },
	);
	assert.equal(missingThread.status, 404);

	const stop = await stopRoute.POST(
		new Request("http://127.0.0.1:12345/api/chats/chat_missing/side-chats/side_x/stop", { method: "POST", headers }),
		{ params: Promise.resolve({ id: "chat_missing", threadId: "side_x" }) },
	);
	assert.equal(stop.status, 409);
});
