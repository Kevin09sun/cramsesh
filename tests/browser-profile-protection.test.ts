import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

// The profile must sit inside home for this to prove anything: home is
// otherwise readable by the learner file tools.
const profile = mkdtempSync(join(homedir(), ".lh-test-browser-profile-"));
after(() => rmSync(profile, { recursive: true, force: true }));
process.env.LH_BROWSER_PROFILE_DIR = profile;
const { resolveSourcePath } = await import("../src/agent/tools/fs-shared.ts");
const { browserProfileLocation } = await import("../config.ts");

test("learner file tools can never open Cramsesh's own browser profile (it holds login cookies)", () => {
	assert.equal(browserProfileLocation(), profile);
	mkdirSync(join(profile, "Default"), { recursive: true });
	writeFileSync(join(profile, "Default", "Cookies"), "secret");
	assert.throws(() => resolveSourcePath(join(profile, "Default", "Cookies")), /Access denied: .*protected location/);
	assert.throws(() => resolveSourcePath(profile), /Access denied: .*protected location/);
});

test("the default locations: local app data, never the synced data folder", () => {
	const { browserProfileLocation: at } = { browserProfileLocation };
	assert.equal(at({ LOCALAPPDATA: "C:\Users\o\AppData\Local" }, "win32", "C:\Users\o"), join("C:\Users\o\AppData\Local", "Cramsesh", "browser-profile"));
	assert.equal(at({}, "darwin", "/Users/o"), join("/Users/o", "Library", "Application Support", "Cramsesh", "browser-profile"));
});
