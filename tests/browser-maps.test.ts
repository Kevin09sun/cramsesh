/**
 * Browser agent stage 4 — the class-map store (data/browser-maps.json) and
 * its routes. Store reads are lenient (bad entries dropped), writes atomic,
 * upserts by id then case-insensitive name, 50-class limit. Routes refuse
 * cross-site/rebinding requests, 400 on malformed bodies and 404 on an
 * unknown delete.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

// ── the seam, BEFORE any config-loading import ──────────────────────────────
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-browser-maps-"));
process.env.LH_DATA_DIR = TMP;

const maps = await import("../src/store/browser-maps.ts");
const { subscribe } = await import("../src/core/events.ts");
const route = await import("../app/api/browser/maps/route.ts");
const deleteRoute = await import("../app/api/browser/maps/[id]/route.ts");

after(() => {
	fs.rmSync(TMP, { recursive: true, force: true });
	delete process.env.LH_DATA_DIR;
});

function reset(): void {
	fs.rmSync(maps.BROWSER_MAPS_FILE, { force: true });
}

function entry(overrides: Record<string, unknown> = {}) {
	return { site: "Canvas", page: "https://canvas.example/courses/1", what: "Modules → Unit 4", ...overrides };
}

function validBody(name = "Chem P3") {
	return { name, entries: [entry()] };
}

// ─── The store ──────────────────────────────────────────────────────────────

test("a map round-trips through the file with a generated id and updatedAt", () => {
	reset();
	const saved = maps.saveClassMap({ name: "Chem P3", entries: [entry()] });
	assert.ok(saved.id.length > 0);
	assert.equal(saved.name, "Chem P3");
	assert.equal(saved.entries.length, 1);
	assert.ok(!Number.isNaN(Date.parse(saved.updatedAt)));

	const listed = maps.listClassMaps();
	assert.deepEqual(listed, [saved]);
});

test("an id updates that map; otherwise a case-insensitive name does", () => {
	reset();
	const first = maps.saveClassMap({ name: "Chem P3", entries: [entry()] });
	const second = maps.saveClassMap({ name: "Biology", entries: [entry()] });
	assert.equal(maps.listClassMaps().length, 2);

	const byId = maps.saveClassMap({ id: first.id, name: "Chem P3 — moved", entries: [entry({ page: "https://canvas.example/courses/2" })] });
	assert.equal(byId.id, first.id);
	assert.equal(byId.name, "Chem P3 — moved");

	const byName = maps.saveClassMap({ name: "biology", entries: [entry({ site: "Google Classroom" })] });
	assert.equal(byName.id, second.id, "the case-insensitive name match won");
	assert.equal(byName.name, "biology", "the new spelling is kept");
	assert.equal(maps.listClassMaps().length, 2);
});

test("delete removes one map and reports whether it existed", () => {
	reset();
	const saved = maps.saveClassMap({ name: "Chem P3", entries: [entry()] });
	assert.equal(maps.deleteClassMap(saved.id), true);
	assert.deepEqual(maps.listClassMaps(), []);
	assert.equal(maps.deleteClassMap(saved.id), false);
});

test("a malformed file is tolerated: corrupt JSON reads as none, bad entries are dropped", () => {
	reset();
	fs.mkdirSync(path.dirname(maps.BROWSER_MAPS_FILE), { recursive: true });
	fs.writeFileSync(maps.BROWSER_MAPS_FILE, "not json at all");
	assert.deepEqual(maps.listClassMaps(), []);

	fs.writeFileSync(maps.BROWSER_MAPS_FILE, JSON.stringify({
		version: 1,
		classes: [
			{ id: "good", name: "Chem P3", entries: [entry()], updatedAt: "2026-01-01T00:00:00.000Z" },
			{ id: "", name: "No id", entries: [entry()], updatedAt: "2026-01-01T00:00:00.000Z" },
			{ id: "no-entries", name: "Empty", entries: [], updatedAt: "2026-01-01T00:00:00.000Z" },
			{ id: "bad-page", name: "Bad page", entries: [entry({ page: "javascript:alert(1)" })], updatedAt: "2026-01-01T00:00:00.000Z" },
			"junk",
		],
	}));
	assert.deepEqual(maps.listClassMaps().map((map) => map.name), ["Chem P3"]);
});

test("at most 50 classes are kept; creating a 51st is refused", () => {
	reset();
	for (let index = 0; index < 50; index++) maps.saveClassMap({ name: `Class ${index}`, entries: [entry()] });
	assert.equal(maps.listClassMaps().length, 50);
	assert.throws(() => maps.saveClassMap({ name: "One too many", entries: [entry()] }), maps.ClassMapLimitError);
	// Updating an existing class at the limit is still allowed.
	const updated = maps.saveClassMap({ name: "Class 0", entries: [entry({ what: "Updated" })] });
	assert.equal(updated.entries[0]?.what, "Updated");
});

test("writes emit browser-changed", () => {
	reset();
	let count = 0;
	const unsubscribe = subscribe((event) => {
		if (event.type === "browser-changed") count++;
	});
	try {
		const saved = maps.saveClassMap({ name: "Chem P3", entries: [entry()] });
		maps.deleteClassMap(saved.id);
		assert.equal(count, 2);
	} finally {
		unsubscribe();
	}
});

// ─── The routes ─────────────────────────────────────────────────────────────

const ORIGIN = "http://localhost:3000";

function read(url = `${ORIGIN}/api/browser/maps`, headers: Record<string, string> = {}) {
	return new Request(url, { headers });
}

function write(body: unknown, { origin = ORIGIN, site = "same-origin" }: { origin?: string; site?: string } = {}) {
	return new Request(`${ORIGIN}/api/browser/maps`, {
		method: "POST",
		headers: { "content-type": "application/json", origin, "sec-fetch-site": site },
		body: JSON.stringify(body),
	});
}

function remove(id: string, { origin = ORIGIN, site = "same-origin" }: { origin?: string; site?: string } = {}) {
	return new Request(`${ORIGIN}/api/browser/maps/${id}`, {
		method: "DELETE",
		headers: { origin, "sec-fetch-site": site },
	});
}

test("GET is a loopback same-origin read; cross-site, missing and rebinding hosts are refused", async () => {
	reset();
	assert.equal((await route.GET(read(`${ORIGIN}/api/browser/maps`, { "sec-fetch-site": "same-origin" }))).status, 200);
	assert.equal((await route.GET(read(`${ORIGIN}/api/browser/maps`, { "sec-fetch-site": "cross-site" }))).status, 403);
	assert.equal((await route.GET(read(`${ORIGIN}/api/browser/maps`))).status, 403);
	assert.equal((await route.GET(read("http://rebind.evil.example:3000/api/browser/maps", { "sec-fetch-site": "same-origin" }))).status, 403);
});

test("GET returns the saved classes", async () => {
	reset();
	const saved = maps.saveClassMap({ name: "Chem P3", entries: [entry()] });
	const response = await route.GET(read(`${ORIGIN}/api/browser/maps`, { "sec-fetch-site": "same-origin" }));
	assert.deepEqual(await response.json(), { classes: [saved] });
});

test("POST creates a map and returns it; malformed bodies are 400; cross-site is 403", async () => {
	reset();
	const created = await route.POST(write(validBody()));
	assert.equal(created.status, 200);
	const saved = (await created.json()) as { id: string; name: string; entries: unknown[] };
	assert.ok(saved.id);
	assert.equal(saved.name, "Chem P3");
	assert.equal(saved.entries.length, 1);
	assert.equal(maps.listClassMaps().length, 1);

	for (const body of [
		null,
		{},
		{ name: "", entries: [entry()] },
		{ name: "Chem", entries: [] },
		{ name: "Chem", entries: [entry({ page: "not a web address" })] },
		{ name: "Chem", entries: [entry()], id: 42 },
	]) {
		assert.equal((await route.POST(write(body))).status, 400, JSON.stringify(body));
	}

	assert.equal((await route.POST(write(validBody("Other"), { origin: "https://evil.example", site: "cross-site" }))).status, 403);
	assert.equal(maps.listClassMaps().length, 1, "nothing was written");
});

test("POST with an id updates that map", async () => {
	reset();
	const created = (await (await route.POST(write(validBody()))).json()) as { id: string; name: string };
	const updated = await route.POST(write({ id: created.id, name: "Chem P3 — revised", entries: [entry({ what: "Unit 5" })] }));
	assert.equal(updated.status, 200);
	const saved = (await updated.json()) as { id: string; name: string };
	assert.equal(saved.id, created.id);
	assert.equal(saved.name, "Chem P3 — revised");
	assert.equal(maps.listClassMaps().length, 1);
});

test("DELETE removes a known map, 404s an unknown one, and refuses cross-site requests", async () => {
	reset();
	const saved = maps.saveClassMap({ name: "Chem P3", entries: [entry()] });
	assert.equal((await deleteRoute.DELETE(remove("nope"), { params: Promise.resolve({ id: "nope" }) })).status, 404);
	assert.equal((await deleteRoute.DELETE(remove(saved.id, { origin: "https://evil.example", site: "cross-site" }), { params: Promise.resolve({ id: saved.id }) })).status, 403);
	assert.equal(maps.listClassMaps().length, 1, "the cross-site delete changed nothing");
	assert.equal((await deleteRoute.DELETE(remove(saved.id), { params: Promise.resolve({ id: saved.id }) })).status, 200);
	assert.deepEqual(maps.listClassMaps(), []);
});