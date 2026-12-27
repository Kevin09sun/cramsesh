/** JS matcher + config-policy regressions; native Turbopack needs the real payload gate. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, posix } from "node:path";
import { describe, it } from "node:test";
import nextConfig from "../next.config.ts";

const require = createRequire(import.meta.url);
// Use Next's actual bundled matcher, not a different glob implementation.
const picomatch = require("next/dist/compiled/picomatch");
const { makeIgnoreFn } = require("next/dist/build/collect-build-traces");
const patterns = nextConfig.outputFileTracingExcludes!["*"];

describe("standalone JavaScript tracing exclusions and native workaround policy", () => {
	for (const windows of [false, true]) {
		const root = windows ? "C:\\build\\learnharness" : "/build/learnharness";
		const file = (relative: string) => root + (windows ? "\\" : "/") + (windows ? relative.replaceAll("/", "\\") : relative);
		const ignored = picomatch(patterns, { contains: true, dot: true, windows });
		it(`excludes genuine data directories and secrets (${windows ? "Windows" : "POSIX"})`, () => {
			for (const relative of ["data/canary.json", "nested/data/private.json", "auth.json", "client_secret_1-a.apps.googleusercontent.com.json", ".env", ".env.local", "chatgpt-credentials.json", "github-copilot-credentials.json", "xai-credentials.json", "chatgpt-credentials.json.fixture.tmp", "github-copilot-credentials.json.fixture.tmp", "xai-credentials.json.fixture.tmp"]) {
				assert.equal(ignored(file(relative)), true, relative);
			}
			// The explicit includes remain necessary: this raw ignore still matches SDK data.
			assert.equal(ignored(file("node_modules/@earendil-works/pi-ai/dist/providers/data/models.json")), true);
			assert.ok(nextConfig.outputFileTracingIncludes!["*"]!.includes("node_modules/@earendil-works/pi-ai/dist/providers/data/**/*"));
		});
		it(`does not confuse dependency suffixes with data directories (${windows ? "Windows" : "POSIX"})`, () => {
			for (const relative of ["node_modules/gcp-metadata/build/src/index.js", "node_modules/form-data/lib/form_data.js", "node_modules/@swc/helpers/_/_ts_metadata.js", "node_modules/@swc/helpers/_/_ts_metadata/index.js", "node_modules/somedata/runtime.js"]) {
				assert.equal(ignored(file(relative)), false, relative);
				assert.equal(picomatch("data/**/*", { contains: true, dot: true, windows })(file("node_modules/gcp-metadata/build/src/index.js")), true, "old pattern must reproduce the bug");
			}
		});
	}
	it("uses the installed Next JavaScript early-ignore function on the host platform", () => {
		const root = process.cwd();
		const ignore = makeIgnoreFn(root, patterns);
		assert.equal(ignore(`${root}/data/private.json`), true);
		assert.equal(ignore(`${root}/node_modules/gcp-metadata/build/src/index.js`), false);
	});
	it("preserves all secret exclusions exactly", () => {
		assert.deepEqual(patterns, ["**/data/**/*", "auth.json", "chatgpt-credentials.json*", "github-copilot-credentials.json*", "xai-credentials.json*", "client_secret*.json", ".env*"]);
	});
	it("retains exactly the narrow native-Turbopack closure workaround and existing runtime includes", () => {
		assert.deepEqual(nextConfig.outputFileTracingIncludes!["*"], [
			"node_modules/@puppeteer/browsers/lib/browser-data/**/*.js",
			"node_modules/pdfjs-dist/legacy/**/*",
			"node_modules/pdfjs-dist/standard_fonts/**/*",
			"node_modules/pdfjs-dist/wasm/**/*",
			"node_modules/@napi-rs/canvas-*/**/*",
			"src/agent/image-processing/*.mjs",
			"src/agent/image-processing/LICENSE",
			"node_modules/@silvia-odwyer/photon-node/**/*",
			"node_modules/@resvg/resvg-js-*/**/*",
			"node_modules/@earendil-works/pi-ai/dist/providers/data/**/*",
			"node_modules/@earendil-works/pi-ai/dist/auth/oauth/{load,github-copilot,xai,device-code,trusted-url}.js",
			"node_modules/@earendil-works/pi-ai/dist/utils/sleep.js",
			"node_modules/@earendil-works/pi-agent-core/dist/**/*.json",
			"node_modules/gcp-metadata/**/*",
			"node_modules/json-bigint/**/*",
			"node_modules/bignumber.js/**/*",
		]);
	});
	it("limits the workaround to its three packages, never learner data or unrelated dependencies", () => {
		const closure = nextConfig.outputFileTracingIncludes!["*"]!.slice(-3);
		const included = picomatch(closure, { dot: true });
		for (const file of ["node_modules/gcp-metadata/build/src/index.js", "node_modules/json-bigint/lib/parse.js", "node_modules/bignumber.js/bignumber.js"]) assert.equal(included(file), true, file);
		for (const file of ["data/private.json", "nested/data/private.json", "auth.json", ".env.local", "node_modules/unrelated/runtime.js", "node_modules/gcp-metadata-lookalike/index.js"]) assert.equal(included(file), false, file);
	});
});

describe("the sign-in flows the build lists by hand", () => {
	it("bring every file they import from their own folders", () => {
		// The SDK loads these flows through variable imports, so the tracer
		// never follows them: a library update that adds an import here ships
		// a desktop app whose sign-in crashes (ERR_MODULE_NOT_FOUND).
		const includes = nextConfig.outputFileTracingIncludes!["*"]!;
		const included = picomatch(includes, { dot: true });
		const flows = includes.find((pattern) => pattern.includes("/pi-ai/dist/auth/oauth/"));
		assert.ok(flows, "the hand-listed sign-in flows");
		const names = /\{([^}]+)\}\.js$/.exec(flows)![1]!.split(",");
		const seen = new Set<string>();
		const queue = names.map((name) => `${dirname(flows)}/${name}.js`);
		while (queue.length > 0) {
			const file = queue.pop()!;
			if (seen.has(file)) continue;
			seen.add(file);
			for (const match of readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
				queue.push(posix.join(posix.dirname(file), match[1]!));
			}
		}
		const blind = [...seen].filter((file) => /\/pi-ai\/dist\/(auth\/oauth|utils)\//.test(file));
		for (const file of blind) {
			assert.equal(included(file), true, `${file} is imported by a hand-listed sign-in flow: add it to outputFileTracingIncludes in next.config.ts (and this test's expected list).`);
		}
	});
});
