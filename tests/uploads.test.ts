import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { MAX_UPLOAD_BYTES, UPLOAD_TOO_LARGE } from "../lib/upload-limits.ts";
import { safeUploadName, uploadResponse } from "../src/server/uploads.ts";

const ORIGIN = "http://localhost:3000";
const URL = `${ORIGIN}/api/uploads`;
const savedEnv = {
	uploads: process.env.LH_UPLOADS_DIR,
	desktop: process.env.LH_DESKTOP_SERVER,
	secret: process.env.LH_DESKTOP_API_SECRET,
};
let tmp: string;

function restoreEnv() {
	if (savedEnv.uploads === undefined) delete process.env.LH_UPLOADS_DIR;
	else process.env.LH_UPLOADS_DIR = savedEnv.uploads;
	if (savedEnv.desktop === undefined) delete process.env.LH_DESKTOP_SERVER;
	else process.env.LH_DESKTOP_SERVER = savedEnv.desktop;
	if (savedEnv.secret === undefined) delete process.env.LH_DESKTOP_API_SECRET;
	else process.env.LH_DESKTOP_API_SECRET = savedEnv.secret;
}

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-uploads-"));
	process.env.LH_UPLOADS_DIR = tmp;
	delete process.env.LH_DESKTOP_SERVER;
	delete process.env.LH_DESKTOP_API_SECRET;
});

afterEach(() => {
	restoreEnv();
	fs.rmSync(tmp, { recursive: true, force: true });
});

function today(): string {
	const now = new Date();
	return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function uploadRequest(file: File | null, headers: Record<string, string> = {}): Request {
	const form = new FormData();
	if (file) form.append("file", file);
	return new Request(URL, {
		method: "POST",
		body: form,
		headers: {
			host: "localhost:3000",
			origin: ORIGIN,
			"sec-fetch-site": "same-origin",
			...headers,
		},
	});
}

describe("uploads route", () => {
	it("saves bytes and returns a path inside <tmp>/<YYYY-MM-DD>/ with identical bytes", async () => {
		const bytes = new Uint8Array([0, 1, 2, 250, 255, 10, 13]);
		const response = await uploadResponse(uploadRequest(new File([bytes], "photo.jpg")));
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("cache-control"), "no-store");
		const body = await response.json() as { path: string };
		assert.equal(path.dirname(body.path), path.join(tmp, today()));
		assert.deepEqual(new Uint8Array(fs.readFileSync(body.path)), bytes);
	});

	it("second upload of the same name gets \" (2)\"", async () => {
		const first = await uploadResponse(uploadRequest(new File(["one"], "notes.txt")));
		const second = await uploadResponse(uploadRequest(new File(["two"], "notes.txt")));
		const firstPath = (await first.json() as { path: string }).path;
		const secondPath = (await second.json() as { path: string }).path;
		assert.equal(path.basename(firstPath), "notes.txt");
		assert.equal(path.basename(secondPath), "notes (2).txt");
		assert.equal(fs.readFileSync(firstPath, "utf8"), "one");
		assert.equal(fs.readFileSync(secondPath, "utf8"), "two");
	});

	it("rejects cross-site origin with 403", async () => {
		const response = await uploadResponse(uploadRequest(new File(["x"], "x.txt"), { origin: "https://evil.example" }));
		assert.equal(response.status, 403);
		assert.deepEqual(await response.json(), { error: "Uploads require a same-origin Cramsesh request." });
	});

	it("rejects a missing file with 400", async () => {
		const response = await uploadResponse(uploadRequest(null));
		assert.equal(response.status, 400);
		assert.deepEqual(await response.json(), { error: "Choose one file to upload." });
	});

	it("rejects a file larger than MAX_UPLOAD_BYTES with 413", async () => {
		const response = await uploadResponse(uploadRequest(new File([new Uint8Array(MAX_UPLOAD_BYTES + 1)], "big.bin")));
		assert.equal(response.status, 413);
		assert.deepEqual(await response.json(), { error: UPLOAD_TOO_LARGE });
	});

	it("rejects a non-multipart request with 415", async () => {
		const response = await uploadResponse(new Request(URL, {
			method: "POST",
			body: "not multipart",
			headers: { host: "localhost:3000", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "text/plain" },
		}));
		assert.equal(response.status, 415);
		assert.deepEqual(await response.json(), { error: "Expected a file upload." });
	});
});

describe("safeUploadName", () => {
	it("drops path traversal", () => {
		assert.equal(safeUploadName("../../x.txt"), "x.txt");
	});

	it("removes reserved characters", () => {
		assert.equal(safeUploadName("a:b*c?.jpg"), "abc.jpg");
	});

	it("prefixes Windows reserved base names", () => {
		assert.equal(safeUploadName("CON.txt"), "file-CON.txt");
	});

	it("falls back to file when empty", () => {
		assert.equal(safeUploadName("   "), "file");
	});

	it("caps long names at 120 chars keeping the extension", () => {
		const result = safeUploadName(`${"a".repeat(296)}.pdf`);
		assert.ok(result.endsWith(".pdf"));
		assert.ok(result.length <= 120);
	});
});