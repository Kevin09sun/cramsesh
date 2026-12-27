import { createHash, randomBytes } from "node:crypto";
import { MAX_ANCESTORS, SyncError, type RecordPath, type RemoteStore, type RemoteVersion } from "./types.ts";
import type { GoogleAuth } from "./google-auth.ts";

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3/files";
const MULTIPART_LIMIT = 5 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60000;
const MAX_RETRIES = 3;
const BACKOFF_BASE_MS = 500;
const BACKOFF_JITTER_MS = 250;
// 15 eight-character ancestor keys fit in one Drive property (120 bytes + name < 124).
const ANCESTORS_PER_PROPERTY = 15;
const UPLOAD_FIELDS = "id,name,md5Checksum,createdTime,appProperties";
const LIST_FIELDS = "nextPageToken,files(id,name,size,md5Checksum,createdTime,appProperties)";

interface DriveFile {
	id?: unknown;
	name?: unknown;
	md5Checksum?: unknown;
	size?: unknown;
	createdTime?: unknown;
	appProperties?: unknown;
}

const md5 = (bytes: Uint8Array) => createHash("md5").update(bytes).digest("hex");

const hasReason = (reasons: string[], ...wanted: string[]) =>
	reasons.some((reason) => wanted.some((want) => reason.toLowerCase() === want.toLowerCase()));

function pickBoundary(content: Uint8Array, json: string): string {
	for (;;) {
		// Long and random so it stays out of the bytes without escaping anything.
		const boundary = `cramsesh-${randomBytes(16).toString("hex")}`;
		const copy = Buffer.from(content);
		if (!json.includes(boundary) && !copy.includes(Buffer.from(boundary, "latin1"))) return boundary;
	}
}

function parseVersion(raw: unknown): RemoteVersion {
	if (!raw || typeof raw !== "object") throw new SyncError("failed", "Google Drive returned a malformed file entry");
	const file = raw as DriveFile;
	if (typeof file.id !== "string" || !file.id || typeof file.name !== "string") {
		throw new SyncError("failed", "Google Drive returned a file without an id or name");
	}
	const props =
		file.appProperties && typeof file.appProperties === "object"
			? (file.appProperties as Record<string, unknown>)
			: {};
	const deleted = props.d === "1";
	const parts: { index: number; value: string }[] = [];
	for (const [key, value] of Object.entries(props)) {
		const match = /^a(?:0|[1-9]\d*)$/.exec(key);
		if (!match || typeof value !== "string") continue;
		parts.push({ index: Number(key.slice(1)), value });
	}
	parts.sort((a, b) => a.index - b.index);
	const joined = parts.map((part) => part.value).join("");
	const ancestors: string[] = [];
	for (let at = 0; at + 8 <= joined.length && ancestors.length < MAX_ANCESTORS; at += 8) {
		ancestors.push(joined.slice(at, at + 8));
	}
	return {
		id: file.id,
		path: file.name,
		ancestors,
		// Drive may leave the checksum of an empty file out.
		md5: deleted ? "" : typeof file.md5Checksum === "string" && file.md5Checksum ? file.md5Checksum : Number(file.size) === 0 ? md5(new Uint8Array(0)) : "",
		deleted,
		createdTime: typeof file.createdTime === "string" ? file.createdTime : "",
	};
}

function metadataFor(version: { path: RecordPath; ancestors: string[]; content: Uint8Array | null }): Record<string, unknown> {
	const appProperties: Record<string, string> = {};
	const stored = version.ancestors.slice(0, MAX_ANCESTORS);
	stored.forEach((key, index) => {
		const name = `a${Math.floor(index / ANCESTORS_PER_PROPERTY)}`;
		appProperties[name] = (appProperties[name] ?? "") + key;
	});
	if (version.content === null) appProperties.d = "1";
	return {
		name: version.path,
		parents: ["appDataFolder"],
		mimeType: "application/octet-stream",
		appProperties,
	};
}

