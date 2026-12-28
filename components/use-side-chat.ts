"use client";

/** The side chat's data: the saved conversations, answers as they stream, and
 *  the three things a learner can do (ask, retry, stop). The server owns the
 *  conversations; an answer keeps going when the panel or the page closes. */

import { useCallback, useEffect, useRef, useState } from "react";
import { newMessageId, type SideChatThread } from "@/src/core";
import { useServerEvent, useServerResync } from "@/components/server-events";

type SideEvent =
	| { type: "thread" | "done"; thread: SideChatThread }
	| { type: "text"; text: string }
	| { type: "error"; error: string };

/** The question being sent, shown until the server has saved it. */
export interface SideDraft {
	text: string;
	quotes: string[];
}

/** The stream broke off; the server is still answering. */
export class SideStreamLost extends Error {}

/** Read one answer stream line by line. Throws when it ends without a result. */
export async function readSideStream(response: Response, onEvent: (event: SideEvent) => void): Promise<void> {
	if (!response.ok) {
		const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
		throw new Error(typeof body?.error === "string" ? body.error : "Your question couldn't be sent. Try again.");
	}
	const reader = response.body?.getReader();
	if (!reader) throw new Error("The answer couldn't be read. Try again.");
	const decoder = new TextDecoder();
	let buffer = "";
	let settled = false;
	const line = (raw: string) => {
		if (!raw.trim()) return;
		const event = JSON.parse(raw) as SideEvent;
		if (event.type === "done" || event.type === "error") settled = true;
		onEvent(event);
	};
	for (;;) {
		const { value, done } = await reader.read();
		buffer += decoder.decode(value, { stream: !done });
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		lines.forEach(line);
		if (done) break;
	}
	line(buffer);
	if (!settled) throw new SideStreamLost("The connection was lost.");
}

/** Newest activity first. */
export function sideChatsByRecency(threads: readonly SideChatThread[]): SideChatThread[] {
	const at = (thread: SideChatThread) => thread.messages.at(-1)?.at ?? thread.createdAt;
	return [...threads].sort((a, b) => at(b).localeCompare(at(a)));
}

/** The last question got no complete answer: it can be asked again. */
export function canRetrySide(thread: SideChatThread | undefined): boolean {
	const last = thread?.messages.at(-1);
	return last !== undefined && (last.role === "user" || last.error !== undefined);
}

