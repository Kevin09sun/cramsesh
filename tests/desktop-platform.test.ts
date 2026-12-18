/** Platform window chrome + packaging policy, without launching Electron. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
const mainFile = fileURLToPath(new URL("../electron/main.cjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const mainSource = readFileSync(mainFile, "utf8");
const mainRequire = createRequire(mainFile);

/** Decline the single-instance lock so normal boot never spawns a server.
 * Then call the REAL createWindow with a stub Electron API and inspect its
 * constructor options. No rewritten copy of the production logic. */
function windowOptions(platform: string, env: Record<string, string> = {}) {
	class FakeWindow {
		constructor(readonly options: unknown) {}
		webContents = { on() {}, setWindowOpenHandler() {} };
		loadURL() {}
		once() {}
	}
	const electron = {
		app: { setName() {}, getPath: () => "/fixture/LearnHarness", setPath() {}, requestSingleInstanceLock: () => false, quit() {} },
		BrowserWindow: FakeWindow,
		session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
	};
	const context = {
		require: (id: string) => id === "electron" ? electron : mainRequire(id),
		process: { platform, argv: [], env, on() {} },
		__dirname: dirname(mainFile),
	};
	runInNewContext(mainSource, context, { filename: mainFile });
	const win = runInNewContext('createWindow("http://127.0.0.1:9000")', context) as FakeWindow;
	// The options originate in a VM realm; normalize prototypes for assertions.
	return JSON.parse(JSON.stringify(win.options));
}

/** main.cjs loaded in a VM (lock declined, so nothing boots), for calling its functions. */
function pageColorsContext(platform: string): Record<string, unknown> {
	const electron = {
		app: { setName() {}, getPath: () => "/fixture/LearnHarness", setPath() {}, requestSingleInstanceLock: () => false, quit() {} },
		BrowserWindow: class {},
		session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
	};
	const context: Record<string, unknown> = {
		require: (id: string) => id === "electron" ? electron : mainRequire(id),
		process: { platform, argv: [], env: {}, on() {} },
		__dirname: dirname(mainFile),
	};
	runInNewContext(mainSource, context, { filename: mainFile });
	return context;
}

