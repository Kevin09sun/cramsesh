"use client";
/**
 * The live view of Cramsesh's own Chrome (browser agent, stage 2): a panel
 * on the right of any page. It shows the active tab as a live picture
 * (GET /api/browser/view), forwards the owner's clicks, scrolling and
 * typing into it, and carries tabs, back/forward/reload, an address field,
 * page dialogs and the "Show real window" escape hatch. The real Chrome
 * window stays parked off-screen until a sign-in needs it.
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { ArrowLeftIcon, ArrowRightIcon, GlobeIcon, PlusIcon, RotateCwIcon, XIcon } from "lucide-react";
import type { BrowserInput, BrowserStatus } from "@/src/core";
import { useServerEvent, useServerResync } from "@/components/server-events";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

// ─── Shared state: status + panel open ──────────────────────────────────────

interface BrowserPanelApi {
	status: BrowserStatus | null;
	panelOpen: boolean;
	setPanelOpen: (open: boolean) => void;
	refresh: () => Promise<void>;
	/** POST an action; resolves to an error message or null. */
	act: (path: string, body?: object) => Promise<string | null>;
}

const BrowserPanelContext = createContext<BrowserPanelApi | null>(null);

export function useBrowserPanel(): BrowserPanelApi {
	const api = useContext(BrowserPanelContext);
	if (!api) throw new Error("useBrowserPanel requires <BrowserPanelProvider>");
	return api;
}

