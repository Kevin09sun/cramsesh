/**
 * "Use on your phone": opens this app to the owner's other devices on
 * their Tailscale network. Tailscale's own HTTPS proxy (`tailscale serve`,
 * tailnet only) forwards https://<this-computer>.<tailnet>.ts.net:8443 to
 * the app server on 127.0.0.1, which never listens anywhere else.
 *
 * Applied at server start (instrumentation.ts) and whenever the setting
 * changes. The desktop server's port changes every launch, so the proxy is
 * re-pointed each start. The resolved address and the owner's Tailscale
 * login live in process.env (LH_PHONE_HOST, LH_PHONE_LOGIN): the request
 * gate in proxy.ts reads them from there (src/server/desktop-access.ts).
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { PhoneAccessStatus } from "../core/contracts/phone-access.ts";
import { settingsStore } from "../store/settings.ts";

export type { PhoneAccessStatus };

/** 443 is often taken by the owner's other Tailscale shares. */
export const PHONE_PORT = 8443;

interface PhoneAccessState {
	status: PhoneAccessStatus;
	queue: Promise<unknown>;
}

const STATE = Symbol.for("cramsesh.phone-access");
function state(): PhoneAccessState {
	const global = globalThis as typeof globalThis & { [STATE]?: PhoneAccessState };
	return (global[STATE] ??= { status: { state: "off" }, queue: Promise.resolve() });
}

export function phoneAccessEnabled(): boolean {
	return settingsStore.readSettings()?.phone?.enabled === true;
}

export function phoneAccessStatus(): PhoneAccessStatus {
	return state().status;
}

/** The Tailscale command-line tool, or null when it is not installed. */
export function tailscaleBinary(
	env: Record<string, string | undefined> = process.env,
	platform: NodeJS.Platform = process.platform,
	exists: (file: string) => boolean = (file) => fs.existsSync(/* turbopackIgnore: true */ file),
): string | null {
	const paths = platform === "win32" ? path.win32 : path.posix;
	const name = platform === "win32" ? "tailscale.exe" : "tailscale";
	const onPath = (env.PATH ?? env.Path ?? "").split(paths.delimiter).filter(Boolean).map((dir) => paths.join(/* turbopackIgnore: true */ dir, name));
	const known = platform === "win32"
		? [paths.join(env.ProgramFiles ?? "C:\\Program Files", "Tailscale", "tailscale.exe")]
		: platform === "darwin"
			? ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"]
			: ["/usr/bin/tailscale", "/usr/local/bin/tailscale"];
	return [...onPath, ...known].find(exists) ?? null;
}

interface RunResult { ok: boolean; stdout: string; stderr: string }
type Runner = (bin: string, args: string[]) => Promise<RunResult>;

/** Exported for tests. Not execFile's own `timeout`: start-up can block this
 *  process for longer than the limit while the tool answers in milliseconds,
 *  and that timeout then throws the waiting answer away. Killing a process
 *  that already finished changes nothing, so its answer still arrives. */
export const runTool = (bin: string, args: string[], timeoutMs = 15_000): Promise<RunResult> => new Promise((resolve) => {
	const child = execFile(bin, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
		clearTimeout(timer);
		resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr) });
	});
	// `serve` waits for the owner when Serve is not yet enabled for the tailnet.
	const timer = setTimeout(() => child.kill(), timeoutMs);
});

/** This computer's tailnet name and the account it is signed in with. */
export function tailnetIdentity(statusJson: string): { host: string; login: string } | null {
	try {
		const status = JSON.parse(statusJson) as {
			BackendState?: string;
			Self?: { DNSName?: string; UserID?: number };
			User?: Record<string, { LoginName?: string }>;
		};
		if (status.BackendState !== "Running") return null;
		const name = status.Self?.DNSName?.replace(/\.$/, "").toLowerCase();
		const login = status.Self?.UserID === undefined ? undefined : status.User?.[String(status.Self.UserID)]?.LoginName;
		if (!name || !login) return null;
		return { host: `${name}:${PHONE_PORT}`, login };
	} catch {
		return null;
	}
}

function clearGate(env: Record<string, string | undefined>) {
	delete env.LH_PHONE_HOST;
	delete env.LH_PHONE_LOGIN;
}

/** One application of the setting. Exported for tests; use applyPhoneAccess. */
export async function applyOnce(
	enabled: boolean,
	options: { port: string; bin: string | null; runner?: Runner; env?: Record<string, string | undefined> },
): Promise<PhoneAccessStatus> {
	const env = options.env ?? process.env;
	const runner: Runner = options.runner ?? ((bin, args) => runTool(bin, args));
	clearGate(env);
	if (!options.bin) return enabled ? { state: "not-installed" } : { state: "off" };
	if (!enabled) {
		const off = await runner(options.bin, ["serve", `--https=${PHONE_PORT}`, "off"]);
		// Nothing to remove is the state we want.
		if (!off.ok && !/handler does not exist/i.test(off.stderr + off.stdout)) console.warn(`[phone] could not remove the Tailscale link: ${off.stderr.trim()}`);
		return { state: "off" };
	}
	// Without peers: a large tailnet's full listing is megabytes.
	const status = await runner(options.bin, ["status", "--json", "--peers=false"]);
	const identity = tailnetIdentity(status.stdout);
	if (!identity) {
		console.warn(`[phone] Tailscale reported no signed-in account${status.ok ? "" : `: ${status.stderr.trim() || "no answer"}`}`);
		return { state: "signed-out" };
	}
	const serve = await runner(options.bin, ["serve", "--bg", `--https=${PHONE_PORT}`, `http://127.0.0.1:${options.port}`]);
	if (!serve.ok) {
		const enableUrl = /https:\/\/login\.tailscale\.com\/\S+/.exec(serve.stdout + serve.stderr)?.[0];
		console.warn(`[phone] Tailscale refused the link: ${(serve.stderr || serve.stdout).trim()}`);
		return enableUrl ? { state: "failed", enableUrl } : { state: "failed" };
	}
	env.LH_PHONE_HOST = identity.host;
	env.LH_PHONE_LOGIN = identity.login;
	return { state: "on", url: `https://${identity.host}` };
}

/** Serialized: a quick off→on never interleaves two Tailscale commands. */
export function applyPhoneAccess(enabled: boolean): Promise<PhoneAccessStatus> {
	const current = state();
	// Synchronously, so a status read right after start-up never queues a second apply.
	if (enabled) current.status = { state: "starting" };
	const next = current.queue.then(async () => {
		current.status = await applyOnce(enabled, { port: process.env.PORT ?? "3000", bin: tailscaleBinary() });
		return current.status;
	});
	current.queue = next.catch(() => undefined);
	return next;
}

/** Server start: re-point the link at this launch's port. Never blocks startup. */
export function startPhoneAccess(): void {
	if (!phoneAccessEnabled()) return;
	void applyPhoneAccess(true).catch((error) => console.warn(`[phone] ${error}`));
}