describe("desktop window chrome", () => {
	it("macOS keeps the proven traffic lights and does not enable WCO", () => {
		const options = windowOptions("darwin");
		assert.equal(options.titleBarStyle, "hiddenInset");
		assert.deepEqual(options.trafficLightPosition, { x: 16, y: 22.5 });
		assert.equal(options.titleBarOverlay, undefined);
		assert.equal(options.autoHideMenuBar, undefined);
	});

	for (const platform of ["win32", "linux"]) {
		it(`${platform} uses native-height right-side controls with an Alt-accessible menu`, () => {
			const options = windowOptions(platform);
			assert.equal(options.titleBarStyle, "hidden");
			assert.deepEqual(options.titleBarOverlay, { color: "#FBF6EA", symbolColor: "#1F3A5F" });
			assert.equal(options.backgroundColor, "#FBF6EA");
			assert.equal(Object.hasOwn(options.titleBarOverlay, "height"), false, "omit height so the OS selects its native default");
			assert.equal(options.trafficLightPosition, undefined);
			assert.equal(options.autoHideMenuBar, true);
			assert.equal(options.webPreferences.contextIsolation, true);
			assert.equal(options.webPreferences.sandbox, true);
			assert.equal(options.webPreferences.nodeIntegration, false);
		});
	}

	it("starts in the light theme's own page and text colours, which the server renders first", () => {
		const css = readFileSync(join(repoRoot, "app", "globals.css"), "utf8");
		const start = css.search(/^:root:not\(\.dark\) \{/m);
		const light = css.slice(start, css.indexOf("\n}", start));
		const token = (name: string) => light.match(new RegExp(`^\\s*${name}:\\s*([^;]+);`, "m"))?.[1]?.toLowerCase();
		const options = windowOptions("win32");
		assert.equal(options.titleBarOverlay.color.toLowerCase(), token("--background"), "controls sit on the page background");
		assert.equal(options.titleBarOverlay.symbolColor.toLowerCase(), token("--foreground"), "symbols are the page text colour");
	});

	it("repaints the window controls and resize backdrop with the colours the page reports", () => {
		const paint = (platform: string, colors: unknown) => {
			const calls: string[] = [];
			const fakeWin = {
				setBackgroundColor: (c: string) => calls.push(`background ${c}`),
				setTitleBarOverlay: (o: { color: string; symbolColor: string }) => calls.push(`controls ${o.color} ${o.symbolColor}`),
			};
			const context = pageColorsContext(platform);
			context.fakeWin = fakeWin;
			context.colors = colors;
			runInNewContext("applyPageColors(fakeWin, colors)", context);
			return calls;
		};
		assert.deepEqual(paint("win32", { color: "#14213a", symbolColor: "#ede6d6" }), ["background #14213a", "controls #14213a #ede6d6"]);
		assert.deepEqual(paint("linux", { color: "#fff", symbolColor: "#000" }), ["background #fff", "controls #fff #000"]);
		assert.deepEqual(paint("darwin", { color: "#14213a", symbolColor: "#ede6d6" }), ["background #14213a"], "macOS has no controls overlay");
		for (const bad of [undefined, {}, { color: "red", symbolColor: "#000" }, { color: "#fff", symbolColor: "url(x)" }, { color: ["#fff"], symbolColor: "#000" }]) {
			assert.deepEqual(paint("win32", bad), [], `ignored: ${JSON.stringify(bad)}`);
		}
	});

	it("only the external dev shell receives the web subscription transport marker", () => {
		assert.equal(windowOptions("darwin").webPreferences.additionalArguments, undefined);
		assert.deepEqual(windowOptions("darwin", { LH_DEV_URL: "http://localhost:3000" }).webPreferences.additionalArguments, ["--lh-web-subscriptions"]);
	});

	it("dev preload routes opaque sign-in actions through its narrow external-browser channel", async () => {
		let bridge!: { subscriptionTransport: string; openSubscriptionBrowser(action: string): Promise<void> };
		const invoked: unknown[][] = [];
		runInNewContext(readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8"), {
			process: { platform: "darwin", argv: ["--lh-web-subscriptions"] },
			window: { addEventListener() {} },
			require: () => ({ contextBridge: { exposeInMainWorld: (_: string, value: typeof bridge) => { bridge = value; } }, ipcRenderer: { on() {}, invoke: async (...args: unknown[]) => { invoked.push(args); } } }),
		});
		assert.equal(bridge.subscriptionTransport, "web");
		const action = "/api/subscriptions/browser?id=00000000-0000-4000-8000-000000000001";
		await bridge.openSubscriptionBrowser(action);
		assert.deepEqual(invoked, [["lh:subscriptions:web-browser", action]]);
	});

	it("preload reports the page's background and text colours, and again when the theme or background changes", () => {
		const listeners = new Map<string, () => void>();
		const sent: unknown[][] = [];
		const vars: Record<string, string> = { "--background": "", "--foreground": "" };
		let observe!: () => void;
		let observed: unknown;
		runInNewContext(readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8"), {
			process: { platform: "win32", argv: [] },
			window: { addEventListener: (type: string, cb: () => void) => listeners.set(type, cb) },
			document: { documentElement: "html" },
			getComputedStyle: (el: unknown) => { assert.equal(el, "html"); return { getPropertyValue: (name: string) => ` ${vars[name]}` }; },
			MutationObserver: class { constructor(cb: () => void) { observe = cb; } observe(_: unknown, options: unknown) { observed = options; } },
			require: () => ({ contextBridge: { exposeInMainWorld() {} }, ipcRenderer: { on() {}, send: (...args: unknown[]) => sent.push(args) } }),
		});
		listeners.get("DOMContentLoaded")!();
		assert.deepEqual(sent, [], "stylesheet not applied yet: nothing to report");
		assert.deepEqual(JSON.parse(JSON.stringify(observed)), { attributes: true, attributeFilter: ["class", "style"] });
		Object.assign(vars, { "--background": "#fbf6ea", "--foreground": "#1f3a5f" });
		listeners.get("load")!();
		Object.assign(vars, { "--background": "#14213a", "--foreground": "#ede6d6" });
		observe();
		observe();
		assert.deepEqual(JSON.parse(JSON.stringify(sent)), [
			["lh:title-bar-colors", { color: "#fbf6ea", symbolColor: "#1f3a5f" }],
			["lh:title-bar-colors", { color: "#14213a", symbolColor: "#ede6d6" }],
		], "light on load, dark after the switch, no repeat for an unchanged page");
	});

	it("preload exposes OS identity without exposing Node/Electron to the renderer", () => {
		let bridge: Record<string, unknown> = {};
		const context = {
			process: { platform: "win32" },
			window: { addEventListener() {} },
			require: () => ({
				contextBridge: {
					exposeInMainWorld(name: string, api: Record<string, unknown>) {
						assert.equal(name, "lh");
						bridge = api;
					},
				},
				ipcRenderer: { on() {} },
			}),
		};
		runInNewContext(readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8"), context);
		assert.equal(bridge.platform, "win32");
		assert.deepEqual(Object.keys(bridge).sort(), [
			"chatgpt", "checkForUpdates", "chooseAttachmentFolder", "getPathForFile", "getUpdateState", "getZoom", "installUpdate", "onOpenSettings", "onUpdateStatus", "onZoom", "platform", "subscriptions",
		]);
		assert.deepEqual(Object.keys(bridge.subscriptions as object).sort(), ["cancel", "consent", "disconnect", "login", "onChange", "open", "respond", "retry", "status"]);
	});
});

