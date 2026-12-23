/** Closing the window while "Use on your phone" is on (#107): the REAL
 *  main.cjs functions, run in a VM with a stub Electron. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const mainFile = fileURLToPath(new URL("../electron/main.cjs", import.meta.url));
const mainSource = readFileSync(mainFile, "utf8");
const mainRequire = createRequire(mainFile);
const yaml = createRequire(import.meta.url)("js-yaml");
const temp: string[] = [];
after(() => { for (const dir of temp) rmSync(dir, { recursive: true, force: true }); });

function shell(platform: string, phone: boolean | undefined, server = true) {
	const appData = mkdtempSync(join(tmpdir(), "background-window-"));
	temp.push(appData);
	mkdirSync(join(appData, "data"));
	if (phone !== undefined) writeFileSync(join(appData, "data", "settings.json"), JSON.stringify({ version: 1, phone: { enabled: phone } }));
	const calls: string[] = [];
	const windows: { isMinimized(): boolean; restore(): void; focus(): void }[] = [];
	const trays: { icon: unknown; menu: { label: string; click(): void }[]; click(): void }[] = [];
	class Tray {
		menu: { label: string; click(): void }[] = [];
		click = () => {};
		constructor(readonly icon: unknown) { trays.push(this); calls.push("tray"); }
		setToolTip() {}
		setContextMenu(menu: { label: string; click(): void }[]) { this.menu = menu; }
		on(_: string, cb: () => void) { this.click = cb; }
	}
	const electron = {
		app: { setName() {}, getPath: () => appData, setPath() {}, requestSingleInstanceLock: () => false, quit: () => calls.push("quit") },
		BrowserWindow: { getAllWindows: () => windows },
		Menu: { buildFromTemplate: (template: unknown) => template },
		nativeImage: { createFromPath: (file: string) => ({ resize: () => file }) },
		Tray,
	};
	const context: Record<string, unknown> = {
		require: (id: string) => id === "electron" ? electron : mainRequire(id),
		process: { platform, argv: [], env: {}, on() {}, resourcesPath: "/resources" },
		__dirname: dirname(mainFile),
		pause: () => calls.push("pause"),
		reopen: () => {
			calls.push("reopen");
			const win = { isMinimized: () => false, restore() {}, focus: () => calls.push("focus") };
			windows.push(win);
			return win;
		},
	};
	runInNewContext(mainSource, context, { filename: mainFile });
	calls.length = 0; // declining the lock quits
	runInNewContext(`serverProcess = ${server ? "{}" : "null"}; chatgpt = { pause }; subscriptions = { pause }; reopenWindow = reopen;`, context);
	return { calls, trays, close: () => runInNewContext("windowsClosed()", context) };
}

for (const platform of ["win32", "linux"]) {
	test(`${platform}: with the phone link on, closing the window keeps the app and its sign-ins running behind one tray icon`, () => {
		const { calls, trays, close } = shell(platform, true);
		close();
		close();
		assert.deepEqual(calls, ["tray"]);
		const [tray] = trays;
		assert(tray);
		const [open, quit] = tray.menu;
		assert(open && quit);
		assert.match(String(tray.icon), platform === "win32" ? /tray\.ico$/ : /tray\.png$/);
		assert.deepEqual(Array.from(tray.menu, (item) => item.label), ["Open Cramsesh", "Quit Cramsesh"]);
		open.click();
		assert.deepEqual(calls.splice(0), ["tray", "reopen", "focus"]);
		tray.click();
		assert.deepEqual(calls.splice(0), ["focus"], "an open window is focused, not doubled");
		quit.click();
		assert.deepEqual(calls, ["quit"]);
	});

	test(`${platform}: with the phone link off, unset, or no server running, closing the window still quits`, () => {
		for (const [phone, server] of [[false, true], [undefined, true], [true, false]] as const) {
			const { calls, close } = shell(platform, phone, server);
			close();
			assert.deepEqual(calls, ["pause", "pause", "quit"]);
		}
	});
}

test("macOS stays resident without a tray icon, and keeps sign-ins only for the phone link", () => {
	const on = shell("darwin", true);
	on.close();
	assert.deepEqual(on.calls, []);
	const off = shell("darwin", false);
	off.close();
	assert.deepEqual(off.calls, ["pause", "pause"]);
});

test("the tray icons ship outside the app archive on the platforms that show them", () => {
	const config = yaml.load(readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8")) as { win: { extraResources: unknown }; linux: { extraResources: unknown } };
	assert.deepEqual(config.win.extraResources, [{ from: "build/icon.ico", to: "tray.ico" }]);
	assert.deepEqual(config.linux.extraResources, [{ from: "build/icon.png", to: "tray.png" }]);
});