async function postJson(path: string, body: object): Promise<Response> {
	return fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

export function BrowserPanelProvider({ children }: { children: React.ReactNode }) {
	const [status, setStatus] = useState<BrowserStatus | null>(null);
	const [panelOpen, setPanelOpen] = useState(false);
	const refresh = useCallback(async () => {
		try {
			const response = await fetch("/api/browser", { cache: "no-store" });
			if (response.ok) setStatus(await response.json() as BrowserStatus);
		} catch { /* keep the last known status; the next event heals it */ }
	}, []);
	useEffect(() => { void refresh(); }, [refresh]);
	// A browsing run starting (or asking for the learner) opens the panel, so
	// the learner can watch or step in without hunting for it.
	const agentKey = status?.agent ? `${status.agent.chatId}|${status.agent.goal}|${status.agent.waitingFor ?? ""}` : null;
	useEffect(() => { if (agentKey) setPanelOpen(true); }, [agentKey]);
	useServerEvent("browser-changed", () => void refresh());
	useServerResync(() => void refresh());
	const act = useCallback(async (path: string, body?: object) => {
		try {
			const response = await postJson(path, body ?? {});
			const payload = await response.json().catch(() => ({})) as BrowserStatus & { error?: string };
			if (!response.ok) return payload.error ?? "Something went wrong with the browser.";
			if (typeof payload.open === "boolean") setStatus(payload);
			return null;
		} catch {
			return "Couldn't reach Cramsesh.";
		}
	}, []);
	return <BrowserPanelContext.Provider value={{ status, panelOpen, setPanelOpen, refresh, act }}>
		{children}
	</BrowserPanelContext.Provider>;
}

// ─── The panel ──────────────────────────────────────────────────────────────

/** A typed address → a URL: a web address gets https://, anything else is a search. */
export function addressToUrl(text: string): string | null {
	const value = text.trim();
	if (value === "") return null;
	if (/^https?:\/\//i.test(value)) return value;
	if (!/\s/.test(value) && /^[^/]+\.[a-z]{2,}(?::\d+)?(\/.*)?$/i.test(value)) return `https://${value}`;
	return `https://www.google.com/search?q=${encodeURIComponent(value)}`;
}

function modifiersOf(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
	return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

const BUTTONS: Record<number, "left" | "middle" | "right"> = { 0: "left", 1: "middle", 2: "right" };

export function BrowserPanel() {
	const { status, panelOpen, setPanelOpen, act } = useBrowserPanel();
	const [error, setError] = useState<string | null>(null);
	const [address, setAddress] = useState("");
	const [editingAddress, setEditingAddress] = useState(false);
	const [promptText, setPromptText] = useState("");
	const [busy, setBusy] = useState(false);
	const [viewKey, setViewKey] = useState(0);
	const viewRef = useRef<HTMLImageElement | null>(null);
	const lastMove = useRef(0);
	const pressed = useRef(false);

	const open = status?.open === true;
	const activeTab = status?.tabs.find((t) => t.active) ?? null;

	// A new stream after (re)opening: the old one ended with the browser.
	useEffect(() => { if (open) setViewKey((k) => k + 1); }, [open]);
	useEffect(() => { if (!editingAddress) setAddress(activeTab?.url ?? ""); }, [activeTab?.url, editingAddress]);
	useEffect(() => { setPromptText(status?.dialog?.defaultPrompt ?? ""); }, [status?.dialog]);

	const run = async (path: string, body?: object) => {
		setBusy(true);
		const failure = await act(path, body);
		setError(failure);
		setBusy(false);
	};
	const send = (input: BrowserInput) => {
		void postJson("/api/browser/act", { action: "input", input }).then(async (response) => {
			if (!response.ok) setError(((await response.json().catch(() => ({}))) as { error?: string }).error ?? null);
		}).catch(() => {});
	};
	const point = (e: { clientX: number; clientY: number }) => {
		const box = viewRef.current?.getBoundingClientRect();
		if (!box || box.width === 0 || box.height === 0) return null;
		const clamp = (v: number) => Math.min(1, Math.max(0, v));
		return { x: clamp((e.clientX - box.left) / box.width), y: clamp((e.clientY - box.top) / box.height) };
	};

	if (!panelOpen) return null;

	return <aside
		data-testid="browser-panel"
		aria-label="Browser"
		className="lh-docked-panel fixed inset-0 z-40 flex flex-col border-border bg-background md:static md:inset-auto md:z-auto md:h-dvh md:w-[min(46vw,720px)] md:min-w-[360px] md:shrink-0 md:border-l"
	>
		<header className="lh-drag lh-wco-gutter flex h-15 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
			<span className="flex items-center gap-1.5 text-xs text-muted-foreground">
				<GlobeIcon className="size-3" /> Browser
			</span>
			<button type="button" aria-label="Close browser panel" className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
				onClick={() => setPanelOpen(false)}><XIcon className="size-4" /></button>
		</header>

		{!open && <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
			<p className="font-prose text-(length:--lh-prose-size)">Cramsesh&apos;s browser is closed.</p>
			<p className="text-xs text-muted-foreground">
				{status && !status.available ? "Google Chrome isn't installed on this computer." : "Open it to sign in to your class sites, or to watch the tutor browse."}
			</p>
			<Button type="button" size="sm" variant="outline" className="cursor-pointer" disabled={busy || (status !== null && !status.available)}
				onClick={() => void run("/api/browser/open")} data-testid="browser-panel-open">{busy ? "Opening…" : "Open browser"}</Button>
		</div>}

		{open && status && <>
			<nav aria-label="Tabs" className="flex items-center gap-1 overflow-x-auto border-b border-border px-2 py-1">
				{status.tabs.map((tab) => <span key={tab.id} className={cn(
					"group flex max-w-44 min-w-0 shrink-0 items-center gap-1 rounded-md pl-2 pr-1 py-1 text-xs",
					tab.active ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60",
				)}>
					<button type="button" className="min-w-0 truncate" title={tab.url}
						onClick={() => void run("/api/browser/act", { action: "activate-tab", id: tab.id })}>{tab.title || tab.url || "New tab"}</button>
					<button type="button" aria-label={`Close ${tab.title || "tab"}`} className="rounded-sm p-0.5 opacity-60 hover:bg-background hover:opacity-100"
						onClick={() => void run("/api/browser/act", { action: "close-tab", id: tab.id })}><XIcon className="size-3" /></button>
				</span>)}
				<button type="button" aria-label="New tab" className="shrink-0 rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
					onClick={() => void run("/api/browser/act", { action: "new-tab" })}><PlusIcon className="size-3.5" /></button>
			</nav>

			<form className="flex items-center gap-1 border-b border-border px-2 py-1.5" onSubmit={(e) => {
				e.preventDefault();
				const url = addressToUrl(address);
				setEditingAddress(false);
				if (url) void run("/api/browser/act", { action: "navigate", url });
			}}>
				<button type="button" aria-label="Back" className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
					onClick={() => void run("/api/browser/act", { action: "back" })}><ArrowLeftIcon className="size-3.5" /></button>
				<button type="button" aria-label="Forward" className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
					onClick={() => void run("/api/browser/act", { action: "forward" })}><ArrowRightIcon className="size-3.5" /></button>
				<button type="button" aria-label="Reload" className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
					onClick={() => void run("/api/browser/act", { action: "reload" })}><RotateCwIcon className="size-3.5" /></button>
				<input value={address} aria-label="Address" spellCheck={false}
					onFocus={(e) => { setEditingAddress(true); e.currentTarget.select(); }}
					onBlur={() => setEditingAddress(false)}
					onChange={(e) => setAddress(e.target.value)}
					className="h-7 min-w-0 flex-1 rounded-sm border border-border bg-background px-2 font-ui text-xs text-foreground outline-none" />
			</form>

			{status.dialog && <div role="alertdialog" aria-label="Page message" className="flex flex-col gap-2 border-b border-border bg-accent/40 px-3 py-2">
				<p className="text-xs whitespace-pre-wrap">{status.dialog.message || "This page is asking you to confirm."}</p>
				{status.dialog.type === "prompt" && <input value={promptText} onChange={(e) => setPromptText(e.target.value)} aria-label="Answer"
					className="h-7 rounded-sm border border-border bg-background px-2 text-xs outline-none" />}
				<span className="flex gap-2">
					<Button type="button" size="xs" variant="outline" className="cursor-pointer"
						onClick={() => void run("/api/browser/act", { action: "dialog", accept: true, promptText })}>OK</Button>
					{status.dialog.type !== "alert" && <Button type="button" size="xs" variant="ghost" className="cursor-pointer"
						onClick={() => void run("/api/browser/act", { action: "dialog", accept: false })}>Cancel</Button>}
				</span>
			</div>}

			{status.needsWindow && !status.windowShown && <div role="status" className="flex items-center justify-between gap-2 border-b border-border bg-accent/40 px-3 py-2 text-xs">
				<span>{status.needsWindow}</span>
				<Button type="button" size="xs" variant="outline" className="shrink-0 cursor-pointer"
					onClick={() => void run("/api/browser/act", { action: "show-window" })}>Show real window</Button>
			</div>}

			<div
				className="relative min-h-0 flex-1 overflow-auto bg-muted/30 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
				tabIndex={0}
				data-testid="browser-view"
				onKeyDown={(e) => {
					if (e.target !== e.currentTarget) return;
					e.preventDefault();
					send({ kind: "key", type: "down", key: e.key, code: e.code, ...(e.key.length === 1 && !e.ctrlKey && !e.metaKey ? { text: e.key } : {}), modifiers: modifiersOf(e) });
				}}
				onKeyUp={(e) => {
					if (e.target !== e.currentTarget) return;
					e.preventDefault();
					send({ kind: "key", type: "up", key: e.key, code: e.code, modifiers: modifiersOf(e) });
				}}
				onPaste={(e) => {
					const text = e.clipboardData.getData("text/plain");
					if (text) { e.preventDefault(); send({ kind: "text", text: text.slice(0, 2000) }); }
				}}
			>
				{/* eslint-disable-next-line @next/next/no-img-element -- a live JPEG stream, not an optimizable image */}
				<img
					key={viewKey}
					ref={viewRef}
					src={`/api/browser/view?v=${viewKey}`}
					alt={activeTab ? `Live view of ${activeTab.title || activeTab.url}` : "Live view"}
					draggable={false}
					className="block h-auto w-full cursor-default select-none"
					onPointerDown={(e) => {
						const p = point(e); if (!p) return;
						e.currentTarget.parentElement?.focus();
						e.currentTarget.setPointerCapture(e.pointerId);
						pressed.current = true;
						send({ kind: "mouse", type: "down", ...p, button: BUTTONS[e.button] ?? "left", clickCount: Math.min(3, Math.max(1, e.detail)), modifiers: modifiersOf(e) });
					}}
					onPointerUp={(e) => {
						const p = point(e); if (!p) return;
						pressed.current = false;
						send({ kind: "mouse", type: "up", ...p, button: BUTTONS[e.button] ?? "left", clickCount: Math.min(3, Math.max(1, e.detail)), modifiers: modifiersOf(e) });
					}}
					onPointerMove={(e) => {
						const now = performance.now();
						if (now - lastMove.current < (pressed.current ? 30 : 80)) return;
						lastMove.current = now;
						const p = point(e); if (!p) return;
						send({ kind: "mouse", type: "move", ...p, button: pressed.current ? "left" : "none", clickCount: 0, modifiers: modifiersOf(e) });
					}}
					onWheel={(e) => {
						const p = point(e); if (!p) return;
						send({ kind: "wheel", ...p, deltaX: e.deltaX, deltaY: e.deltaY, modifiers: modifiersOf(e) });
					}}
					onContextMenu={(e) => e.preventDefault()}
				/>
			</div>

			{status.agent?.waitingFor && status.controller === "owner" && <div role="status" data-testid="browser-agent-request"
				className="flex flex-col gap-2 border-t border-border bg-accent/40 px-3 py-2 text-xs">
				<span><strong className="font-medium">The browsing agent needs you:</strong> {status.agent.waitingFor}</span>
				<span className="text-muted-foreground">Do it here in the page (or in the real window), then press Hand back.</span>
			</div>}
			<footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-2 text-xs text-muted-foreground">
				<span role="status" className="min-w-0">{
					!status.agent ? "You're driving."
						: status.controller === "agent" ? `The browsing agent is driving: ${status.agent.activity}. Click in the page to take over.`
							: status.agent.waitingFor ? "The browsing agent is waiting for you."
								: "You're driving. The browsing agent is paused."
				}</span>
				<span className="flex shrink-0 items-center gap-1">
					{status.agent && status.controller === "owner" && <Button type="button" size="xs" variant="outline" className="cursor-pointer"
						onClick={() => void run("/api/browser/act", { action: "hand-back" })} data-testid="browser-hand-back">Hand back</Button>}
					<Button type="button" size="xs" variant="ghost" className="cursor-pointer"
						onClick={() => void run("/api/browser/act", { action: status.windowShown ? "hide-window" : "show-window" })}
						data-testid="browser-window-toggle">{status.windowShown ? "Hide real window" : "Show real window"}</Button>
				</span>
			</footer>
		</>}
		{error && <p role="alert" className="border-t border-border px-3 py-2 text-xs text-red-400">{error}</p>}
	</aside>;
}

/** The sidebar door: toggles the panel; a dot while the browser is open. */
export function BrowserDoor({ className }: { className: string }) {
	const { status, panelOpen, setPanelOpen } = useBrowserPanel();
	return <button type="button" data-testid="browser-link" className={className} aria-pressed={panelOpen}
		onClick={() => setPanelOpen(!panelOpen)}>
		<GlobeIcon className="size-3" />
		Browser
		{status?.open && <span aria-label="open" className="ml-auto size-1.5 rounded-full bg-primary" />}
		<span className="sr-only">show Cramsesh&apos;s browser</span>
	</button>;
}
