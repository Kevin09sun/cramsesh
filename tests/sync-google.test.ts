import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { MAX_ANCESTORS, SyncError, versionKey } from "../src/sync/types.ts";
import { createGoogleAuth, type GoogleAuth } from "../src/sync/google-auth.ts";
import { createGoogleDrive } from "../src/sync/google-drive.ts";

const SCOPE = "https://www.googleapis.com/auth/drive.appdata";
const CLIENT = { id: "client-id-test", secret: "client-secret-test" };
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const SUCCESS_PAGE = "You're signed in. Go back to Cramsesh. You can close this tab.";
const FAILURE_PAGE = "Sign-in didn't finish. Go back to Cramsesh and try again.";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cramsesh-sync-google-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let caseNumber = 0;
const nextDir = () => path.join(root, `case-${++caseNumber}`);
const tokenPath = () => path.join(nextDir(), "nested", "token.json");

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { resolve, reject, promise };
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

function assertSafe(err: unknown): err is SyncError {
	assert.ok(err instanceof SyncError, `expected SyncError, got ${String(err)}`);
	for (const secret of [
		CLIENT.secret,
		"refresh-token",
		"access-token",
		"auth-code",
		"learner@example.com",
		"drive-access-token",
	]) {
		assert.ok(!err.message.includes(secret), `error message leaked ${secret}: ${err.message}`);
	}
	return true;
}

const tokenResponse = (overrides: Record<string, unknown> = {}) =>
	Response.json({
		access_token: "access-token-1",
		expires_in: 3600,
		refresh_token: "refresh-token-1",
		scope: SCOPE,
		token_type: "Bearer",
		...overrides,
	});

type AuthCall = { url: string; method: string; headers: Headers; form?: URLSearchParams };

function authFixture(
	opts: {
		tokenFile?: string;
		refreshToken?: string;
		token?: (form: URLSearchParams, callIndex: number) => Promise<Response> | Response;
		revoke?: (form: URLSearchParams) => Promise<Response> | Response;
		timeoutMs?: number;
		now?: () => number;
		onChange?: () => void;
	} = {},
) {
	const tokenFile = opts.tokenFile ?? tokenPath();
	if (opts.refreshToken !== undefined) {
		fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
		fs.writeFileSync(tokenFile, JSON.stringify({ version: 1, refreshToken: opts.refreshToken }));
	}
	const calls: AuthCall[] = [];
	const changes: number[] = [];
	let auth!: GoogleAuth;
	const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const form = init.body instanceof URLSearchParams ? init.body : undefined;
		const callIndex = calls.length;
		calls.push({ url, method: init.method ?? "GET", headers: new Headers(init.headers), form });
		if (url === TOKEN_URL) {
			if (opts.token) return opts.token(form!, callIndex);
			return tokenResponse();
		}
		if (url === REVOKE_URL) {
			if (opts.revoke) return opts.revoke(form!);
			return new Response(null, { status: 200 });
		}
		throw new Error(`unexpected network request: ${url}`);
	};
	auth = createGoogleAuth({
		client: CLIENT,
		tokenFile,
		fetch: fakeFetch as typeof fetch,
		timeoutMs: opts.timeoutMs,
		now: opts.now,
		onChange: () => {
			changes.push(changes.length + 1);
			opts.onChange?.();
		},
	});
	return { auth, tokenFile, calls, changes };
}

async function openSignIn(auth: GoogleAuth) {
	const { url } = await auth.signIn();
	const parsed = new URL(url);
	const redirectUri = parsed.searchParams.get("redirect_uri")!;
	return {
		url: parsed,
		redirectUri,
		state: parsed.searchParams.get("state")!,
		challenge: parsed.searchParams.get("code_challenge")!,
	};
}

function callbackUrl(redirectUri: string, query: string | URLSearchParams): URL {
	const target = new URL(redirectUri);
	target.search = typeof query === "string" ? query : query.toString();
	return target;
}

function hit(redirectUri: string, query: string | URLSearchParams, init?: RequestInit): Promise<Response> {
	return fetch(callbackUrl(redirectUri, query), init);
}

async function expectUnreachable(url: string | URL): Promise<void> {
	await assert.rejects(fetch(url, { signal: AbortSignal.timeout(2000) }));
}

const md5Hex = (bytes: Uint8Array) => createHash("md5").update(bytes).digest("hex");
const jsonResponse = (body: unknown, status = 200) => Response.json(body, { status });
const emptyResponse = (status: number) => new Response(null, { status });

