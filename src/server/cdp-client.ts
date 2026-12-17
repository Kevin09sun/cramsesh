/**
 * A minimal Chrome DevTools Protocol client — hand-rolled over the runtime's
 * own WebSocket (Node ≥22) instead of puppeteer. Two reasons:
 *
 * 1. Puppeteer's Page objects call Runtime.enable and install its helper
 *    scripts. Sign-in pages (Google especially) can detect that. Owner
 *    browsing must look like an ordinary Chrome, so this client NEVER calls
 *    Runtime.enable and installs nothing beyond what the caller asks for.
 * 2. We only need a few domains (Target, Page, Input, Browser). A websocket
 *    plus id/response bookkeeping is the whole protocol surface.
 *
 * Flattened sessions: Target.attachToTarget {flatten:true} returns a sessionId;
 * every message for that target then carries the same sessionId both ways.
 * `on(method, handler, sessionId)` filters on it.
 *
 * Failure semantics: `send` rejects on a CDP error object, on socket close and
 * after a 15 s timeout, so callers never hang on a half-dead browser.
 */

import WebSocket from "ws";

export type CdpParams = Record<string, unknown>;
export type CdpResult = Record<string, unknown>;
export type CdpEventHandler = (params: CdpResult, sessionId?: string) => void;

export interface CdpConnection {
	/** Send a CDP command. Rejects on a protocol error, close, or timeout. */
	send(method: string, params?: CdpParams, sessionId?: string): Promise<CdpResult>;
	/**
	 * Subscribe to a CDP event. With `sessionId`, only that session's frames
	 * are delivered; without it, every session (and browser-level events).
	 * Returns an unsubscribe function.
	 */
	on(method: string, handler: CdpEventHandler, sessionId?: string): () => void;
	/** Called once when the socket closes — by us or by Chrome. */
	onClose(handler: () => void): () => void;
	/** Close the socket and reject anything still in flight. */
	close(): void;
	readonly connected: boolean;
}

/** The slice of WebSocket we use — lets tests inject a fake transport. */
export interface CdpSocket {
	readonly readyState: number;
	send(data: string): void;
	close(): void;
	addEventListener(type: "open" | "message" | "error" | "close", listener: (event: unknown) => void): void;
}

export type CdpSocketFactory = (url: string) => CdpSocket;