describe("desktop profile wiring", () => {
	it("sets userData from resolveUserDataDir before taking the single-instance lock", () => {
		const calls: string[] = [];
		const appData = join("/fixture", "appData");
		const legacy = join(appData, "LearnHarness");
		const electron = {
			app: {
				setName() {},
				getPath: () => appData,
				setPath: (name: string, value: string) => calls.push(`setPath ${name} ${value}`),
				requestSingleInstanceLock: () => {
					calls.push("requestSingleInstanceLock");
					return false;
				},
				quit() {},
			},
			BrowserWindow: class {},
			session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
		};
		runInNewContext(mainSource, {
			// Only the old LearnHarness profile exists, so resolveUserDataDir must choose it.
			require: (id: string) => {
				if (id === "electron") return electron;
				if (id === "node:fs") return { existsSync: (candidate: string) => candidate === legacy };
				return mainRequire(id);
			},
			process: { platform: "win32", argv: [], env: {}, on() {} },
			__dirname: dirname(mainFile),
		}, { filename: mainFile });
		const setPathIndex = calls.findIndex((call) => call.startsWith("setPath userData "));
		const lockIndex = calls.indexOf("requestSingleInstanceLock");
		assert.ok(setPathIndex >= 0, "userData is set");
		assert.ok(calls[setPathIndex]!.endsWith("LearnHarness"), "the existing legacy profile is used");
		assert.ok(lockIndex > setPathIndex, "userData is set before the single-instance lock");
	});
});

describe("update preload bridge", () => {
	it("buffers the menu request, unsubscribes safely, and uses the matching snapshot/check channels", async () => {
		let bridge!: {
			onOpenSettings: (cb: (section: string) => void) => () => void;
			getUpdateState: () => Promise<unknown>;
			checkForUpdates: () => Promise<void>;
		};
		const handlers = new Map<string, (event: unknown, value: string) => void>();
		const invoked: string[] = [];
		runInNewContext(readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8"), {
			process: { platform: "darwin" },
			window: { addEventListener() {} },
			require: () => ({
				contextBridge: { exposeInMainWorld: (_: string, value: typeof bridge) => { bridge = value; } },
				ipcRenderer: {
					on: (channel: string, listener: (event: unknown, value: string) => void) => handlers.set(channel, listener),
					invoke: async (channel: string) => { invoked.push(channel); },
				},
			}),
		});
		const send = () => handlers.get("lh:open-settings")!({}, "general");
		const seen: string[] = [];
		send(); const off = bridge.onOpenSettings(section => seen.push(section));
		assert.deepEqual(seen, ["general"], "pre-subscription request is delivered once");
		send(); assert.deepEqual(seen, ["general", "general"]);
		off(); send(); assert.equal(seen.length, 2);
		const next: string[] = []; const offNext = bridge.onOpenSettings(section => next.push(section));
		assert.deepEqual(next, ["general"]);
		off(); send(); assert.equal(next.length, 2, "old cleanup cannot remove a newer subscriber");
		offNext();
		await bridge.getUpdateState(); await bridge.checkForUpdates();
		assert.deepEqual(invoked, ["lh:update:get", "lh:update:check"]);
	});
});

