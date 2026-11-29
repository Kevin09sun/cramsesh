"use client";
import { useCallback, useEffect, useState } from "react";
import {
	STARTING_PLACES_MAX,
	normalizeBrowserUrl,
	normalizeStartingPlaceName,
	type ClassMap,
	type StartingPlace,
	type UserSettings,
} from "@/src/core";
import { useServerEvent } from "@/components/server-events";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { useBrowserPanel } from "@/components/browser-panel";
import { SettingsGroup } from "./controls";

const FIELD = "h-7 min-w-0 rounded-sm border border-border bg-background px-2 font-ui text-xs text-foreground outline-none placeholder:text-muted-foreground/60";
const SMALL_BUTTON = "cursor-pointer disabled:cursor-not-allowed";

async function errorOf(response: Response, fallback: string): Promise<string> {
	const body = (await response.json().catch(() => ({}))) as { error?: string };
	return body.error ?? fallback;
}

/** Settings → Browser: Cramsesh's own Chrome and where the owner's classes live. */
export function BrowserSection() {
	const { status, act, setPanelOpen } = useBrowserPanel();
	const [busy, setBusy] = useState(false);
	const [places, setPlaces] = useState<StartingPlace[]>([]);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [name, setName] = useState("");
	const [url, setUrl] = useState("");
	const [error, setError] = useState<string | null>(null);

	const readPlaces = useCallback(async () => {
		try {
			const response = await fetch("/api/settings", { cache: "no-store" });
			if (!response.ok) throw new Error();
			const body = await response.json() as { settings: UserSettings | null };
			setPlaces(body.settings?.browser?.startingPlaces ?? []);
			setLoaded(true);
		} catch {
			setError("Couldn't load your browser settings.");
		}
	}, []);
	useEffect(() => { void readPlaces(); }, [readPlaces]);
	useSettingsSaved((section) => { if (section === "browser") void readPlaces(); });

	// Class maps (stage 4): where the agent found each class, as the learner confirmed.
	const [classes, setClasses] = useState<ClassMap[]>([]);
	const readClasses = useCallback(async () => {
		try {
			const response = await fetch("/api/browser/maps", { cache: "no-store" });
			if (response.ok) setClasses(((await response.json()) as { classes: ClassMap[] }).classes);
		} catch { /* keep the last list */ }
	}, []);
	useEffect(() => { void readClasses(); }, [readClasses]);
	useServerEvent("browser-changed", () => void readClasses());
	const removeClass = async (id: string) => {
		try {
			const response = await fetch(`/api/browser/maps/${encodeURIComponent(id)}`, { method: "DELETE" });
			if (!response.ok) throw new Error();
			setClasses((list) => list.filter((c) => c.id !== id));
		} catch {
			setError("Couldn't remove that class.");
		}
	};

	const run = async (path: string, body?: object) => {
		setBusy(true);
		const failure = await act(path, body);
		setError(failure);
		setBusy(false);
		// Opening shows the live view; the real window stays out of the way.
		if (failure === null && path === "/api/browser/open") setPanelOpen(true);
	};

	const save = async (next: StartingPlace[]): Promise<boolean> => {
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/settings/browser", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ startingPlaces: next }),
			});
			if (!response.ok) throw new Error(await errorOf(response, "Couldn't save."));
			const body = await response.json() as { settings: UserSettings };
			setPlaces(body.settings.browser?.startingPlaces ?? []);
			notifySettingsSaved("browser");
			return true;
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : "Couldn't save.");
			return false;
		} finally {
			setSaving(false);
		}
	};

	const add = async () => {
		const cleanName = normalizeStartingPlaceName(name);
		const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(url.trim()) ? url.trim() : `https://${url.trim()}`;
		const cleanUrl = normalizeBrowserUrl(withScheme);
		if (cleanName === null) return setError("Give the place a name, like \"Canvas\".");
		if (cleanUrl === null) return setError("That doesn't look like a web address.");
		if (await save([...places, { name: cleanName, url: cleanUrl }])) {
			setName("");
			setUrl("");
		}
	};

	const open = status?.open === true;
	const unavailable = status !== null && !status.available;

	return <div data-testid="browser-settings">
		<SettingsGroup label="Your browser">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<span className="min-w-0">
					<span className="block font-prose text-(length:--lh-prose-size)">Cramsesh&apos;s own Chrome</span>
					<span className="block text-xs text-muted-foreground/70">
						{unavailable
							? "Google Chrome isn't installed on this computer."
							: "Sign in to your class sites and Google accounts here once. They stay signed in."}
					</span>
				</span>
				<span className="flex items-center gap-2">
					<span role="status" className="text-xs text-muted-foreground">{status === null ? "" : open ? "Open" : "Closed"}</span>
					<Button
						type="button" size="xs" variant="outline" className={SMALL_BUTTON}
						disabled={busy || unavailable || status === null}
						onClick={() => void run(open ? "/api/browser/close" : "/api/browser/open")}
						data-testid="browser-toggle"
					>{busy ? "Working…" : open ? "Close browser" : "Open browser"}</Button>
				</span>
			</div>
		</SettingsGroup>

		<SettingsGroup label="Where your classes live">
			<p className="text-xs text-muted-foreground/70">The tutor starts here when it looks for a class&apos;s materials.</p>
			{places.length > 0 && <ul className="flex flex-col gap-1" data-testid="starting-places">
				{places.map((place, index) => <li key={`${place.url}-${index}`} className="flex flex-wrap items-center justify-between gap-x-3 py-0.5">
					<span className="min-w-0 flex-1 basis-32">
						<span className="block truncate font-prose text-(length:--lh-prose-size)">{place.name}</span>
						<span className="block truncate text-xs text-muted-foreground/70">{place.url}</span>
					</span>
					<span className="flex shrink-0 items-center gap-1">
						<Button type="button" size="xs" variant="ghost" className={SMALL_BUTTON}
							disabled={busy || unavailable} onClick={() => void run("/api/browser/open", { url: place.url })}>Open</Button>
						<Button type="button" size="xs" variant="ghost" className={SMALL_BUTTON}
							disabled={saving} onClick={() => void save(places.filter((_, i) => i !== index))}
							aria-label={`Remove ${place.name}`}>Remove</Button>
					</span>
				</li>)}
			</ul>}
			{places.length < STARTING_PLACES_MAX && <form
				className="flex flex-wrap items-center gap-2"
				data-testid="starting-place-add"
				onSubmit={(event) => { event.preventDefault(); void add(); }}
			>
				<input className={`${FIELD} w-28`} value={name} onChange={(e) => setName(e.target.value)}
					placeholder="Canvas" aria-label="Name" disabled={!loaded} />
				<input className={`${FIELD} w-full sm:w-auto sm:min-w-40 sm:flex-1`} value={url} onChange={(e) => setUrl(e.target.value)}
					placeholder="yourschool.instructure.com" aria-label="Web address" disabled={!loaded} />
				<Button type="submit" size="xs" variant="outline" className={SMALL_BUTTON}
					disabled={!loaded || saving || name.trim() === "" || url.trim() === ""}>Add</Button>
			</form>}
		</SettingsGroup>

		{classes.length > 0 && <SettingsGroup label="Your classes">
			<p className="text-xs text-muted-foreground/70">Where the agent found each class. It goes straight there next time.</p>
			<ul className="flex flex-col gap-1" data-testid="class-maps">
				{classes.map((c) => <li key={c.id} className="flex items-start justify-between gap-3 py-0.5">
					<span className="min-w-0">
						<span className="block truncate font-prose text-(length:--lh-prose-size)">{c.name}</span>
						<span className="block truncate text-xs text-muted-foreground/70">{c.entries.map((e) => `${e.site}: ${e.what}`).join(" · ")}</span>
					</span>
					<Button type="button" size="xs" variant="ghost" className={SMALL_BUTTON} onClick={() => void removeClass(c.id)} aria-label={`Remove ${c.name}`}>Remove</Button>
				</li>)}
			</ul>
		</SettingsGroup>}
		{error && <p role="alert" className="mt-3 text-xs text-red-400">{error}</p>}
	</div>;
}
