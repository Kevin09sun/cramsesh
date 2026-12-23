/** "Use on your phone": the Tailscale link (src/server/phone-access.ts) and
 *  the phone's upload path in the attach button. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyOnce, PHONE_PORT, runTool, tailnetIdentity, tailscaleBinary } from "../src/server/phone-access.ts";
import { UPLOAD_FAILED, uploadFiles, UploadRefused } from "../components/attach-files-button.tsx";
import { onOtherDevice } from "../components/other-device.ts";
import { phoneStatusText } from "../components/settings/phone-access.tsx";
import { MAX_UPLOAD_BYTES, UPLOAD_TOO_LARGE } from "../lib/upload-limits.ts";

const status = (over: Record<string, unknown> = {}) => JSON.stringify({
	BackendState: "Running",
	Self: { DNSName: "PC.tail-fixture.ts.net.", UserID: 42 },
	User: { 42: { LoginName: "owner@example.test" } },
	...over,
});

test("tailnet identity: this computer's name with the phone port, and the signed-in account", () => {
	assert.deepEqual(tailnetIdentity(status()), { host: `pc.tail-fixture.ts.net:${PHONE_PORT}`, login: "owner@example.test" });
	assert.equal(tailnetIdentity(status({ BackendState: "NeedsLogin" })), null);
	assert.equal(tailnetIdentity(status({ User: {} })), null);
	assert.equal(tailnetIdentity("not json"), null);
});

test("turning on points Tailscale at this launch's port and opens the gate; failures leave it shut", async () => {
	const calls: string[][] = [];
	const env: Record<string, string | undefined> = {};
	const ok = (stdout = "") => ({ ok: true, stdout, stderr: "" });
	const result = await applyOnce(true, { port: "51234", bin: "tailscale", env, runner: async (_bin, args) => { calls.push(args); return args[0] === "status" ? ok(status()) : ok(); } });
	assert.deepEqual(result, { state: "on", url: `https://pc.tail-fixture.ts.net:${PHONE_PORT}` });
	assert.deepEqual(calls, [["status", "--json", "--peers=false"], ["serve", "--bg", `--https=${PHONE_PORT}`, "http://127.0.0.1:51234"]]);
	assert.deepEqual(env, { LH_PHONE_HOST: `pc.tail-fixture.ts.net:${PHONE_PORT}`, LH_PHONE_LOGIN: "owner@example.test" });

	assert.deepEqual(await applyOnce(true, { port: "1", bin: null, env }), { state: "not-installed" });
	assert.deepEqual(env, {}, "a failed start never leaves an old gate open");

	const signedOut: string[][] = [];
	assert.deepEqual(await applyOnce(true, { port: "1", bin: "tailscale", env, runner: async (_bin, args) => { signedOut.push(args); return ok(status({ BackendState: "Stopped" })); } }), { state: "signed-out" });
	assert.equal(signedOut.length, 1, "no serve without an account");

	const enableUrl = "https://login.tailscale.com/f/serve?node=abc";
	const refused = await applyOnce(true, { port: "1", bin: "tailscale", env, runner: async (_bin, args) => args[0] === "status" ? ok(status()) : { ok: false, stdout: `Serve is not enabled on your tailnet.\nTo enable, visit:\n\n         ${enableUrl}\n`, stderr: "" } });
	assert.deepEqual(refused, { state: "failed", enableUrl });
	assert.deepEqual(env, {});
});

test("an answer that arrived while start-up blocked this process still counts; a hung tool is stopped", async () => {
	const answered = runTool(process.execPath, ["-e", "console.log('ready')"], 1_000);
	// A desktop launch loads pages for longer than the limit (#107).
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4_000);
	assert.deepEqual(await answered, { ok: true, stdout: "ready\n", stderr: "" });

	const hung = await runTool(process.execPath, ["-e", "console.log('visit'); setInterval(() => {}, 1000)"], 3_000);
	assert.equal(hung.ok, false);
	assert.equal(hung.stdout, "visit\n", "what it said before is kept: Tailscale prints the enable link and waits");
});

test("turning off removes the link (nothing to remove is fine) and shuts the gate", async () => {
	const env: Record<string, string | undefined> = { LH_PHONE_HOST: "x", LH_PHONE_LOGIN: "y" };
	const calls: string[][] = [];
	const result = await applyOnce(false, { port: "1", bin: "tailscale", env, runner: async (_bin, args) => { calls.push(args); return { ok: false, stdout: "", stderr: "error: failed to remove web serve: handler does not exist" }; } });
	assert.deepEqual(result, { state: "off" });
	assert.deepEqual(calls, [["serve", `--https=${PHONE_PORT}`, "off"]]);
	assert.deepEqual(env, {});
});

test("finds the Tailscale tool on PATH or where its installer puts it", () => {
	const winInstall = "C:\\Program Files\\Tailscale\\tailscale.exe";
	assert.equal(tailscaleBinary({ PATH: "" }, "win32", (file) => file === winInstall), winInstall);
	assert.equal(tailscaleBinary({ PATH: "/opt/bin" }, "linux", (file) => file === "/opt/bin/tailscale"), "/opt/bin/tailscale");
	assert.equal(tailscaleBinary({ PATH: "" }, "darwin", (file) => file === "/Applications/Tailscale.app/Contents/MacOS/Tailscale"), "/Applications/Tailscale.app/Contents/MacOS/Tailscale");
	assert.equal(tailscaleBinary({ PATH: "" }, "linux", () => false), null);
});

test("another device uploads; this computer keeps its own file dialog", () => {
	for (const host of ["127.0.0.1:51234", "localhost:3000", "[::1]:3000"]) assert.equal(onOtherDevice(host), false, host);
	assert.equal(onOtherDevice(`pc.tail-fixture.ts.net:${PHONE_PORT}`), true);
	assert.equal(onOtherDevice(undefined), false);
});

test("uploads return saved paths in order; a refusal keeps the files that arrived", async () => {
	const sent: string[] = [];
	const send = (async (_url: string, init: RequestInit) => {
		const file = (init.body as FormData).get("file") as File;
		sent.push(file.name);
		if (file.name === "bad.jpg") return Response.json({ error: "That file is empty." }, { status: 400 });
		return Response.json({ path: `C:\\uploads\\${file.name}` });
	}) as typeof fetch;
	assert.deepEqual(await uploadFiles([new File(["a"], "a.jpg"), new File(["b"], "b.pdf")], send), ["C:\\uploads\\a.jpg", "C:\\uploads\\b.pdf"]);
	await assert.rejects(uploadFiles([new File(["a"], "a.jpg"), new File([""], "bad.jpg"), new File(["c"], "c.jpg")], send), (error: unknown) =>
		error instanceof UploadRefused && error.message === "That file is empty." && error.paths.join() === "C:\\uploads\\a.jpg");
	assert.equal(sent.includes("c.jpg"), false, "stops at the first refusal");
	await assert.rejects(uploadFiles([new File([new Uint8Array(MAX_UPLOAD_BYTES + 1)], "big.mov")], send), (error: unknown) => error instanceof UploadRefused && error.message === UPLOAD_TOO_LARGE);
	await assert.rejects(uploadFiles([new File(["a"], "a.jpg")], (async () => { throw new TypeError("offline"); }) as typeof fetch), (error: unknown) => error instanceof UploadRefused && error.message === UPLOAD_FAILED);
});

test("settings copy names the next step for every link state", () => {
	assert.equal(phoneStatusText({ state: "off" }), null);
	for (const state of ["starting", "on", "not-installed", "signed-out", "failed"] as const) {
		const text = phoneStatusText(state === "on" ? { state, url: "https://x" } : { state });
		assert(text && text.length > 0, state);
	}
	assert.match(phoneStatusText({ state: "failed", enableUrl: "https://login.tailscale.com/x" })!, /HTTPS/);
});