export interface CdpConnectOptions {
	/** Replace the transport (tests). Defaults to the global WebSocket. */
	socketFactory?: CdpSocketFactory;
	/** Per-command timeout in ms. Defaults to 15 000. */
	timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const SOCKET_OPEN = 1;

/** The largest single message we accept from Chrome. Node's built-in
 *  WebSocket drops the connection on messages over ~4 MB (measured
 *  2026-11-29: a 3 MB PDF body or a huge page snapshot killed the run), so
 *  the `ws` client is used with room for a 50 MB file sent as base64. */
export const CDP_MAX_MESSAGE_BYTES = 256 * 1024 * 1024;

/** The browser did not answer a command in time (it may still be acting on it). */
export class CdpTimeoutError extends Error {
	constructor(method: string, timeoutMs: number) {
		super(`${method} timed out after ${timeoutMs} ms.`);
		this.name = "CdpTimeoutError";
	}
}

function defaultSocketFactory(url: string): CdpSocket {
	return new WebSocket(url, { maxPayload: CDP_MAX_MESSAGE_BYTES, perMessageDeflate: false }) as unknown as CdpSocket;
}

interface Pending {
	method: string;
	resolve: (value: CdpResult) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface Subscription {
	method: string;
	sessionId?: string;
	handler: CdpEventHandler;
}

interface CdpErrorBody {
	code?: number;
	message?: string;
	data?: string;
}

/** Connect and resolve once the socket is open. */
export function connectCdp(wsUrl: string, options: CdpConnectOptions = {}): Promise<CdpConnection> {
	const factory = options.socketFactory ?? defaultSocketFactory;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	return new Promise<CdpConnection>((resolve, reject) => {
		let socket: CdpSocket;
		try {
			socket = factory(wsUrl);
		} catch (error) {
			reject(error instanceof Error ? error : new Error(String(error)));
			return;
		}

		let opened = false;
		let closed = false;
		let settled = false;
		let nextId = 1;
		const pending = new Map<number, Pending>();
		const subscriptions: Subscription[] = [];
		const closeHandlers = new Set<() => void>();

		const finish = (reason: string): void => {
			if (closed) return;
			closed = true;
			for (const [, entry] of pending) {
				clearTimeout(entry.timer);
				entry.reject(new Error(`${entry.method} failed: ${reason}`));
			}
			pending.clear();
			for (const handler of [...closeHandlers]) {
				try {
					handler();
				} catch {
					/* a close handler must not break the others */
				}
			}
			closeHandlers.clear();
		};

		const connection: CdpConnection = {
			get connected() {
				return opened && !closed && socket.readyState === SOCKET_OPEN;
			},
			send(method, params = {}, sessionId) {
				if (closed || !opened) {
					return Promise.reject(new Error(`${method} failed: the browser connection is closed.`));
				}
				const id = nextId++;
				return new Promise<CdpResult>((resolveSend, rejectSend) => {
					const timer = setTimeout(() => {
						pending.delete(id);
						rejectSend(new CdpTimeoutError(method, timeoutMs));
					}, timeoutMs);
					timer.unref?.();
					pending.set(id, { method, resolve: resolveSend, reject: rejectSend, timer });
					try {
						socket.send(
							JSON.stringify({
								id,
								method,
								params,
								...(sessionId ? { sessionId } : {}),
							}),
						);
					} catch (error) {
						clearTimeout(timer);
						pending.delete(id);
						rejectSend(error instanceof Error ? error : new Error(String(error)));
					}
				});
			},
			on(method, handler, sessionId) {
				const subscription: Subscription = { method, handler, ...(sessionId ? { sessionId } : {}) };
				subscriptions.push(subscription);
				return () => {
					const index = subscriptions.indexOf(subscription);
					if (index >= 0) subscriptions.splice(index, 1);
				};
			},
			onClose(handler) {
				closeHandlers.add(handler);
				return () => closeHandlers.delete(handler);
			},
			close() {
				if (closed) return;
				finish("the connection was closed.");
				try {
					socket.close();
				} catch {
					/* already gone */
				}
			},
		};

		const onMessage = (event: unknown): void => {
			const raw = (event as { data?: unknown }).data;
			if (typeof raw !== "string") return;
			let message: Record<string, unknown>;
			try {
				message = JSON.parse(raw) as Record<string, unknown>;
			} catch {
				return;
			}
			const id = typeof message.id === "number" ? message.id : null;
			if (id !== null) {
				const entry = pending.get(id);
				if (!entry) return;
				pending.delete(id);
				clearTimeout(entry.timer);
				const error = message.error as CdpErrorBody | undefined;
				if (error && typeof error === "object") {
					const detail = typeof error.message === "string" ? error.message : "protocol error";
					entry.reject(new Error(`${entry.method} failed: ${detail}`));
					return;
				}
				const result = message.result;
				entry.resolve(result && typeof result === "object" ? (result as CdpResult) : {});
				return;
			}
			const method = typeof message.method === "string" ? message.method : null;
			if (!method) return;
			const sessionId = typeof message.sessionId === "string" ? message.sessionId : undefined;
			const params = message.params && typeof message.params === "object" ? (message.params as CdpResult) : {};
			for (const subscription of [...subscriptions]) {
				if (subscription.method !== method) continue;
				if (subscription.sessionId !== undefined && subscription.sessionId !== sessionId) continue;
				try {
					subscription.handler(params, sessionId);
				} catch {
					/* one bad listener must not break the stream */
				}
			}
		};

		socket.addEventListener("open", () => {
			opened = true;
			if (!settled) {
				settled = true;
				resolve(connection);
			}
		});
		socket.addEventListener("message", onMessage);
		socket.addEventListener("error", () => {
			if (!opened && !settled) {
				settled = true;
				reject(new Error("Could not connect to the browser's debugging endpoint."));
			}
		});
		socket.addEventListener("close", () => {
			finish("the browser connection closed.");
			if (!opened && !settled) {
				settled = true;
				reject(new Error("The browser closed the debugging connection before it opened."));
			}
		});
	});
}