describe("desktop packaging policy", () => {
	const yaml = require("js-yaml") as { load(source: string): Record<string, any> };
	const config = yaml.load(readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8"));

	it("configuration is accepted by the INSTALLED electron-builder schema", async () => {
		const { validateConfiguration } = require("app-builder-lib/out/util/config/config.js");
		await validateConfiguration(config, { isEnabled: false });
	});

	it("ships Mac arm64, Windows NSIS x64, and both Linux x64 channels", () => {
		assert.deepEqual(config.mac.target, [
			{ target: "dmg", arch: ["arm64"] }, { target: "zip", arch: ["arm64"] },
		]);
		assert.deepEqual(config.win.target, [{ target: "nsis", arch: ["x64"] }]);
		assert.equal(config.win.signExecutable, false);
		assert.equal(config.win.verifyUpdateCodeSignature, false);
		assert.deepEqual(config.linux.target, [
			{ target: "AppImage", arch: ["x64"] }, { target: "deb", arch: ["x64"] },
		]);
		assert.equal(config.linux.syncDesktopName, true);
		assert.equal(config.publish[0].releaseType, "draft");
	});

	it("deb has public maintainer metadata and a matching desktop identity", () => {
		const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		assert.equal(pkg.name, "cramsesh");
		assert.match(pkg.version, /^\d+\.\d+\.\d+$/, "a plain release version (bumped per release)");
		assert.equal(pkg.description, "Cramsesh — AP prep made EZ. A study buddy that teaches, quizzes, and checks your thinking.");
		assert.equal(pkg.author.name, "Hongyi Sun");
		assert.equal(pkg.author.email, "37144566+Kevin09sun@users.noreply.github.com");
		assert.deepEqual(pkg.contributors, [{ name: "Amos Blomqvist", url: "https://github.com/amosblomqvist" }]);
		assert.equal(pkg.homepage, "https://github.com/Kevin09sun/cramsesh");
		assert.equal(pkg.desktopName, "cramsesh.desktop");
		assert.equal(config.appId, "com.cramsesh.Cramsesh");
		assert.equal(config.productName, "Cramsesh");
		assert.equal(config.publish[0].owner, "Kevin09sun");
		assert.equal(config.publish[0].repo, "cramsesh");
	});

	it("never contains the owner's personal email (no-reply address only)", () => {
		// Built by concatenation so this test file never matches itself.
		const needle = `kevin09.sun` + "@";
		const files = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" })
			.split("\0")
			.filter(Boolean);
		const hits = files.filter((file) => {
			try {
				return readFileSync(join(repoRoot, file)).includes(Buffer.from(needle));
			} catch {
				return false;
			}
		});
		assert.deepEqual(hits, [], "the owner's personal email must never be committed");
	});
});

describe("workflow action versions", () => {
	type Step = { uses?: string; with?: Record<string, unknown> };
	type Workflow = { jobs: Record<string, { steps: Step[] }> };
	const yaml = require("js-yaml") as { load(source: string): Workflow };

	for (const filename of ["ci.yml", "release.yml"]) {
		it(`${filename} uses supported Action runtimes without changing the app's Node 26`, () => {
			const workflow = yaml.load(readFileSync(new URL(`../.github/workflows/${filename}`, import.meta.url), "utf8"));
			const expected = ["actions/checkout@v7", "actions/setup-node@v7"];
			if (filename === "release.yml") {
				expected.push("actions/github-script@v9", "actions/upload-artifact@v7", "maxim-lobanov/setup-xcode@v1");
			}
			const observed = new Set<string>();
			for (const job of Object.values(workflow.jobs)) {
				for (const step of job.steps) {
					if (!step.uses) continue;
					assert.ok(expected.includes(step.uses), `unexpected Action reference: ${step.uses}`);
					observed.add(step.uses);
					if (step.uses === "actions/setup-node@v7") {
						assert.equal(step.with?.["node-version"], "26");
						assert.equal(step.with?.cache, "npm");
					}
					if (step.uses === "actions/upload-artifact@v7") {
						assert.equal(step.with?.archive ?? true, true, "multi-file installers remain zipped artifacts");
					}
				}
			}
			assert.deepEqual([...observed].sort(), expected.sort());
		});
	}
});

describe("desktop release workflow", () => {
	type Step = {
		if?: string; run?: string; uses?: string; env?: Record<string, string>;
		with?: { script?: string; "xcode-version"?: string };
	};
	type Workflow = {
		concurrency: { group: string; "cancel-in-progress": boolean };
		jobs: Record<string, {
			needs?: string | string[]; steps: Step[]; "runs-on"?: string;
			strategy?: { matrix: { include: { os: string; platform: string; builder_args?: string }[] } };
		}>;
	};
	const yaml = require("js-yaml") as { load(source: string): Workflow };
	const workflow = yaml.load(readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8"));
	const draft = workflow.jobs.draft;
	const packaging = workflow.jobs.package;
	assert.ok(draft && packaging);
	const prepare = draft.steps[0];
	assert.ok(prepare?.with);
	const script = prepare.with.script;
	assert.ok(script);
	type Release = { id: number; tag_name: string; draft: boolean };

	/** Execute the REAL action script with an in-memory GitHub API. */
	async function prepareDraft(releases: Release[]) {
		const created: Record<string, unknown>[] = [];
		const listReleases = () => {};
		await runInNewContext(`(async () => { ${script} })()`, {
			context: { repo: { owner: "test-owner", repo: "test-repo" }, ref: "refs/tags/v0.3.0" },
			core: { info() {} },
			github: {
				paginate: async (method: unknown, options: unknown) => {
					assert.equal(method, listReleases);
					assert.deepEqual(JSON.parse(JSON.stringify(options)), {
						owner: "test-owner", repo: "test-repo", per_page: 100,
					});
					return releases;
				},
				rest: { repos: {
					listReleases,
					createRelease: async (options: Record<string, unknown>) => {
						created.push(JSON.parse(JSON.stringify(options)));
						return { data: { id: 123 } };
					},
				} },
			},
		});
		return created;
	}

	it("prepares once after gates, never on rehearsals, before parallel packaging", () => {
		assert.equal(draft.needs, "quality");
		assert.equal(prepare.if, "startsWith(github.ref, 'refs/tags/v')");
		assert.deepEqual(packaging.needs, ["quality", "draft"]);
		assert.equal(workflow.concurrency.group, "release-${{ github.ref }}");
		assert.equal(workflow.concurrency["cancel-in-progress"], false);
		for (const filename of ["ci.yml", "release.yml"]) {
			const config = yaml.load(readFileSync(new URL(`../.github/workflows/${filename}`, import.meta.url), "utf8"));
			const job = config.jobs[filename === "ci.yml" ? "standalone" : "package"];
			assert.ok(job);
			const steps = job.steps;
			const native = steps.find(step => step.run?.includes("pdf-native-render.test.ts"));
			assert.ok(native);
			assert.ok(native.run?.startsWith("npx electron --import tsx --test "));
			assert.equal(native.env?.ELECTRON_RUN_AS_NODE, "1");
			assert.ok(steps.some(step => step.run === "node scripts/smoke-server.mjs --electron"));
		}
	});

	it("keeps the mac packaging setup ready while the 1.0.0 matrix ships Windows/Linux only", () => {
		const platforms = packaging.strategy?.matrix.include.map(entry => entry.platform);
		assert.deepEqual(platforms, ["windows-x64", "linux-x64"], "mac is disabled for 1.0.0");
		assert.equal(platforms?.includes("mac-arm64"), false);
		assert.equal(packaging["runs-on"], "${{ matrix.os }}");
		const xcodeIndex = packaging.steps.findIndex(step => step.uses === "maxim-lobanov/setup-xcode@v1");
		assert.ok(xcodeIndex >= 0, "the Xcode step stays so re-enabling mac is one matrix line");
		const xcode = packaging.steps[xcodeIndex];
		assert.equal(xcode?.if, "runner.os == 'macOS'");
		assert.equal(xcode?.with?.["xcode-version"], "latest-stable");
		const buildIndex = packaging.steps.findIndex(step => step.run?.includes("electron-builder"));
		assert.ok(buildIndex > xcodeIndex, "select Xcode before packaging compiles the icon");

		const ci = yaml.load(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
		const ciMac = ci.jobs.standalone?.strategy?.matrix.include.find(entry => entry.platform === "mac-arm64");
		assert.equal(ciMac?.os, "macos-15", "ordinary CI keeps older macOS build/boot coverage");
	});

	it("creates exactly one unpublished draft when none matches", async () => {
		assert.deepEqual(await prepareDraft([{ id: 9, tag_name: "v0.2.0", draft: false }]), [{
			owner: "test-owner", repo: "test-repo", tag_name: "v0.3.0", name: "0.3.0", draft: true,
		}]);
	});

	it("reuses an existing draft without creating another", async () => {
		assert.deepEqual(await prepareDraft([{ id: 10, tag_name: "v0.3.0", draft: true }]), []);
		// Match the publisher's support for legacy unprefixed tags too.
		assert.deepEqual(await prepareDraft([{ id: 10, tag_name: "0.3.0", draft: true }]), []);
	});

	it("refuses to modify an already-published release", async () => {
		await assert.rejects(prepareDraft([{ id: 10, tag_name: "v0.3.0", draft: false }]), /already published/);
	});

	it("refuses an ambiguous set of drafts instead of splitting assets", async () => {
		await assert.rejects(prepareDraft([
			{ id: 10, tag_name: "v0.3.0", draft: true },
			{ id: 11, tag_name: "v0.3.0", draft: true },
		]), /Multiple releases match/);
	});
});
