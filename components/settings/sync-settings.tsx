"use client";
import { useCallback, useEffect, useState } from "react";
import type { SyncAction, SyncStatus } from "@/src/core";
import { useOnOtherDevice } from "@/components/other-device";
import { Button } from "@/components/ui/button";
import { SettingsRow } from "./controls.tsx";

export const SYNC_HINT = "Sign in with Google on each of your computers to see the same sessions, tests and knowledge map on all of them. Your work is kept in your own Google Drive.";
export const SYNC_ON_HINT = "Your sessions, tests and knowledge map stay the same on all your computers. AI connections, settings and uploaded files stay on each computer. Signing out deletes nothing.";

const minutes = (iso: string, now: number): string => {
	const passed = Math.floor((now - Date.parse(iso)) / 60_000);
	if (passed < 2) return "just now";
	if (passed < 60) return `${passed} minutes ago`;
	return new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
};

/** The one line under the row, per state. */
export function syncStatusText(status: SyncStatus | null, now: number = Date.now()): { text: string; alert?: boolean } | null {
	if (status?.state === "signing-in") return { text: "Finish signing in on the Google page, then come back here." };
	if (status?.state === "signed-out") {
		switch (status.error) {
			case "no-access": return { text: "Cramsesh needs the Google Drive box ticked to sync. Sign in again and tick it.", alert: true };
			case "expired": return { text: "Your Google sign-in ran out. Sign in again to keep syncing.", alert: true };
			case "failed": return { text: "Google sign-in didn’t work. Try again.", alert: true };
			default: return null; // cancelled by the learner
		}
	}
	if (status?.state !== "on") return null;
	switch (status.problem) {
		case "offline": return { text: "No connection. You can keep studying. Changes sync when you’re back online." };
		case "busy": return { text: "Google Drive is busy. Trying again soon." };
		case "full": return { text: "Your Google storage is full. Free up space to keep syncing.", alert: true };
		case "update-app": return { text: "Another computer has a newer Cramsesh. Update this one to get everything.", alert: true };
		case "failed": return { text: "Some changes didn’t sync. Trying again soon.", alert: true };
	}
	if (!status.lastSyncedAt) return { text: "Syncing for the first time. This can take a few minutes." };
	return { text: status.syncing ? "Syncing…" : `Last synced ${minutes(status.lastSyncedAt, now)}.` };
}

/** General → "Sync across computers" (src/server/sync.ts). Shown only on the
 *  computer itself: the Google page would open there, not on the phone. */
export function SyncSettings() {
	const otherDevice = useOnOtherDevice();
	const [status, setStatus] = useState<SyncStatus | null>(null);
	const [acting, setActing] = useState(false);
	const [error, setError] = useState(false);

	const read = useCallback(async () => {
		try {
			const response = await fetch("/api/sync", { cache: "no-store" });
			if (response.ok) setStatus(await response.json() as SyncStatus);
		} catch { /* the next look answers */ }
	}, []);
	const following = status?.state === "signing-in" || status?.state === "on";
	useEffect(() => { if (!otherDevice) void read(); }, [otherDevice, read]);
	useEffect(() => {
		if (!following || otherDevice) return;
		const timer = setInterval(() => void read(), 2000);
		return () => clearInterval(timer);
	}, [following, otherDevice, read]);

	const act = async (action: SyncAction) => {
		setActing(true);
		setError(false);
		try {
			const response = await fetch("/api/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) });
			if (!response.ok) throw new Error("sync action failed");
			const next = await response.json() as SyncStatus;
			setStatus(next);
			if (action === "sign-in" && next.state === "signing-in") window.open(next.url, "_blank", "noopener,noreferrer");
		} catch {
			setError(true);
		} finally {
			setActing(false);
		}
	};

	if (otherDevice || !status || status.state === "unavailable") return null;
	const line = syncStatusText(status);
	const button = (label: string, action: SyncAction, disabled = false) => (
		<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={acting || disabled} onClick={() => void act(action)}>{label}</Button>
	);
	return (
		<>
			<SettingsRow label="Sync across computers" hint={status.state === "on" ? SYNC_ON_HINT : SYNC_HINT} testid="row-sync">
				{status.state === "signed-out" && button("Sign in with Google", "sign-in")}
				{status.state === "signing-in" && button("Cancel", "cancel")}
				{status.state === "on" && button("Sign out", "sign-out")}
			</SettingsRow>
			{(line || error) && (
				<div className="-mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 pb-1 text-xs text-muted-foreground" data-testid="sync-status">
					{status.state === "on" && status.email && <span className="break-all">{status.email}</span>}
					{line && <span role={line.alert ? "alert" : "status"} className={line.alert ? "text-red-400" : undefined}>{line.text}</span>}
					{status.state === "signing-in" && <a href={status.url} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-foreground">Open the Google page again ↗</a>}
					{status.state === "on" && button("Sync now", "sync", status.syncing)}
					{error && <span role="alert" className="text-red-400">That didn’t work. Try again.</span>}
				</div>
			)}
		</>
	);
}
