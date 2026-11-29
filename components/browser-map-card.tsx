"use client";
/**
 * A class map the browsing agent proposed (browser agent stage 4): where one
 * class's materials live. The learner confirms it as is, fixes it, or drops
 * it; a confirmed map lets later runs go straight there.
 */
import { useCallback, useEffect, useState } from "react";
import { normalizeBrowserUrl, type ClassMap, type ClassMapEntry } from "@/src/core";
import { useServerEvent } from "@/components/server-events";
import { Button } from "@/components/ui/button";

const FIELD = "h-7 min-w-0 rounded-sm border border-border bg-background px-2 font-ui text-xs text-foreground outline-none placeholder:text-muted-foreground/60";

type Proposal = { name: string; entries: ClassMapEntry[] };

/** Same class, same places (order-insensitive) — the proposal is already saved. */
export function sameMap(a: Proposal, b: Proposal): boolean {
	if (a.name.trim().toLowerCase() !== b.name.trim().toLowerCase() || a.entries.length !== b.entries.length) return false;
	const key = (e: ClassMapEntry) => [e.site, e.account ?? "", e.page, e.what].join("\u0001").toLowerCase();
	const left = a.entries.map(key).sort();
	const right = b.entries.map(key).sort();
	return left.every((k, i) => k === right[i]);
}

export function BrowserMapCard({ proposal }: { proposal: Proposal }) {
	const [draft, setDraft] = useState<Proposal>(proposal);
	const [editing, setEditing] = useState(false);
	const [state, setState] = useState<"open" | "saving" | "saved" | "dropped">("open");
	const [error, setError] = useState<string | null>(null);

	// A map confirmed earlier (or in another tab) shows as saved.
	// Keyed on the proposal's content, not its object identity: a re-render
	// with an equal proposal must not refetch.
	const proposalKey = JSON.stringify(proposal);
	const check = useCallback(async () => {
		try {
			const response = await fetch("/api/browser/maps", { cache: "no-store" });
			if (!response.ok) return;
			const { classes } = await response.json() as { classes: ClassMap[] };
			if (classes.some((c) => sameMap(c, proposal))) setState((s) => (s === "open" ? "saved" : s));
		} catch { /* the card still works without the check */ }
	}, [proposalKey]);
	useEffect(() => { void check(); }, [check]);
	useServerEvent("browser-changed", () => void check());

	const save = async () => {
		const entries = draft.entries.filter((e) => e.site.trim() && e.page.trim() && e.what.trim());
		if (!draft.name.trim() || entries.length === 0) return setError("Give the class a name and at least one place.");
		if (entries.some((e) => normalizeBrowserUrl(e.page) === null)) return setError("Each place needs a web address starting with https://");
		setState("saving");
		setError(null);
		try {
			const response = await fetch("/api/browser/maps", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: draft.name, entries }),
			});
			if (!response.ok) throw new Error(((await response.json().catch(() => ({}))) as { error?: string }).error ?? "Couldn't save.");
			setState("saved");
			setEditing(false);
		} catch (failure) {
			setState("open");
			setError(failure instanceof Error ? failure.message : "Couldn't save.");
		}
	};

	const update = (index: number, patch: Partial<ClassMapEntry>) =>
		setDraft((d) => ({ ...d, entries: d.entries.map((e, i) => (i === index ? { ...e, ...patch } : e)) }));

	if (state === "dropped") {
		return <p className="text-xs text-muted-foreground" data-testid="browser-map-dropped">Not saved: where {proposal.name} lives.</p>;
	}

	return <div className="rounded-xl border bg-card p-4 text-card-foreground" data-testid="browser-map-card">
		<div className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Where {draft.name || "this class"} lives</div>
		{!editing ? <ul className="flex flex-col gap-1.5 text-sm">
			{draft.entries.map((e, i) => <li key={i} className="min-w-0">
				<span className="font-medium">{e.site}</span>
				{e.account && <span className="text-muted-foreground"> · {e.account}</span>}
				<span> · {e.what}</span>
				<a href={e.page} target="_blank" rel="noreferrer" className="block truncate text-xs text-muted-foreground underline-offset-2 hover:underline">{e.page}</a>
			</li>)}
		</ul> : <div className="flex flex-col gap-2">
			<input className={`${FIELD} w-full`} value={draft.name} aria-label="Class name"
				onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} />
			{draft.entries.map((e, i) => <div key={i} className="flex flex-wrap items-center gap-1.5 rounded-md border border-border/60 p-2">
				<input className={`${FIELD} w-28`} value={e.site} aria-label="Site" placeholder="Canvas" onChange={(ev) => update(i, { site: ev.target.value })} />
				<input className={`${FIELD} w-40`} value={e.account ?? ""} aria-label="Account" placeholder="Account (optional)" onChange={(ev) => update(i, { account: ev.target.value || undefined })} />
				<input className={`${FIELD} w-full sm:w-auto sm:flex-1`} value={e.what} aria-label="What is there" placeholder="Modules → Unit 4" onChange={(ev) => update(i, { what: ev.target.value })} />
				<input className={`${FIELD} w-full`} value={e.page} aria-label="Web address" placeholder="https://…" onChange={(ev) => update(i, { page: ev.target.value })} />
				<button type="button" className="text-xs text-muted-foreground hover:text-foreground" onClick={() => setDraft((d) => ({ ...d, entries: d.entries.filter((_, j) => j !== i) }))}>Remove</button>
			</div>)}
		</div>}
		{error && <p role="alert" className="mt-2 text-xs text-red-400">{error}</p>}
		<div className="mt-3 flex flex-wrap items-center gap-2">
			{state === "saved"
				? <span role="status" className="text-xs text-muted-foreground">Saved. Next time the agent goes straight there.</span>
				: <>
					<Button type="button" size="xs" variant="outline" className="cursor-pointer" disabled={state === "saving"} onClick={() => void save()} data-testid="browser-map-save">
						{editing ? "Save" : "Looks right"}
					</Button>
					{!editing && <Button type="button" size="xs" variant="ghost" className="cursor-pointer" onClick={() => setEditing(true)}>Fix</Button>}
					<Button type="button" size="xs" variant="ghost" className="cursor-pointer" onClick={() => setState("dropped")}>Don&apos;t save</Button>
				</>}
		</div>
	</div>;
}