export function createGoogleDrive(options: {
	accessToken: GoogleAuth["accessToken"];
	fetch?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
}): RemoteStore {
	const doFetch: typeof fetch = options.fetch ?? fetch;
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

	async function reasonsOf(res: Response): Promise<string[]> {
		let body: unknown;
		try {
			body = await res.json();
		} catch {
			return [];
		}
		if (!body || typeof body !== "object") return [];
		const error = (body as { error?: unknown }).error;
		if (typeof error === "string") return [error];
		if (!error || typeof error !== "object") return [];
		const record = error as { status?: unknown; errors?: unknown; details?: unknown };
		const reasons: string[] = [];
		for (const list of [record.errors, record.details]) {
			if (!Array.isArray(list)) continue;
			for (const item of list) {
				if (!item || typeof item !== "object") continue;
				const reason = (item as { reason?: unknown }).reason;
				if (typeof reason === "string" && reason) reasons.push(reason);
			}
		}
		if (typeof record.status === "string" && record.status) reasons.push(record.status);
		return reasons;
	}

	async function readJson(res: Response): Promise<Record<string, unknown>> {
		let body: unknown;
		try {
			body = await res.json();
		} catch (err) {
			if (err instanceof SyntaxError) throw new SyncError("failed", "Google Drive answered with an invalid body");
			throw new SyncError("offline", "Could not read Google Drive's answer");
		}
		if (!body || typeof body !== "object") throw new SyncError("failed", "Google Drive answered with an unexpected body");
		return body as Record<string, unknown>;
	}

	// One authenticated request with the shared error mapping: 401 refreshes
	// once, quota is final, rate limits retry with backoff, transport is offline.
	async function call(
		url: string,
		makeInit: (token: string) => RequestInit,
		opts: { allow404?: boolean } = {},
	): Promise<Response> {
		let token = await options.accessToken();
		let refreshed = false;
		let retries = 0;
		for (;;) {
			let res: Response;
			try {
				const init = makeInit(token);
				res = await doFetch(url, {
					...init,
					headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
					signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				});
			} catch (err) {
				if (err instanceof SyncError) throw err;
				throw new SyncError("offline", "Could not reach Google Drive");
			}
			if (res.ok || (opts.allow404 && res.status === 404)) return res;
			const status = res.status;
			const reasons = await reasonsOf(res);
			if (status === 401) {
				if (refreshed) throw new SyncError("signed-out", "Google Drive sign-in expired");
				refreshed = true;
				token = await options.accessToken({ fresh: true });
				continue;
			}
			if (status === 403 && hasReason(reasons, "storageQuotaExceeded")) {
				throw new SyncError("full", "Google Drive storage is full");
			}
			if (status === 403 && hasReason(reasons, "insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT")) {
				throw new SyncError("signed-out", "Google Drive access was withdrawn");
			}
			const throttled =
				status === 429 ||
				status >= 500 ||
				(status === 403 && hasReason(reasons, "rateLimitExceeded", "userRateLimitExceeded"));
			if (throttled) {
				if (retries >= MAX_RETRIES) throw new SyncError("busy", "Google Drive is busy");
				retries += 1;
				await sleep(BACKOFF_BASE_MS * 2 ** (retries - 1) + Math.floor(Math.random() * BACKOFF_JITTER_MS));
				continue;
			}
			const reason = reasons.length ? ` ${reasons[0]}` : "";
			throw new SyncError("failed", `Google Drive request failed (${status}${reason})`);
		}
	}

	async function account(): Promise<{ id: string; email: string | null }> {
		const res = await call(`${DRIVE_API}/about?fields=user(permissionId,emailAddress)`, () => ({ method: "GET" }));
		const body = await readJson(res);
		const user = body.user as { permissionId?: unknown; emailAddress?: unknown } | undefined;
		if (!user || typeof user.permissionId !== "string" || !user.permissionId) {
			throw new SyncError("failed", "Google Drive account response was incomplete");
		}
		return {
			id: user.permissionId,
			email: typeof user.emailAddress === "string" && user.emailAddress ? user.emailAddress : null,
		};
	}

	async function list(): Promise<RemoteVersion[]> {
		const out: RemoteVersion[] = [];
		let pageToken: string | null = null;
		for (;;) {
			let url = `${DRIVE_API}/files?spaces=appDataFolder&pageSize=1000&fields=${LIST_FIELDS}`;
			if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;
			const res = await call(url, () => ({ method: "GET" }));
			const body = await readJson(res);
			const files = body.files;
			if (files !== undefined && !Array.isArray(files)) {
				throw new SyncError("failed", "Google Drive returned a malformed file list");
			}
			if (Array.isArray(files)) for (const file of files) out.push(parseVersion(file));
			const next = body.nextPageToken;
			if (typeof next !== "string" || !next) break;
			pageToken = next;
		}
		return out;
	}

	async function read(id: string): Promise<Uint8Array> {
		const res = await call(`${DRIVE_API}/files/${encodeURIComponent(id)}?alt=media`, () => ({ method: "GET" }), { allow404: true });
		if (res.status === 404) throw new SyncError("gone", "Google Drive no longer has this version");
		try {
			return new Uint8Array(await res.arrayBuffer());
		} catch {
			throw new SyncError("offline", "Could not read Google Drive's answer");
		}
	}

	async function resumableUpload(json: string, bytes: Uint8Array): Promise<Response> {
		const init = await call(`${UPLOAD_API}?uploadType=resumable&fields=${UPLOAD_FIELDS}`, (token) => ({
			method: "POST",
			headers: {
				"Content-Type": "application/json; charset=UTF-8",
				"X-Upload-Content-Type": "application/octet-stream",
				"X-Upload-Content-Length": String(bytes.length),
				Authorization: `Bearer ${token}`,
			},
			body: json,
		}));
		const location = init.headers.get("location");
		if (!location) throw new SyncError("failed", "Google Drive did not return an upload location");
		return call(location, (token) => ({
			method: "PUT",
			headers: { "Content-Type": "application/octet-stream", Authorization: `Bearer ${token}` },
			body: bytes as unknown as BodyInit,
		}));
	}

	async function verifyUploaded(
		body: Record<string, unknown>,
		version: { path: RecordPath; ancestors: string[]; content: Uint8Array | null },
		expected: string,
		bytes: number,
	): Promise<RemoteVersion> {
		const id = body.id;
		if (typeof id !== "string" || !id) throw new SyncError("failed", "Google Drive returned a file without an id");
		const stored = typeof body.md5Checksum === "string" ? body.md5Checksum : "";
		// Drive may leave the checksum of an empty file (a deletion) out.
		if (stored.toLowerCase() !== expected && !(bytes === 0 && !stored)) {
			// Never leave bytes other computers would read that differ from what we sent.
			try {
				await remove(id);
			} catch {
				// The verification failure is the error worth reporting.
			}
			throw new SyncError("failed", "Google Drive stored different bytes than were sent");
		}
		const deleted = version.content === null;
		return {
			id,
			path: version.path,
			ancestors: version.ancestors.slice(0, MAX_ANCESTORS),
			md5: deleted ? "" : expected,
			deleted,
			createdTime: typeof body.createdTime === "string" ? body.createdTime : "",
		};
	}

	async function create(version: {
		path: RecordPath;
		ancestors: string[];
		content: Uint8Array | null;
	}): Promise<RemoteVersion> {
		const metadata = metadataFor(version);
		const json = JSON.stringify(metadata);
		const bytes = version.content === null ? new Uint8Array(0) : version.content;
		const expected = md5(bytes);
		let res: Response;
		if (bytes.length <= MULTIPART_LIMIT) {
			const boundary = pickBoundary(bytes, json);
			const head = Buffer.from(
				`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${json}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
				"utf8",
			);
			const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
			const body = Buffer.concat([head, Buffer.from(bytes), tail]);
			res = await call(`${UPLOAD_API}?uploadType=multipart&fields=${UPLOAD_FIELDS}`, (token) => ({
				method: "POST",
				headers: { "Content-Type": `multipart/related; boundary=${boundary}`, Authorization: `Bearer ${token}` },
				body,
			}));
		} else {
			res = await resumableUpload(json, bytes);
		}
		const body = await readJson(res);
		return verifyUploaded(body, version, expected, bytes.length);
	}

	async function remove(id: string): Promise<void> {
		await call(
			`${DRIVE_API}/files/${encodeURIComponent(id)}`,
			() => ({ method: "DELETE" }),
			{ allow404: true },
		);
	}

	return { account, list, read, create, remove };
}
