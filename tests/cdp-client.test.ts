import assert from "node:assert/strict";
import test from "node:test";
import { connectCdp, type CdpSocket } from "../src/server/cdp-client.ts";

class FakeSocket implements CdpSocket {
	readyState = 0;
	sent: string[] = [];
	private listeners = new Map<string, Array<(event: unknown) => void>>();

	send(data: string): void {
		this.sent.push(data);
	}

	close(): void {
		this.readyState = 3;
		this.emit("close", {});
	}

	addEventListener(type: string, listener: (event: unknown) => void): void {
		const list = this.listeners.get(type) ?? [];
		list.push(listener);
		this.listeners.set(type, list);
	}

	open(): void {
		this.readyState = 1;
		this.emit("open", {});
	}

	receive(message: unknown): void {
		this.emit("message", { data: JSON.stringify(message) });
	}

	lastSent(): { id: number; method: string; params: Record<string, unknown>; sessionId?: string } {
		const last = this.sent.at(-1);
		assert.ok(last, "no message was sent");
		return JSON.parse(last) as { id: number; method: string; params: Record<string, unknown>; sessionId?: string };
	}

	private emit(type: string, event: unknown): void {
		for (const listener of this.listeners.get(type) ?? []) listener(event);
	}
}

async function connected(socket: FakeSocket, timeoutMs = 200) {
	const pending = connectCdp("ws://fake/devtools/browser/x", { socketFactory: () => socket, timeoutMs });
	socket.open();
	return pending;
}

function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

test("connects once the socket opens and reports connected", async () => {
	const socket = new FakeSocket();
	const connection = await connected(socket);
	assert.equal(connection.connected, true);
	assert.equal(socket.sent.length, 0);
});

test("a close before open rejects the connection", async () => {
	const socket = new FakeSocket();
	const pending = connectCdp("ws://fake", { socketFactory: () => socket });
	socket.close();
	await assert.rejects(pending, /before it opened|closed/);
});

test("send resolves with the matching result and carries the sessionId", async () => {
	const socket = new FakeSocket();
	const connection = await connected(socket);

	const resultPromise = connection.send("Target.attachToTarget", { targetId: "T1", flatten: true }, "S9");
	const sent = socket.lastSent();
	assert.equal(sent.method, "Target.attachToTarget");
	assert.equal(sent.sessionId, "S9");
	assert.deepEqual(sent.params, { targetId: "T1", flatten: true });

	socket.receive({ id: sent.id, result: { sessionId: "S1" } });
	assert.deepEqual(await resultPromise, { sessionId: "S1" });
});

test("a CDP error object rejects the send with its message", async () => {
	const socket = new FakeSocket();
	const connection = await connected(socket);
	const pending = connection.send("Page.navigate", { url: "https://x" });
	const sent = socket.lastSent();
	socket.receive({ id: sent.id, error: { code: -32000, message: "Cannot navigate" } });
	await assert.rejects(pending, /Page\.navigate failed: Cannot navigate/);
});

test("send rejects after the timeout", async () => {
	const socket = new FakeSocket();
	const connection = await connected(socket, 25);
	await assert.rejects(connection.send("Page.navigate"), /timed out/);
});

test("closing the socket rejects pending sends and fires onClose once", async () => {
	const socket = new FakeSocket();
	const connection = await connected(socket);
	let closes = 0;
	connection.onClose(() => closes++);
	const pending = connection.send("Page.navigate");
	socket.close();
	await assert.rejects(pending, /closed/);
	await settle();
	assert.equal(closes, 1);
	assert.equal(connection.connected, false);
	await assert.rejects(connection.send("Page.navigate"), /closed/);
});

test("events dispatch by method and filter by sessionId", async () => {
	const socket = new FakeSocket();
	const connection = await connected(socket);
	const seen: Array<{ params: unknown; sessionId?: string }> = [];
	const unsubscribe = connection.on("Target.targetInfoChanged", (params, sessionId) => seen.push({ params, sessionId }), "S1");

	socket.receive({ method: "Target.targetInfoChanged", params: { n: 1 }, sessionId: "S1" });
	socket.receive({ method: "Target.targetInfoChanged", params: { n: 2 }, sessionId: "S2" });
	socket.receive({ method: "Target.targetCreated", params: { n: 3 }, sessionId: "S1" });
	assert.deepEqual(seen, [{ params: { n: 1 }, sessionId: "S1" }]);

	unsubscribe();
	socket.receive({ method: "Target.targetInfoChanged", params: { n: 4 }, sessionId: "S1" });
	assert.equal(seen.length, 1);
});