export function useSideChat(chatId: string, active: boolean) {
	const [threads, setThreads] = useState<SideChatThread[]>([]);
	const [loaded, setLoaded] = useState(false);
	const [loadFailed, setLoadFailed] = useState(false);
	/** Text so far, per conversation being answered. */
	const [answering, setAnswering] = useState<Record<string, string>>({});
	const [sending, setSending] = useState<SideDraft | null>(null);
	const [error, setError] = useState<string | null>(null);
	const streams = useRef(new Map<string, AbortController>());
	// Every open request, including one whose conversation has no id yet.
	const controllers = useRef(new Set<AbortController>());
	// A list read before a stream event is older than that event.
	const revision = useRef(0);
	const mounted = useRef(true);

	const adopt = useCallback((thread: SideChatThread) => {
		revision.current++;
		setThreads((held) => held.some((entry) => entry.id === thread.id)
			? held.map((entry) => (entry.id === thread.id ? thread : entry))
			: [...held, thread]);
	}, []);

	/** Follow one answer to its end. `onThread` hears the conversation once saved. */
	const follow = useCallback(async (request: (signal: AbortSignal) => Promise<Response>, known: string | undefined, onThread?: (id: string) => void) => {
		const controller = new AbortController();
		let id = known;
		// One follower per conversation: two would each add the same words.
		const claim = (threadId: string) => {
			const other = streams.current.get(threadId);
			if (other !== controller) other?.abort();
			streams.current.set(threadId, controller);
		};
		if (id) claim(id);
		controllers.current.add(controller);
		try {
			await readSideStream(await request(controller.signal), (event) => {
				if (!mounted.current || controller.signal.aborted) return;
				if (event.type === "text") {
					if (id) setAnswering((held) => ({ ...held, [id!]: (held[id!] ?? "") + event.text }));
				} else if (event.type === "error") {
					throw new Error(event.error);
				} else {
					adopt(event.thread);
					if (event.type !== "thread") return;
					id = event.thread.id;
					claim(id);
					setAnswering((held) => ({ ...held, [id!]: "" }));
					onThread?.(id);
				}
			});
		} finally {
			controllers.current.delete(controller);
			if (id && streams.current.get(id) === controller) {
				streams.current.delete(id);
				if (mounted.current) setAnswering((held) => Object.fromEntries(Object.entries(held).filter(([key]) => key !== id)));
			}
		}
	}, [adopt]);

	const refresh = useCallback(async () => {
		const before = revision.current;
		const res = await fetch(`/api/chats/${chatId}/side-chats`, { cache: "no-store" }).catch(() => null);
		if (!mounted.current) return;
		if (!res?.ok) { setLoadFailed(true); return; }
		const listed = (await res.json()) as { threads: SideChatThread[]; answering: Record<string, string> };
		if (!mounted.current) return;
		setLoaded(true);
		if (before === revision.current) setThreads(listed.threads);
		// Answers started in another window, or before this page was opened.
		for (const [id, sofar] of Object.entries(listed.answering)) {
			if (streams.current.has(id)) continue;
			setAnswering((held) => ({ ...held, [id]: sofar }));
			void follow((signal) => fetch(`/api/chats/${chatId}/side-chats/${id}`, { cache: "no-store", signal }), id).catch(() => {});
		}
	}, [chatId, follow]);

	const asked = useRef(false);
	if (active) asked.current = true;
	useEffect(() => { if (active) void refresh(); }, [active, refresh]);
	useServerEvent("side-chats-changed", (event) => { if (event.chatId === chatId && asked.current) void refresh(); });
	useServerResync(() => { if (asked.current) void refresh(); });
	useEffect(() => {
		mounted.current = true;
		const open = controllers.current;
		return () => {
			mounted.current = false;
			for (const controller of open) controller.abort();
			open.clear();
		};
	}, []);

	// The same question sent again after a lost connection must not be asked twice.
	const unconfirmed = useRef<{ key: string; requestId: string } | null>(null);
	/** Resolves true once the server has the question. */
	const ask = useCallback(async (input: SideDraft & { threadId?: string; anchorId?: string; retry?: boolean }, onThread: (id: string) => void): Promise<boolean> => {
		if (input.threadId && streams.current.has(input.threadId)) return false; // a second click
		const key = JSON.stringify([input.threadId, input.text, input.quotes, input.retry]);
		const requestId = unconfirmed.current?.key === key ? unconfirmed.current.requestId : newMessageId();
		unconfirmed.current = { key, requestId };
		setError(null);
		if (!input.retry) setSending({ text: input.text, quotes: input.quotes });
		return new Promise((resolve) => {
			let saved = false;
			const settle = () => { if (mounted.current) setSending(null); };
			follow((signal) => fetch(`/api/chats/${chatId}/side-chats`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				signal,
				body: JSON.stringify({
					requestId,
					...(input.threadId ? { threadId: input.threadId } : input.anchorId ? { anchor: { messageId: input.anchorId } } : {}),
					...(input.retry ? { retry: true } : { text: input.text, quotes: input.quotes }),
				}),
			}), input.threadId, (id) => {
				saved = true;
				unconfirmed.current = null;
				settle();
				onThread(id);
				resolve(true);
			}).catch((reason: unknown) => {
				if (!mounted.current) return;
				// The question is safe with the server: pick the answer up from there.
				if (saved && (reason instanceof SideStreamLost || reason instanceof TypeError)) void refresh();
				else setError(reason instanceof TypeError ? "Your question couldn't be sent. Check your connection and try again." : (reason as Error).message);
				if (!saved) { settle(); resolve(false); }
			});
		});
	}, [chatId, follow, refresh]);

	const stop = useCallback((threadId: string) => {
		void fetch(`/api/chats/${chatId}/side-chats/${threadId}/stop`, { method: "POST" }).catch(() => {});
	}, [chatId]);

	return { threads, loaded, answering, sending, error: error ?? (loadFailed && !loaded ? "Your earlier questions couldn't be loaded. Close this and open it again." : null), clearError: useCallback(() => setError(null), []), ask, stop };
}
