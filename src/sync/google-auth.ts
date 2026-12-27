import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { SyncError } from "./types.ts";

/** OAuth desktop client from Google Cloud. Never logged or put in messages. */
export interface GoogleClient {
	id: string;
	secret: string;
}

/** Why the last sign-in attempt did not end signed in. */
export type SignInError = "cancelled" | "failed" | "no-access" | "expired";

export interface GoogleAuth {
	/** Starts a loopback listener and returns the Google page to open. */
	signIn(): Promise<{ url: string }>;
	cancel(): void;
	/** The open attempt's URL, while a sign-in is waiting for the browser. */
	pending(): string | null;
	/** Cleared by a new signIn or a success. */
	lastError(): SignInError | null;
	signedIn(): boolean;
	accessToken(options?: { fresh?: boolean }): Promise<string>;
	/** Forget locally first, then best-effort revoke. */
	signOut(): Promise<void>;
}

const SCOPE = "https://www.googleapis.com/auth/drive.appdata";
const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
const REVOKE = "https://oauth2.googleapis.com/revoke";
const REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;
const REFRESH_EARLY_MS = 60000;
const SUCCESS_PAGE = "You're signed in. Go back to Cramsesh. You can close this tab.";
const FAILURE_PAGE = "Sign-in didn't finish. Go back to Cramsesh and try again.";

interface TokenResponse {
	access_token?: unknown;
	expires_in?: unknown;
	refresh_token?: unknown;
	scope?: unknown;
	error?: unknown;
}

function readTokenFile(file: string): string | null {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!parsed || typeof parsed !== "object") return null;
		const record = parsed as { version?: unknown; refreshToken?: unknown };
		if (record.version !== 1 || typeof record.refreshToken !== "string" || !record.refreshToken) return null;
		return record.refreshToken;
	} catch {
		// Missing, unreadable or malformed all mean the same thing: signed out.
		return null;
	}
}

async function writeTokenFile(file: string, refreshToken: string): Promise<void> {
	const dir = path.dirname(file);
	await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
	const tmp = path.join(dir, `.${path.basename(file)}.tmp-${randomBytes(8).toString("hex")}`);
	const handle = await fsp.open(tmp, "wx", 0o600);
	try {
		await handle.writeFile(JSON.stringify({ version: 1, refreshToken }), "utf8");
		await handle.sync();
	} catch (err) {
		await handle.close().catch(() => {});
		await fsp.rm(tmp, { force: true }).catch(() => {});
		throw err;
	}
	await handle.close();
	try {
		await fsp.rename(tmp, file);
	} catch (err) {
		await fsp.rm(tmp, { force: true }).catch(() => {});
		throw err;
	}
}

async function deleteTokenFile(file: string): Promise<void> {
	try {
		await fsp.rm(file, { force: true });
	} catch {
		// Best effort: memory is already cleared, so a stray file is only re-read on restart.
	}
}

