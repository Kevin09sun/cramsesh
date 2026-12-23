"use client";
import { useCallback, useEffect, useState } from "react";
import type { PhoneAccessStatus } from "@/src/core";
import { useOnOtherDevice } from "@/components/other-device";
import { notifySettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { SettingsRow, Toggle } from "./controls.tsx";

export const PHONE_HINT = "Open Cramsesh on your phone through Tailscale. Only your own devices can use the link. Works while this computer is awake. Closing the window keeps Cramsesh running for your phone.";

/** What the owner sees under the switch, per link state. */
export function phoneStatusText(status: PhoneAccessStatus | null): string | null {
	switch (status?.state) {
		case "starting": return "Setting up your link…";
		case "on": return "On your phone, connect Tailscale, then open:";
		case "not-installed": return "Install Tailscale on this computer and on your phone, and sign in to the same account on both.";
		case "signed-out": return "Open Tailscale on this computer and sign in.";
		case "failed": return status.enableUrl ? "Your Tailscale account needs HTTPS sharing turned on." : "Tailscale couldn’t create the link. Make sure Tailscale is running.";
		default: return null;
	}
}

/** General → "Use on your phone" (src/server/phone-access.ts). Shown only on
 *  the computer itself: turning it off from the phone would cut the phone off. */
export function PhoneAccessSettings() {
	const otherDevice = useOnOtherDevice();
	const [enabled, setEnabled] = useState(false);
	const [status, setStatus] = useState<PhoneAccessStatus | null>(null);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [copied, setCopied] = useState(false);

	const read = useCallback(async () => {
		try {
			const response = await fetch("/api/phone-access", { cache: "no-store" });
			if (!response.ok) throw new Error("status unavailable");
			const body = await response.json() as { enabled: boolean; status: PhoneAccessStatus };
			setEnabled(body.enabled);
			setStatus(body.status);
			setLoaded(true);
			setError(null);
		} catch {
			setError("Couldn’t check the phone link. Try again.");
		}
	}, []);
	useEffect(() => { if (!otherDevice) void read(); }, [otherDevice, read]);
	// The link comes up a moment after launch; follow it until it settles.
	useEffect(() => {
		if (status?.state !== "starting") return;
		const timer = setTimeout(() => void read(), 1000);
		return () => clearTimeout(timer);
	}, [status, read]);

	const save = async (next: boolean) => {
		setSaving(true);
		setError(null);
		setCopied(false);
		if (next) setStatus({ state: "starting" });
		try {
			const response = await fetch("/api/settings/phone", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: next }) });
			if (!response.ok) throw new Error("settings write failed");
			notifySettingsSaved("phone");
			await read();
		} catch {
			setError("Couldn’t save. Try again.");
			await read();
		} finally {
			setSaving(false);
		}
	};

	if (otherDevice) return null;
	const text = enabled ? phoneStatusText(status) : null;
	const url = enabled && status?.state === "on" ? status.url : null;
	const retry = enabled && (status?.state === "not-installed" || status?.state === "signed-out" || status?.state === "failed");
	return (
		<>
			<SettingsRow label="Use on your phone" hint={PHONE_HINT} testid="row-phone-access">
				<Toggle checked={enabled} disabled={!loaded || saving} label="Use on your phone" onChange={(next) => void save(next)} />
			</SettingsRow>
			{(text || error) && (
				<div className="-mt-1 space-y-2 pb-1 text-xs text-muted-foreground" data-testid="phone-access-status">
					{text && <p role="status">{text}</p>}
					{url && (
						<div className="flex flex-wrap items-center gap-2">
							<code className="select-all break-all rounded-sm border border-border bg-background px-1.5 py-0.5 font-mono text-foreground" data-testid="phone-access-url">{url}</code>
							<Button type="button" size="xs" variant="outline" className="cursor-pointer" onClick={() => {
								void navigator.clipboard?.writeText(url).then(() => setCopied(true), () => setCopied(false));
							}}>{copied ? "Copied" : "Copy"}</Button>
						</div>
					)}
					{status?.state === "not-installed" && enabled && <a href="https://tailscale.com/download" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-foreground">Get Tailscale ↗</a>}
					{status?.state === "failed" && status.enableUrl && enabled && <a href={status.enableUrl} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-foreground">Turn it on ↗</a>}
					{retry && <div><Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={saving} onClick={() => void save(true)}>Try again</Button></div>}
					{error && <p role="alert" className="text-red-400">{error}</p>}
				</div>
			)}
		</>
	);
}