function parseMultipart(body: Uint8Array, contentType: string) {
	const boundary = /boundary=([^;]+)/.exec(contentType)?.[1];
	assert.ok(boundary, "multipart boundary present");
	const buf = Buffer.from(body);
	const open = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`;
	const separator = `\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`;
	const close = `\r\n--${boundary}--\r\n`;
	assert.ok(buf.toString("latin1").startsWith(open), "metadata part comes first");
	const jsonStart = Buffer.byteLength(open, "latin1");
	const separatorIndex = buf.indexOf(Buffer.from(separator, "latin1"), jsonStart);
	assert.ok(separatorIndex >= 0, "content part present");
	const metadata = JSON.parse(buf.subarray(jsonStart, separatorIndex).toString("utf8")) as Record<string, unknown>;
	const contentStart = separatorIndex + Buffer.byteLength(separator, "latin1");
	const closeIndex = buf.indexOf(Buffer.from(close, "latin1"), contentStart);
	assert.ok(closeIndex >= 0, "closing boundary present");
	assert.equal(closeIndex + Buffer.byteLength(close, "latin1"), buf.length, "nothing after closing boundary");
	const content = new Uint8Array(buf.subarray(contentStart, closeIndex));
	assert.ok(!Buffer.from(content).includes(Buffer.from(boundary, "latin1")), "content must not contain the boundary");
	return { boundary, metadata, content };
}

type DriveCall = { url: string; method: string; headers: Headers; body: unknown; signal: AbortSignal | null | undefined };

function driveFixture(
	handler: (url: string, init: RequestInit, index: number) => Promise<Response> | Response,
	opts: { token?: () => Promise<string> } = {},
) {
	const calls: DriveCall[] = [];
	const sleeps: number[] = [];
	const tokenCalls: ({ fresh?: boolean } | undefined)[] = [];
	const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const index = calls.length;
		calls.push({
			url,
			method: init.method ?? "GET",
			headers: new Headers(init.headers),
			body: init.body,
			signal: init.signal,
		});
		return handler(url, init, index);
	};
	const accessToken = async (options?: { fresh?: boolean }) => {
		tokenCalls.push(options);
		if (opts.token) return opts.token();
		return "drive-access-token";
	};
	const store = createGoogleDrive({
		accessToken,
		fetch: fakeFetch as typeof fetch,
		sleep: async (ms) => {
			sleeps.push(ms);
		},
	});
	return { store, calls, sleeps, tokenCalls };
}

describe("google-auth", () => {
	it("signs in through the loopback listener with PKCE and stores only the refresh token", async (t) => {
		const f = authFixture();
		t.after(() => f.auth.cancel());
		const flow = await openSignIn(f.auth);

		assert.equal(flow.url.origin + flow.url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
		const query = flow.url.searchParams;
		assert.equal(query.get("client_id"), CLIENT.id);
		assert.equal(query.get("redirect_uri"), flow.redirectUri);
		assert.equal(query.get("response_type"), "code");
		assert.equal(query.get("scope"), SCOPE);
		assert.equal(query.get("access_type"), "offline");
		assert.equal(query.get("prompt"), "consent select_account");
		assert.equal(query.get("code_challenge_method"), "S256");
		assert.equal(query.get("state"), flow.state);
		assert.match(flow.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
		assert.equal(f.auth.pending(), flow.url.toString());
		assert.equal(f.auth.signedIn(), false);
		assert.equal(f.auth.lastError(), null);
		assert.ok(f.changes.length > 0, "signIn notifies onChange");

		const res = await hit(flow.redirectUri, new URLSearchParams({ state: flow.state, code: "auth-code-secret" }));
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
		assert.equal(res.headers.get("cache-control"), "no-store");
		assert.equal(res.headers.get("content-security-policy"), "default-src 'none'");
		assert.equal(await res.text(), SUCCESS_PAGE);

		assert.equal(f.auth.signedIn(), true);
		assert.equal(f.auth.pending(), null);
		assert.equal(f.auth.lastError(), null);
		const tokenCalls = f.calls.filter((call) => call.url === TOKEN_URL);
		assert.equal(tokenCalls.length, 1);
		const form = tokenCalls[0]!.form!;
		assert.equal(tokenCalls[0]!.headers.get("content-type"), "application/x-www-form-urlencoded");
		assert.equal(form.get("grant_type"), "authorization_code");
		assert.equal(form.get("client_id"), CLIENT.id);
		assert.equal(form.get("client_secret"), CLIENT.secret);
		assert.equal(form.get("code"), "auth-code-secret");
		assert.equal(form.get("redirect_uri"), flow.redirectUri);
		assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), flow.challenge);

		const stored = JSON.parse(fs.readFileSync(f.tokenFile, "utf8"));
		assert.deepEqual(stored, { version: 1, refreshToken: "refresh-token-1" });
		if (process.platform !== "win32") {
			assert.equal(fs.statSync(f.tokenFile).mode & 0o777, 0o600);
			assert.equal(fs.statSync(path.dirname(f.tokenFile)).mode & 0o777, 0o700);
		}
		assert.equal(await f.auth.accessToken(), "access-token-1");
		assert.equal(f.calls.filter((call) => call.url === TOKEN_URL).length, 1, "cached token reused");
	});

	it("rejects wrong-state, duplicate and off-path callbacks without consuming the attempt", async (t) => {
		const f = authFixture();
		t.after(() => f.auth.cancel());
		const flow = await openSignIn(f.auth);

		const wrong = await hit(flow.redirectUri, new URLSearchParams({ state: "wrong", code: "code-1" }));
		assert.equal(wrong.status, 400);
		assert.equal(await wrong.text(), "Sign-in could not be verified.");
		assert.equal(f.auth.pending(), flow.url.toString());
		assert.equal(f.calls.length, 0, "unverified callback never exchanges a code");

		const duplicate = await hit(flow.redirectUri, `state=${flow.state}&state=${flow.state}&code=code-1`);
		assert.equal(duplicate.status, 400);
		assert.equal(f.calls.length, 0);

		const noState = await hit(flow.redirectUri, new URLSearchParams({ code: "code-1" }));
		assert.equal(noState.status, 400);
		assert.equal(f.calls.length, 0);

		const offPath = await fetch(new URL("/other", flow.redirectUri));
		assert.equal(offPath.status, 404);
		const post = await fetch(flow.redirectUri, { method: "POST" });
		assert.equal(post.status, 404);
		assert.equal(f.auth.signedIn(), false);

		const ok = await hit(flow.redirectUri, new URLSearchParams({ state: flow.state, code: "code-1" }));
		assert.equal(ok.status, 200);
		assert.equal(await ok.text(), SUCCESS_PAGE);
		assert.equal(f.auth.signedIn(), true);
	});

	it("maps access_denied to cancelled and other callback errors to failed", async (t) => {
		const denied = authFixture();
		t.after(() => denied.auth.cancel());
		const first = await openSignIn(denied.auth);
		const res = await hit(first.redirectUri, new URLSearchParams({ state: first.state, error: "access_denied" }));
		assert.equal(res.status, 200);
		assert.equal(await res.text(), FAILURE_PAGE);
		assert.equal(denied.auth.lastError(), "cancelled");
		assert.equal(denied.auth.pending(), null);
		assert.equal(denied.auth.signedIn(), false);
		assert.equal(fs.existsSync(denied.tokenFile), false);
		assert.equal(denied.calls.length, 0);

		const broken = authFixture();
		const second = await openSignIn(broken.auth);
		const res2 = await hit(second.redirectUri, new URLSearchParams({ state: second.state, error: "server_error" }));
		assert.equal(await res2.text(), FAILURE_PAGE);
		assert.equal(broken.auth.lastError(), "failed");
		assert.equal(broken.auth.signedIn(), false);
		assert.equal(fs.existsSync(broken.tokenFile), false);
	});

	it("refuses unticked access or a missing refresh token, revokes and stores nothing", async (t) => {
		const cases = [
			{ overrides: { scope: "https://www.googleapis.com/auth/userinfo.email" }, revoked: "refresh-token-1" },
			{ overrides: { refresh_token: undefined }, revoked: "access-token-1" },
		];
		for (const entry of cases) {
			const f = authFixture({ token: () => tokenResponse(entry.overrides) });
			t.after(() => f.auth.cancel());
			const flow = await openSignIn(f.auth);
			const res = await hit(flow.redirectUri, new URLSearchParams({ state: flow.state, code: "auth-code-secret" }));
			assert.equal(await res.text(), FAILURE_PAGE);
			assert.equal(f.auth.lastError(), "no-access");
			assert.equal(f.auth.signedIn(), false);
			assert.equal(fs.existsSync(f.tokenFile), false);
			const revokes = f.calls.filter((call) => call.url === REVOKE_URL);
			assert.equal(revokes.length, 1);
			assert.equal(revokes[0]!.form!.get("token"), entry.revoked);
		}
	});

	it("reports failed when the token exchange fails", async (t) => {
		const failures = [
			() => new Response("nope", { status: 500 }),
			() => new Response("not json", { status: 200 }),
			() => Response.json({ access_token: "access-token-1", expires_in: 0, refresh_token: "r", scope: SCOPE }),
			() => {
				throw new TypeError("network down");
			},
		];
		for (const fail of failures) {
			const f = authFixture({ token: () => fail() });
			t.after(() => f.auth.cancel());
			const flow = await openSignIn(f.auth);
			const res = await hit(flow.redirectUri, new URLSearchParams({ state: flow.state, code: "code-1" }));
			assert.equal(await res.text(), FAILURE_PAGE);
			assert.equal(f.auth.lastError(), "failed");
			assert.equal(f.auth.signedIn(), false);
			assert.equal(fs.existsSync(f.tokenFile), false);
		}
	});

	it("expires sign-in after timeoutMs and closes the listener", async () => {
		const f = authFixture({ timeoutMs: 40 });
		const flow = await openSignIn(f.auth);
		await waitFor(() => f.auth.lastError() !== null);
		assert.equal(f.auth.lastError(), "expired");
		assert.equal(f.auth.pending(), null);
		assert.equal(f.auth.signedIn(), false);
		await expectUnreachable(flow.redirectUri);
	});

	it("cancels the first sign-in when a second starts and cancel clears pending", async (t) => {
		const f = authFixture();
		t.after(() => f.auth.cancel());
		const first = await openSignIn(f.auth);
		const second = await openSignIn(f.auth);
		assert.notEqual(first.state, second.state);
		assert.equal(f.auth.pending(), second.url.toString());
		assert.equal(f.auth.lastError(), null);
		await expectUnreachable(first.redirectUri);

		f.auth.cancel();
		assert.equal(f.auth.lastError(), "cancelled");
		assert.equal(f.auth.pending(), null);

		const third = await openSignIn(f.auth);
		assert.equal(f.auth.lastError(), null);
		assert.equal(f.auth.pending(), third.url.toString());
		const res = await hit(third.redirectUri, new URLSearchParams({ state: third.state, code: "code-3" }));
		assert.equal(res.status, 200);
		assert.equal(await res.text(), SUCCESS_PAGE);
		assert.equal(f.auth.signedIn(), true);
	});

	it("shares one refresh, refreshes 60s early, honours fresh and stores rotated refresh tokens", async () => {
		const gate = deferred<Response>();
		let posted = 0;
		const sharing = authFixture({
			refreshToken: "refresh-token-old",
			token: () => {
				posted++;
				return gate.promise;
			},
		});
		const one = sharing.auth.accessToken();
		const two = sharing.auth.accessToken({ fresh: true });
		assert.equal(posted, 1, "concurrent calls share one refresh");
		gate.resolve(tokenResponse({ access_token: "access-token-2", refresh_token: "refresh-token-new", expires_in: 100 }));
		assert.deepEqual(await Promise.all([one, two]), ["access-token-2", "access-token-2"]);
		assert.equal(sharing.calls.filter((call) => call.url === TOKEN_URL).length, 1);
		assert.deepEqual(JSON.parse(fs.readFileSync(sharing.tokenFile, "utf8")), {
			version: 1,
			refreshToken: "refresh-token-new",
		});

		let clock = 1_000_000;
		let n = 0;
		const timed = authFixture({
			refreshToken: "refresh-token-1",
			now: () => clock,
			token: () => {
				n++;
				return tokenResponse({ access_token: `access-token-${n}`, refresh_token: "refresh-token-1", expires_in: 3600 });
			},
		});
		assert.equal(await timed.auth.accessToken(), "access-token-1");
		assert.equal(n, 1);
		clock += 3600_000 - 61_000;
		assert.equal(await timed.auth.accessToken(), "access-token-1", "still outside the 60s window");
		assert.equal(n, 1);
		clock += 2_000;
		assert.equal(await timed.auth.accessToken(), "access-token-2", "inside 60s triggers a refresh");
		assert.equal(n, 2);
		assert.equal(await timed.auth.accessToken({ fresh: true }), "access-token-3");
		assert.equal(n, 3);
		const form = timed.calls.find((call) => call.url === TOKEN_URL)!.form!;
		assert.equal(form.get("grant_type"), "refresh_token");
		assert.equal(form.get("client_id"), CLIENT.id);
		assert.equal(form.get("client_secret"), CLIENT.secret);
		assert.equal(form.get("refresh_token"), "refresh-token-1");
	});

	it("deletes the stored token on invalid_grant and reports signed-out", async () => {
		const f = authFixture({
			refreshToken: "refresh-token-secret",
			token: () => jsonResponse({ error: "invalid_grant" }, 400),
		});
		await assert.rejects(f.auth.accessToken(), (err) => assertSafe(err) && err.code === "signed-out");
		assert.equal(f.auth.signedIn(), false);
		assert.equal(fs.existsSync(f.tokenFile), false);
		assert.ok(f.changes.length > 0, "invalid_grant notifies onChange");
		await assert.rejects(f.auth.accessToken(), (err) => err instanceof SyncError && err.code === "signed-out");
		assert.equal(f.calls.filter((call) => call.url === TOKEN_URL).length, 1);
	});

	it("maps refresh failures to offline, busy and failed without leaking secrets", async () => {
		const cases: { expected: "offline" | "busy" | "failed"; fetch: () => Promise<Response> | Response }[] = [
			{
				expected: "offline",
				fetch: () => {
					throw new TypeError("network down");
				},
			},
			{ expected: "offline", fetch: () => Promise.reject(new DOMException("timed out", "TimeoutError")) },
			{ expected: "busy", fetch: () => jsonResponse({ error: "backend" }, 503) },
			{ expected: "busy", fetch: () => jsonResponse({ error: "rate" }, 429) },
			{ expected: "failed", fetch: () => jsonResponse({ error: "invalid_client" }, 400) },
			{ expected: "failed", fetch: () => new Response("not json", { status: 200 }) },
			{ expected: "failed", fetch: () => tokenResponse({ access_token: undefined }) },
		];
		for (const entry of cases) {
			const f = authFixture({ refreshToken: "refresh-token-secret", token: () => entry.fetch() });
			await assert.rejects(
				f.auth.accessToken(),
				(err) => assertSafe(err) && err instanceof SyncError && err.code === entry.expected,
			);
			assert.equal(f.auth.signedIn(), true, "transient or unknown failures keep the stored token");
		}

		const withdrawn = authFixture({
			refreshToken: "refresh-token-secret",
			token: () => tokenResponse({ scope: "https://www.googleapis.com/auth/userinfo.email" }),
		});
		await assert.rejects(withdrawn.auth.accessToken(), (err) => assertSafe(err) && err.code === "signed-out");
		assert.equal(withdrawn.auth.signedIn(), false);
		assert.equal(fs.existsSync(withdrawn.tokenFile), false);
	});

	it("lets sign-out win over an in-flight refresh and revokes after forgetting locally", async () => {
		const started = deferred<void>();
		const gate = deferred<Response>();
		let sawFileGone = false;
		const f = authFixture({
			refreshToken: "refresh-token-secret",
			token: () => {
				started.resolve();
				return gate.promise;
			},
			revoke: (form) => {
				sawFileGone = !fs.existsSync(f.tokenFile);
				assert.equal(form.get("token"), "refresh-token-secret");
				return new Response(null, { status: 200 });
			},
		});
		const pending = f.auth.accessToken();
		await started.promise;
		await f.auth.signOut();
		assert.equal(sawFileGone, true, "local forget happens before revoke");
		assert.equal(f.auth.signedIn(), false);
		gate.resolve(
			tokenResponse({
				access_token: "access-token-late",
				refresh_token: "refresh-token-late",
				scope: SCOPE,
			}),
		);
		await assert.rejects(pending, (err) => assertSafe(err) && err.code === "signed-out");
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(f.auth.signedIn(), false);
		assert.equal(fs.existsSync(f.tokenFile), false, "stale refresh must not recreate the token file");
		await assert.rejects(f.auth.accessToken(), (err) => err instanceof SyncError && err.code === "signed-out");
	});

	it("signs out even when revoke fails and does nothing extra when already signed out", async () => {
		const failing = authFixture({
			refreshToken: "refresh-token-1",
			revoke: () => {
				throw new Error("offline");
			},
		});
		await failing.auth.signOut();
		assert.equal(failing.auth.signedIn(), false);
		assert.equal(fs.existsSync(failing.tokenFile), false);

		const idle = authFixture();
		await idle.auth.signOut();
		assert.equal(idle.calls.length, 0);
	});

	it("treats an unreadable or malformed token file as signed out", async () => {
		const malformed = [
			"not json",
			JSON.stringify({ version: 2, refreshToken: "refresh-token-1" }),
			JSON.stringify({ version: 1 }),
			JSON.stringify({ version: 1, refreshToken: "" }),
			JSON.stringify(null),
		];
		for (const text of malformed) {
			const file = tokenPath();
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, text);
			const f = authFixture({ tokenFile: file });
			assert.equal(f.auth.signedIn(), false);
			await assert.rejects(f.auth.accessToken(), (err) => err instanceof SyncError && err.code === "signed-out");
			assert.equal(fs.readFileSync(file, "utf8"), text, "malformed file is left untouched");
		}
	});
});

describe("google-drive", () => {
	it("reads the account and file bytes with URL-encoded ids", async () => {
		const id = "id with/slash+?";
		const { store, calls } = driveFixture((url) => {
			if (url.startsWith("https://www.googleapis.com/drive/v3/about")) {
				return jsonResponse({ user: { permissionId: "perm-123", emailAddress: "learner@example.com" } });
			}
			if (url.includes("/files/")) return new Response(new Uint8Array([0, 1, 2, 255]), { status: 200 });
			throw new Error(`unexpected ${url}`);
		});
		assert.deepEqual(await store.account(), { id: "perm-123", email: "learner@example.com" });
		assert.equal(
			calls[0]!.url,
			"https://www.googleapis.com/drive/v3/about?fields=user(permissionId,emailAddress)",
		);
		assert.equal(calls[0]!.headers.get("authorization"), "Bearer drive-access-token");
		assert.ok(calls[0]!.signal instanceof AbortSignal, "requests carry a timeout signal");
		assert.deepEqual([...(await store.read(id))], [0, 1, 2, 255]);
		const readCall = calls.find((call) => call.url.includes("alt=media"))!;
		assert.equal(readCall.url, `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?alt=media`);
		assert.equal(readCall.method, "GET");
	});

	it("lists every page, following empty pages and decoding ancestors in order", async () => {
		const keys = Array.from({ length: 17 }, (_, i) => versionKey(`parent-${i}`));
		const properties = {
			a0: keys.slice(0, 15).join(""),
			a1: keys.slice(15, 17).join(""),
			a2: "xyz",
			d: "1",
			other: "ignored",
		};
		const pages: Record<string, unknown> = {
			start: { files: [], nextPageToken: "page two+/=" },
			"page two+/=": {
				files: [
					{
						id: "f1",
						name: "chats/a.json",
						md5Checksum: "md5-a",
						createdTime: "2026-01-01T00:00:00.000Z",
						appProperties: properties,
					},
					{
						id: "f2",
						name: "chats/b.json",
						md5Checksum: "md5-b",
						createdTime: "2026-01-02T00:00:00.000Z",
						appProperties: {},
					},
				],
				nextPageToken: "page3",
			},
			page3: {
				files: [{ id: "f3", name: "note.txt", md5Checksum: "md5-c", createdTime: "t3" }],
			},
		};
		const { store, calls } = driveFixture((url) => {
			const parsed = new URL(url);
			const token = parsed.searchParams.get("pageToken") ?? "start";
			return jsonResponse(pages[token]);
		});
		const versions = await store.list();
		assert.deepEqual(versions, [
			{
				id: "f1",
				path: "chats/a.json",
				ancestors: keys,
				md5: "",
				deleted: true,
				createdTime: "2026-01-01T00:00:00.000Z",
			},
			{
				id: "f2",
				path: "chats/b.json",
				ancestors: [],
				md5: "md5-b",
				deleted: false,
				createdTime: "2026-01-02T00:00:00.000Z",
			},
			{ id: "f3", path: "note.txt", ancestors: [], md5: "md5-c", deleted: false, createdTime: "t3" },
		]);
		assert.equal(calls.length, 3);
		assert.equal(
			calls[0]!.url,
			"https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&pageSize=1000&fields=nextPageToken,files(id,name,size,md5Checksum,createdTime,appProperties)",
		);
		assert.ok(calls[1]!.url.endsWith(`&pageToken=${encodeURIComponent("page two+/=")}`));
		assert.ok(calls[2]!.url.endsWith("&pageToken=page3"));
		assert.equal(parsedToken(calls[1]!.url), "page two+/=");
	});

	it("round-trips 0, 1, 15, 16, 60 and 61 ancestors in order within Drive's property limit", async () => {
		for (const count of [0, 1, 15, 16, 60, 61]) {
			const ancestors = Array.from({ length: count }, (_, i) => versionKey(`version-${i}`));
			let captured: ReturnType<typeof parseMultipart> | undefined;
			const uploader = driveFixture((url, init) => {
				const contentType = new Headers(init.headers).get("content-type")!;
				captured = parseMultipart(init.body as Uint8Array, contentType);
				return jsonResponse({
					id: "new-id",
					name: captured.metadata.name,
					md5Checksum: md5Hex(captured.content),
					createdTime: "2026-01-03T00:00:00.000Z",
				});
			});
			const created = await uploader.store.create({
				path: "records/p.json",
				ancestors,
				content: new Uint8Array([1, 2, 3]),
			});
			assert.deepEqual(created.ancestors, ancestors.slice(0, MAX_ANCESTORS));
			const properties = captured!.metadata.appProperties as Record<string, string>;
			assert.equal(Object.keys(properties).filter((name) => name.startsWith("a")).length, Math.ceil(Math.min(count, MAX_ANCESTORS) / 15));
			for (const [name, value] of Object.entries(properties)) {
				const bytes = Buffer.byteLength(name, "utf8") + Buffer.byteLength(value, "utf8");
				assert.ok(bytes <= 124, `property ${name} uses ${bytes} bytes for ${count} ancestors`);
			}
			const lister = driveFixture(() =>
				jsonResponse({
					files: [
						{
							id: "new-id",
							name: "records/p.json",
							md5Checksum: md5Hex(new Uint8Array([1, 2, 3])),
							createdTime: "2026-01-03T00:00:00.000Z",
							appProperties: properties,
						},
					],
				}),
			);
			const listed = await lister.store.list();
			assert.deepEqual(listed[0]!.ancestors, ancestors.slice(0, MAX_ANCESTORS));
		}
	});

	it("uploads small binary content as multipart with metadata and verifies md5", async () => {
		const content = new Uint8Array(1024);
		for (let i = 0; i < content.length; i++) content[i] = i % 256;
		const ancestors = [versionKey("a"), versionKey("b"), versionKey("c")];
		let captured: ReturnType<typeof parseMultipart> | undefined;
		const { store, calls } = driveFixture((url, init) => {
			assert.equal(url, "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,md5Checksum,createdTime,appProperties");
			assert.equal(init.method, "POST");
			assert.equal(new Headers(init.headers).get("authorization"), "Bearer drive-access-token");
			const contentType = new Headers(init.headers).get("content-type")!;
			assert.match(contentType, /^multipart\/related; boundary=/);
			captured = parseMultipart(init.body as Uint8Array, contentType);
			return jsonResponse({
				id: "small-id",
				name: captured.metadata.name,
				md5Checksum: md5Hex(captured.content),
				createdTime: "2026-01-05T00:00:00.000Z",
			});
		});
		const created = await store.create({ path: "chats/data.bin", ancestors, content });
		assert.deepEqual(captured!.content, content);
		assert.deepEqual(captured!.metadata, {
			name: "chats/data.bin",
			parents: ["appDataFolder"],
			mimeType: "application/octet-stream",
			appProperties: { a0: ancestors.join("") },
		});
		assert.deepEqual(created, {
			id: "small-id",
			path: "chats/data.bin",
			ancestors,
			md5: md5Hex(content),
			deleted: false,
			createdTime: "2026-01-05T00:00:00.000Z",
		});
		assert.equal(calls.length, 1);
	});

	it("keeps UTF-8 paths and content intact", async () => {
		const text = "héllo — 笔记 🎉\r\nline two\n";
		const content = Buffer.from(text, "utf8");
		const recordPath = "notes/Übung 笔记.md";
		let captured: ReturnType<typeof parseMultipart> | undefined;
		const { store } = driveFixture((url, init) => {
			const contentType = new Headers(init.headers).get("content-type")!;
			captured = parseMultipart(init.body as Uint8Array, contentType);
			return jsonResponse({
				id: "utf8-id",
				name: captured.metadata.name,
				md5Checksum: md5Hex(captured.content),
				createdTime: "2026-01-06T00:00:00.000Z",
			});
		});
		const created = await store.create({ path: recordPath, ancestors: [], content: new Uint8Array(content) });
		assert.equal(captured!.metadata.name, recordPath);
		assert.equal(Buffer.from(captured!.content).toString("utf8"), text);
		assert.equal(created.id, "utf8-id");
		assert.equal(created.md5, md5Hex(content));
	});

	it("stores a deletion as an empty file with d=1 and md5 empty", async () => {
		let captured: ReturnType<typeof parseMultipart> | undefined;
		const ancestors = [versionKey("old")];
		const { store } = driveFixture((url, init) => {
			const contentType = new Headers(init.headers).get("content-type")!;
			captured = parseMultipart(init.body as Uint8Array, contentType);
			assert.equal(captured.content.length, 0);
			return jsonResponse({
				id: "del-id",
				name: captured.metadata.name,
				md5Checksum: md5Hex(new Uint8Array(0)),
				createdTime: "2026-01-07T00:00:00.000Z",
			});
		});
		const created = await store.create({ path: "chats/gone.json", ancestors, content: null });
		assert.equal(captured!.content.length, 0);
		assert.deepEqual(captured!.metadata.appProperties, { a0: ancestors[0], d: "1" });
		assert.deepEqual(created, {
			id: "del-id",
			path: "chats/gone.json",
			ancestors,
			md5: "",
			deleted: true,
			createdTime: "2026-01-07T00:00:00.000Z",
		});
	});

	it("switches to a single-PUT resumable upload above 5 MB", async () => {
		const big = new Uint8Array(5 * 1024 * 1024 + 1);
		for (let i = 0; i < big.length; i += 4096) big[i] = i % 251;
		big[0] = 7;
		big[big.length - 1] = 9;
		const location =
			"https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=upload-1";
		let uploaded: Uint8Array | undefined;
		const { store, calls } = driveFixture((url, init) => {
			if (init.method === "POST") {
				assert.equal(
					url,
					"https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,md5Checksum,createdTime,appProperties",
				);
				const metadata = JSON.parse(String(init.body)) as Record<string, unknown>;
				assert.equal(metadata.name, "big.bin");
				assert.deepEqual(metadata.parents, ["appDataFolder"]);
				assert.equal(metadata.mimeType, "application/octet-stream");
				const headers = new Headers(init.headers);
				assert.equal(headers.get("x-upload-content-type"), "application/octet-stream");
				assert.equal(headers.get("x-upload-content-length"), String(big.length));
				return new Response(null, { status: 200, headers: { Location: location } });
			}
			if (init.method === "PUT" && url === location) {
				uploaded = init.body as Uint8Array;
				return jsonResponse({
					id: "big-id",
					name: "big.bin",
					md5Checksum: md5Hex(big),
					createdTime: "2026-01-08T00:00:00.000Z",
				});
			}
			throw new Error(`unexpected ${init.method} ${url}`);
		});
		const created = await store.create({ path: "big.bin", ancestors: [], content: big });
		assert.ok(uploaded, "PUT sent the bytes");
		assert.equal(uploaded!.length, big.length);
		assert.equal(md5Hex(uploaded!), md5Hex(big));
		assert.equal(created.id, "big-id");
		assert.equal(created.md5, md5Hex(big));
		assert.equal(calls.length, 2);
		assert.equal(calls[1]!.headers.get("authorization"), "Bearer drive-access-token");
	});

	it("deletes an upload whose stored md5 does not match and fails", async () => {
		const deletes: string[] = [];
		const { store } = driveFixture((url, init) => {
			if (init.method === "POST") {
				return jsonResponse({ id: "bad-id", md5Checksum: "0".repeat(32), createdTime: "t" });
			}
			if (init.method === "DELETE") {
				deletes.push(url);
				return emptyResponse(204);
			}
			throw new Error(`unexpected ${init.method} ${url}`);
		});
		await assert.rejects(
			store.create({ path: "x.json", ancestors: [], content: new Uint8Array([1]) }),
			(err) => err instanceof SyncError && err.code === "failed",
		);
		assert.deepEqual(deletes, ["https://www.googleapis.com/drive/v3/files/bad-id"]);
	});

	it("removes permanently and treats a 404 as already gone", async () => {
		let status = 204;
		const { store, calls } = driveFixture((url, init) => {
			assert.equal(init.method, "DELETE");
			return status === 204
				? emptyResponse(204)
				: jsonResponse({ error: { code: 404, errors: [{ reason: "notFound" }] } }, 404);
		});
		const id = "id/with space+?";
		await store.remove(id);
		assert.equal(calls[0]!.url, `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}`);
		status = 404;
		await store.remove("gone-id");
		assert.equal(calls.length, 2);
	});

	it("retries once after a 401 with a fresh access token, then signs out", async () => {
		let attempts = 0;
		const retry = driveFixture(() => {
			attempts++;
			if (attempts === 1) return jsonResponse({ error: { code: 401, errors: [{ reason: "authError" }] } }, 401);
			return jsonResponse({ user: { permissionId: "perm-1" } });
		});
		assert.deepEqual(await retry.store.account(), { id: "perm-1", email: null });
		assert.equal(attempts, 2);
		assert.deepEqual(retry.tokenCalls, [undefined, { fresh: true }]);
		assert.equal(retry.sleeps.length, 0);

		const always = driveFixture(() => jsonResponse({ error: { code: 401 } }, 401));
		await assert.rejects(always.store.account(), (err) => err instanceof SyncError && err.code === "signed-out");
		assert.equal(always.calls.length, 2);
	});

	it("maps quota and permission errors to full and signed-out", async () => {
		const cases: { body: unknown; code: "full" | "signed-out" }[] = [
			{ body: { error: { errors: [{ reason: "storageQuotaExceeded" }] } }, code: "full" },
			{ body: { error: { errors: [{ reason: "insufficientPermissions" }] } }, code: "signed-out" },
			{ body: { error: { details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } }, code: "signed-out" },
		];
		for (const entry of cases) {
			const { store, calls, sleeps } = driveFixture(() => jsonResponse(entry.body, 403));
			await assert.rejects(
				store.account(),
				(err) => assertSafe(err) && err instanceof SyncError && err.code === entry.code,
			);
			assert.equal(calls.length, 1, "not retried");
			assert.equal(sleeps.length, 0);
		}
	});

	it("retries rate limits and 5xx three times with backoff, then busy", async () => {
		const cases = [
			{ status: 403, body: { error: { errors: [{ reason: "rateLimitExceeded" }] } } },
			{ status: 403, body: { error: { errors: [{ reason: "userRateLimitExceeded" }] } } },
			{ status: 429, body: { error: { code: 429 } } },
			{ status: 503, body: { error: { code: 503 } } },
		];
		for (const entry of cases) {
			const { store, calls, sleeps } = driveFixture(() => jsonResponse(entry.body, entry.status));
			await assert.rejects(store.account(), (err) => err instanceof SyncError && err.code === "busy");
			assert.equal(calls.length, 4, "initial try plus three retries");
			assert.equal(sleeps.length, 3);
			assert.ok(sleeps[0]! < sleeps[1]! && sleeps[1]! < sleeps[2]!, `backoff grows: ${sleeps}`);
		}
		let tries = 0;
		const recovering = driveFixture(() => {
			tries++;
			if (tries === 1) return jsonResponse({ error: { errors: [{ reason: "rateLimitExceeded" }] } }, 403);
			return jsonResponse({ user: { permissionId: "perm-2", emailAddress: "learner@example.com" } });
		});
		assert.deepEqual(await recovering.store.account(), { id: "perm-2", email: "learner@example.com" });
		assert.equal(recovering.sleeps.length, 1);
	});

	it("maps transport failures to offline and other responses to failed with status and reason", async () => {
		const offlineCases = [
			() => {
				throw new TypeError("fetch failed");
			},
			() => {
				throw new DOMException("This operation was aborted", "TimeoutError");
			},
		];
		for (const fail of offlineCases) {
			const { store } = driveFixture(() => {
				throw fail();
			});
			await assert.rejects(store.account(), (err) => assertSafe(err) && err.code === "offline");
		}

		const { store } = driveFixture(() =>
			jsonResponse(
				{
					error: {
						code: 400,
						message: "learner@example.com drive-access-token client-secret-test",
						errors: [{ reason: "badRequest" }],
					},
				},
				400,
			),
		);
		await assert.rejects(store.account(), (err) => {
			assert.ok(err instanceof SyncError);
			assert.equal(err.code, "failed");
			assert.match(err.message, /400/);
			assert.match(err.message, /badRequest/);
			assert.ok(!err.message.includes("learner@example.com"));
			assert.ok(!err.message.includes("drive-access-token"));
			assert.ok(!err.message.includes(CLIENT.secret));
			return true;
		});
	});

	it("passes accessToken SyncErrors through unchanged", async () => {
		const { store, calls } = driveFixture(() => jsonResponse({}), {
			token: async () => {
				throw new SyncError("offline", "no network");
			},
		});
		await assert.rejects(
			store.account(),
			(err) => err instanceof SyncError && err.code === "offline" && err.message === "no network",
		);
		assert.equal(calls.length, 0);
	});
});

function parsedToken(url: string): string | null {
	return new URL(url).searchParams.get("pageToken");
}