export function createGoogleAuth(options: {
	client: GoogleClient;
	tokenFile: string;
	fetch?: typeof fetch;
	onChange?: () => void;
	timeoutMs?: number;
	now?: () => number;
}): GoogleAuth {
	const doFetch: typeof fetch = options.fetch ?? fetch;
	const now = options.now ?? Date.now;
	const signInTimeoutMs = options.timeoutMs ?? DEFAULT_SIGN_IN_TIMEOUT_MS;
	const tokenFile = options.tokenFile;
	const notify = () => {
		try {
			options.onChange?.();
		} catch {
			// A UI listener must not break the auth state machine.
		}
	};

	let refreshToken: string | null = readTokenFile(tokenFile);
	let access: { value: string; expiresAt: number } | null = null;
	let refreshing: Promise<string> | null = null;
	// Bumped whenever stored credentials change generation (sign-out, new
	// sign-in, revoked access) so in-flight refreshes cannot restore them.
	let sessionEpoch = 0;
	let last: SignInError | null = null;
	let active: { url: string; cancel: (error: SignInError) => void } | null = null;
	let fileQueue: Promise<void> = Promise.resolve();

	// Serialize token-file writes and deletes so a stale refresh cannot land
	// after a sign-out's delete.
	function withFileLock<T>(task: () => Promise<T>): Promise<T> {
		const result = fileQueue.then(task, task);
		fileQueue = result.then(() => undefined, () => undefined);
		return result;
	}

	async function revokeToken(token: string): Promise<void> {
		try {
			await doFetch(REVOKE, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ token }),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch {
			// Revocation is best effort; local sign-out already happened.
		}
	}

	async function refresh(): Promise<string> {
		const startEpoch = sessionEpoch;
		const current = refreshToken;
		if (!current) throw new SyncError("signed-out", "Not signed in to Google");
		const stale = () => sessionEpoch !== startEpoch || refreshToken !== current;
		const form = new URLSearchParams({
			grant_type: "refresh_token",
			client_id: options.client.id,
			client_secret: options.client.secret,
			refresh_token: current,
		});
		let response: Response;
		try {
			response = await doFetch(TOKEN, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
				body: form,
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch {
			if (stale()) throw new SyncError("signed-out", "Not signed in to Google");
			throw new SyncError("offline", "Could not reach Google");
		}
		if (stale()) throw new SyncError("signed-out", "Not signed in to Google");
		let body: TokenResponse | null = null;
		try {
			body = (await response.json()) as TokenResponse | null;
		} catch {
			body = null;
		}
		if (stale()) throw new SyncError("signed-out", "Not signed in to Google");
		if (!response.ok) {
			const code = body && typeof body.error === "string" ? body.error : "";
			if (code === "invalid_grant") {
				refreshToken = null;
				access = null;
				sessionEpoch += 1;
				await withFileLock(() => deleteTokenFile(tokenFile));
				notify();
				throw new SyncError("signed-out", "Google sign-in expired");
			}
			if (response.status >= 500 || response.status === 429) {
				throw new SyncError("busy", "Google is busy");
			}
			throw new SyncError("failed", `Google sign-in refresh failed (${response.status})`);
		}
		if (!body || typeof body !== "object") throw new SyncError("failed", "Google sign-in refresh failed");
		const scopes = typeof body.scope === "string" ? body.scope.split(/\s+/) : null;
		if (scopes && !scopes.includes(SCOPE)) {
			// Access was unticked in the Google account after sign-in.
			refreshToken = null;
			access = null;
			sessionEpoch += 1;
			await withFileLock(() => deleteTokenFile(tokenFile));
			notify();
			throw new SyncError("signed-out", "Google Drive access was withdrawn");
		}
		if (
			typeof body.access_token !== "string" ||
			!body.access_token ||
			typeof body.expires_in !== "number" ||
			!Number.isFinite(body.expires_in) ||
			body.expires_in <= 0
		) {
			throw new SyncError("failed", "Google sign-in refresh was incomplete");
		}
		const nextRefresh = typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : null;
		if (nextRefresh && nextRefresh !== current) {
			if (stale()) throw new SyncError("signed-out", "Not signed in to Google");
			try {
				await withFileLock(() => writeTokenFile(tokenFile, nextRefresh));
			} catch {
				throw new SyncError("failed", "Could not save the Google sign-in");
			}
			if (sessionEpoch !== startEpoch) throw new SyncError("signed-out", "Not signed in to Google");
			refreshToken = nextRefresh;
		}
		if (sessionEpoch !== startEpoch) throw new SyncError("signed-out", "Not signed in to Google");
		access = { value: body.access_token, expiresAt: now() + body.expires_in * 1000 };
		return body.access_token;
	}

	async function accessToken(opts?: { fresh?: boolean }): Promise<string> {
		if (!refreshToken) throw new SyncError("signed-out", "Not signed in to Google");
		if (!opts?.fresh && access && access.expiresAt > now() + REFRESH_EARLY_MS) return access.value;
		if (refreshing) return refreshing;
		const run = refresh();
		refreshing = run;
		const clear = () => {
			if (refreshing === run) refreshing = null;
		};
		run.then(clear, clear);
		return run;
	}

	async function signIn(): Promise<{ url: string }> {
		if (active) active.cancel("cancelled");
		last = null;
		const codeVerifier = randomBytes(32).toString("base64url");
		const state = randomBytes(32).toString("base64url");
		const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
		const server = http.createServer();
		const abort = new AbortController();
		let finished = false;
		let consumed = false;
		let timer: NodeJS.Timeout | undefined;
		let redirectUri = "";
		let entry: { url: string; cancel: (error: SignInError) => void };

		const stopServer = () => {
			if (timer) {
				clearTimeout(timer);
				timer = undefined;
			}
			if (server.listening) server.close();
			server.closeAllConnections();
		};
		const settle = (error?: SignInError) => {
			if (finished) return;
			finished = true;
			if (timer) {
				clearTimeout(timer);
				timer = undefined;
			}
			abort.abort();
			if (active === entry) active = null;
			if (error) last = error;
			notify();
		};
		const cancelAttempt = (error: SignInError) => {
			if (finished) return;
			settle(error);
			stopServer();
		};
		entry = { url: "", cancel: cancelAttempt };
		active = entry;

		const exchangeCode = async (code: string): Promise<SignInError | null> => {
			const form = new URLSearchParams({
				grant_type: "authorization_code",
				client_id: options.client.id,
				client_secret: options.client.secret,
				code,
				code_verifier: codeVerifier,
				redirect_uri: redirectUri,
			});
			let response: Response;
			try {
				response = await doFetch(TOKEN, {
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
					body: form,
					signal: AbortSignal.any([abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
				});
			} catch {
				return "failed";
			}
			if (finished) return "failed";
			if (!response.ok) return "failed";
			let body: TokenResponse | null = null;
			try {
				body = (await response.json()) as TokenResponse | null;
			} catch {
				body = null;
			}
			if (finished) return "failed";
			if (!body || typeof body !== "object") return "failed";
			const scopes = typeof body.scope === "string" ? body.scope.split(/\s+/) : [];
			const nextRefresh = typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : null;
			if (!scopes.includes(SCOPE) || !nextRefresh) {
				// Access was unticked or no lasting refresh token was granted: leave nothing behind.
				const toRevoke = nextRefresh ?? (typeof body.access_token === "string" && body.access_token ? body.access_token : null);
				if (toRevoke) await revokeToken(toRevoke);
				return "no-access";
			}
			if (
				typeof body.access_token !== "string" ||
				!body.access_token ||
				typeof body.expires_in !== "number" ||
				!Number.isFinite(body.expires_in) ||
				body.expires_in <= 0
			) {
				await revokeToken(nextRefresh);
				return "failed";
			}
			const granted = body.access_token;
			const expiresIn = body.expires_in;
			const saveEpoch = sessionEpoch + 1;
			sessionEpoch = saveEpoch;
			try {
				await withFileLock(() => writeTokenFile(tokenFile, nextRefresh));
			} catch {
				if (sessionEpoch === saveEpoch) await revokeToken(nextRefresh);
				return "failed";
			}
			if (finished) {
				if (sessionEpoch === saveEpoch) {
					sessionEpoch += 1;
					await withFileLock(() => deleteTokenFile(tokenFile));
				}
				await revokeToken(nextRefresh);
				return "failed";
			}
			if (sessionEpoch !== saveEpoch) {
				// A sign-out landed while the token was being saved; do not revive it.
				await revokeToken(nextRefresh);
				return "failed";
			}
			refreshToken = nextRefresh;
			access = { value: granted, expiresAt: now() + expiresIn * 1000 };
			return null;
		};

		try {
			await new Promise<void>((resolve, reject) => {
				const onError = (err: Error) => reject(err);
				server.once("error", onError);
				server.listen(0, "127.0.0.1", () => {
					server.off("error", onError);
					resolve();
				});
			});
		} catch {
			cancelAttempt("failed");
			throw new SyncError("failed", "Could not start Google sign-in");
		}
		if (finished) throw new SyncError("failed", "Google sign-in was cancelled");
		const bound = server.address();
		if (!bound || typeof bound === "string") {
			cancelAttempt("failed");
			throw new SyncError("failed", "Could not start Google sign-in");
		}
		redirectUri = `http://127.0.0.1:${bound.port}/auth/callback`;
		const expected = new URL(redirectUri);
		server.on("request", (req, res) => {
			void (async () => {
				let callback: URL;
				try {
					callback = new URL(req.url || "/", redirectUri);
				} catch {
					res.writeHead(400).end();
					return;
				}
				res.setHeader("Cache-Control", "no-store");
				res.setHeader("Content-Security-Policy", "default-src 'none'");
				res.setHeader("Referrer-Policy", "no-referrer");
				if (
					req.method !== "GET" ||
					callback.origin !== expected.origin ||
					callback.pathname !== "/auth/callback" ||
					req.headers.host !== expected.host ||
					consumed
				) {
					res.writeHead(404).end();
					return;
				}
				const params = callback.searchParams;
				// Reject duplicate or unsolicited callbacks without consuming a valid pending attempt.
				if (
					["state", "code", "client_id", "error"].some((key) => params.getAll(key).length > 1) ||
					params.get("state") !== state
				) {
					res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("Sign-in could not be verified.");
					return;
				}
				consumed = true;
				let outcome: SignInError | null;
				if (params.has("error")) {
					outcome = params.get("error") === "access_denied" ? "cancelled" : "failed";
				} else {
					const code = params.get("code");
					outcome = code ? await exchangeCode(code) : "failed";
				}
				// Settle before answering the browser so whoever awaits the callback sees the result.
				settle(outcome ?? undefined);
				if (res.destroyed || res.writableEnded) return;
				res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
				res.end(outcome === null ? SUCCESS_PAGE : FAILURE_PAGE, () => {
					if (server.listening) server.close();
					server.closeIdleConnections();
				});
			})();
		});
		timer = setTimeout(() => cancelAttempt("expired"), signInTimeoutMs);
		const url = new URL(AUTHORIZE);
		url.search = new URLSearchParams({
			client_id: options.client.id,
			redirect_uri: redirectUri,
			response_type: "code",
			scope: SCOPE,
			state,
			code_challenge: codeChallenge,
			code_challenge_method: "S256",
			access_type: "offline",
			prompt: "consent select_account",
		}).toString();
		entry.url = url.toString();
		notify();
		return { url: entry.url };
	}

	async function signOut(): Promise<void> {
		const token = refreshToken;
		refreshToken = null;
		access = null;
		sessionEpoch += 1;
		if (active) active.cancel("cancelled");
		await withFileLock(() => deleteTokenFile(tokenFile));
		notify();
		if (token) await revokeToken(token);
	}

	return {
		signIn,
		cancel: () => {
			if (active) active.cancel("cancelled");
		},
		pending: () => (active && active.url ? active.url : null),
		lastError: () => last,
		signedIn: () => refreshToken !== null,
		accessToken,
		signOut,
	};
}
