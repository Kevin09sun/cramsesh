/**
 * A map that fails to load must not look like one still loading: Home once
 * stayed blank and its Chains button did nothing until a reload.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

for (const file of ["graph-view.tsx", "minimal-home.tsx"])
	test(`${file}: a failed load says so, offers a retry and still opens Chains`, () => {
		const text = readFileSync(join(import.meta.dirname, "../components", file), "utf8");
		assert.match(text, /setLoadFailed\(true\)/, "record the failure where /api/graph is fetched");
		assert.match(text, /loadFailed && <MapLoadFailed onRetry=/, "show MapLoadFailed in place of the map");
		assert.match(text, /open=\{chainsOpen && \(snapshot !== null \|\| loadFailed\)\}/, "Chains opens once loading has ended, either way");
	});
